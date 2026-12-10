"""Bind confirmed character data to a live KT creature without mutating its config."""

import json
import logging
from asyncio import Lock, Task, create_task, current_task, to_thread
from collections.abc import Callable
from contextvars import ContextVar
from copy import copy
from typing import Literal
from uuid import uuid4

from kohakuterrarium.builtins.plugins.ui_declarative.plugin import attached_renderers
from kohakuterrarium.core.events import TriggerEvent
from kohakuterrarium.llm.message import ImagePart
from kohakuterrarium.modules.plugin.base import (
    BasePlugin,
    PluginBlockError,
    PluginContext,
    ToolVisibility,
)
from kohakuterrarium.modules.tool.base import BaseTool, ToolContext
from kohakuterrarium.modules.ui_owner import OwnerArgumentError
from kohakuterrarium.terrarium.tools.context import (
    resolve_group_context,
    resolve_group_target,
)
from pydantic import JsonValue, TypeAdapter

from . import runtime_actions, runtime_prompt, runtime_views
from .card_state import FieldUpdate
from .cast import NovelBinding
from .director_state import AuthorNote
from .errors import SettlementRejected
from .gameplay import Action, PlayActions, apply_actions, apply_field_changes
from .gameplay_pack import pack_settings, pack_tools
from .isolation import (
    PURE_MODES,
    SAFE_NPC_TOOLS,
    SAFE_RP_TOOLS,
    disconnect_instance_mcp,
    enforce_pure_rp_isolation,
    has_mcp_section,
    owned_rp_tool,
    refresh_rp_prompt,
)
from .legacy_plugins import LegacyRequest, configured_plugins, request_plugin
from .legacy_web import (
    LegacyReplyCapture,
    LegacyReplyState,
    OpeningCounterWrite,
    legacy_web_message,
    mvu_reply_has_body,
)
from .memory_fork import due as memory_due
from .memory_fork import finish_novel, novel_identity, novel_ticket, reservation
from .memory_tables_session import UpdateMemoryTable
from .mvu import MvuChange
from .mvu_patch import json_equal
from .mvu_settlement import settle_mvu_candidate
from .mvu_tool import ApplyMvuUpdate, UpdateMvu
from .novel import (
    ChoicePrompt,
    Outcome,
    SceneError,
    Story,
    actor_memory,
    format_choice_fence,
)
from .novel_media import materialize_image
from .novel_revision import (
    BASELINE,
    PLAYER_INPUT,
    active_revision,
    committed_revision,
    reconcile_interrupted_rewrite,
    variant_id,
)
from .paths import library_dir
from .play_controls import (
    RollDice,
    UpdateObjective,
    active_cue,
    director_for,
    remember_call,
)
from .presets import SessionPreset
from .projections import Player, mount_persona
from .rp_engine import detect_provider_capabilities, effective_story_choices
from .scene_tools import ingest_report, resolve_story_director
from .script_session import (
    ScriptSession,
    approved,
    upgrade_button_receipts,
    upgrade_script_clock,
)
from .script_tool import CardScriptError, RunCardScript
from .state_tool import SetCardState
from .tavern_opening import SCRIPT_CLOCK_UNAVAILABLE, WorldbookSnapshot
from .tavern_state import TavernSession, normalize_saved_tavern_record

# Keep the owner request models importable from their original module.
Attach = runtime_views.Attach
DisplayRegexToggle = runtime_actions.DisplayRegexToggle
MvuSelection = runtime_actions.MvuSelection
Notes = runtime_actions.Notes
PanelSelection = runtime_actions.PanelSelection
TavernContinuation = runtime_actions.TavernContinuation
TavernSwipe = runtime_actions.TavernSwipe

logger = logging.getLogger(__name__)


class RoleplayPlugin(BasePlugin):
    """Creature-owned persona overlay or session-owned tavern play."""

    name = "roleplay"
    description = "Character card and interactive novel/tavern roleplay runtime"
    prompt_renderers = frozenset({"kt_roleplay.choices"})

    def __init__(self, **options: object) -> None:
        super().__init__()
        mode = options.get("mode", "persona")
        self.mode = TypeAdapter(Literal["persona", "tavern", "novel", "npc"]).validate_python(mode)
        self.novel = NovelBinding(self.mode == "npc") if self.mode in ("novel", "npc") else None
        self._active_binding: PluginContext | None = None
        self._dormant_binding: PluginContext | None = None
        self._bound_store = None
        self._opening_id: str | None = None
        self._publishing_opening = False
        self._scripts = ScriptSession(self)
        self._web_panel_scope = ''
        self._legacy_reply_capture: LegacyReplyCapture | None = None
        self.report_watch = None
        self.can_open_scene = False
        self._scene_feedback: tuple[str, str] | None = None
        self._committed_prose: str | None = None
        self._committed_choices: ChoicePrompt | None = None
        self._committed_image: ImagePart | None = None
        self._restore_feedback: Callable[[], None] | None = None
        self._cancel_rewrite: Callable[[], bool] | None = None
        self._queued_rewrite_id: str | None = None
        self._rewrite_completion = None
        self._check_restored_rewrite = False
        self._runtime_active = False
        self._isolation: dict | None = None
        self._isolation_notes: list[str] = []
        self._mcp_prompt_dirty = False
        self._request_options: ContextVar = ContextVar('roleplay_sampling', default=None)
        self._guarded_chat = None
        self._restore_sampling: Callable[[], None] | None = None
        self._prompt_telemetry: dict | None = None
        self._previous_head: str | None = None
        self._note_ticket: tuple | None = None
        self._prompt_epoch = object()
        self._dice_in_flight: set[str] = set()
        self._status_listener: Task | None = None
        self._panel_listener: Task | None = None
        self._status_turn: Task | None = None
        self._memory_inflight = None
        self._memory_archive_lock = Lock()
        self._novel_memory_forks: set[tuple] = set()
        self._memory_tasks: set[Task] = set()

    @property
    def binding(self) -> PluginContext | None:
        ctx = self._active_binding or self._dormant_binding
        if ctx is None:
            return None
        store = ctx.session_store
        manager = getattr(ctx.host_agent, 'plugins', None)
        if (manager is None or manager.get_plugin(self.name) is not self or getattr(store, '_closed', False)
                or (self._bound_store is not None and store is not self._bound_store)
                or (self._active_binding is None and store is None)):
            self.binding = None
            return None
        # Manifest resume can attach its store after on_load. Pin the first real store until unload.
        self._bound_store = store
        return ctx

    @binding.setter
    def binding(self, context: PluginContext | None) -> None:
        if self._active_binding is not context:
            self._detach_status_actions()
        self._active_binding = context
        self._dormant_binding = None
        self._bound_store = context.session_store if context is not None else None
        if context is None:
            self._runtime_active = False

    def require_runtime(self, ticket=None):
        """Runtime work cannot use the dormant owner's saved-state access."""
        binding = self._active_binding
        if not self._runtime_active or binding is None or self.binding is not binding:
            raise PluginBlockError('The roleplay runtime is stopped')
        store = binding.session_store
        if ticket is not None and (binding is not ticket[0] or store is not ticket[1] or self._prompt_epoch is not ticket[2]):
            raise PluginBlockError('The roleplay runtime changed during this operation')
        return binding, store, self._prompt_epoch

    def stop_status_listener(self) -> None:
        if self._status_listener is not None:
            self._status_listener.cancel()
            self._status_listener = None

    def stop_panel_listener(self) -> None:
        if self._panel_listener is not None:
            self._panel_listener.cancel()
            self._panel_listener = None

    def _detach_status_actions(self) -> None:
        self.stop_panel_listener()
        self.stop_status_listener()
        if self._status_turn is not None:
            self._status_turn.cancel()
            self._status_turn = None

    def _clear_request_state(self):
        self._detach_status_actions()
        self._prompt_epoch = object()
        for task in self._memory_tasks:
            task.cancel()
        self._memory_inflight = None
        self._novel_memory_forks.clear()
        self._dice_in_flight.clear()
        self._prompt_telemetry = None
        self._previous_head = None
        self._note_ticket = None

    def _capabilities(self):
        agent = self.binding.host_agent if self.binding else None
        llm = getattr(agent, 'llm', None)
        model = getattr(getattr(llm, 'config', None), 'model', '') or getattr(self.binding, 'model', '')
        return detect_provider_capabilities(llm, model)

    def _pack_owners(self):
        pack = (self._record() or {}).get('gameplay_pack') if self.mode == 'tavern' else None
        return (pack['name'],) if pack else ()

    def check_isolation(self, agent, extra_allowed=(), *, outbound_mcp=False, repair_prompt=True) -> None:
        if self.mode not in PURE_MODES:
            return
        notes: list[str] = []
        try:
            dirty_now = outbound_mcp or has_mcp_section(agent.get_system_prompt())
            if (dirty_now or self._mcp_prompt_dirty) and repair_prompt:
                # Repair future requests even when this already-captured request must stay downgraded.
                dirty_now |= not refresh_rp_prompt(agent)
            self._mcp_prompt_dirty |= dirty_now
            report = enforce_pure_rp_isolation(agent, mode=self.mode, extra_allowed=(*extra_allowed, *self._pack_owners()), degradations=notes)
            if self._mcp_prompt_dirty:
                self._mcp_prompt_dirty = dirty_now or not report['isolated'] or has_mcp_section(agent.get_system_prompt())
                if self._mcp_prompt_dirty:
                    report['isolated'] = False
                    notes.append('The MCP prompt section has not been verified clean.')
        except Exception as exc:  # noqa: BLE001 - an unavailable host inventory must deny authority, not ordinary chat.
            logger.warning('Cannot audit RP instance (%s); untrusted presets remain user context', type(exc).__name__)
            # A failed inventory is unknown, not a successful count of zero.
            report = {'mode': self.mode, 'isolated': False, 'activePlugins': [], 'disabledPlugins': [], 'hostToolsCount': -1}
            notes.append('The runtime tool inventory could not be verified.')
        self._isolation, self._isolation_notes = report, list(dict.fromkeys(notes))

    def _role_restriction(self, preset, play, messages):
        if not preset or not preset.runtimeOptions.allowSystemRole:
            return 'System role has not been authorized for this preset.'
        if self.mode not in ('tavern', 'novel'):
            return 'Imported system roles are limited to dedicated Tavern or Novel sessions.'
        if not self._isolation or not self._isolation['isolated'] or self._isolation['hostToolsCount'] != 0:
            return 'Instance isolation was not verified.'
        return None

    async def on_agent_start(self) -> None:
        binding, epoch = self._active_binding, self._prompt_epoch
        if self._runtime_active and self.mode in PURE_MODES and binding and binding.host_agent:
            self._install_request_guard(binding)
            clean = False
            try:
                clean = await disconnect_instance_mcp(binding.host_agent)
            finally:
                if self.binding is binding and self._prompt_epoch is epoch:
                    self._mcp_prompt_dirty |= not clean
                    self.check_isolation(binding.host_agent)
        if self._runtime_active and self.binding is binding and self._prompt_epoch is epoch:
            self._reconcile_rewrite()
            self._emit_lifecycle_state()

    def _reconcile_rewrite(self) -> None:
        if self._check_restored_rewrite and self._runtime_active and self.binding is not None:
            self._check_restored_rewrite = not reconcile_interrupted_rewrite(self)

    def _owns_rewrite_turn(self, root) -> bool:
        return not self._queued_rewrite_id or any((item.event.context or {}).get('pending_id') == self._queued_rewrite_id
                   for item in (getattr(root, '_active_event_run', None) or ()))

    def _watch_queued_rewrite(self) -> None:
        cancel = self._cancel_rewrite
        if not cancel or not self._queued_rewrite_id or not self.binding:
            return
        root = self.binding.host_agent
        done = getattr(root, '_turn_completion', None)
        if done is None or done is self._rewrite_completion or not self._owns_rewrite_turn(root):
            return
        self._rewrite_completion = done
        def settle(_):
            if self._cancel_rewrite is cancel and self._rewrite_completion is done:
                cancel()
                self._clear_rewrite_callback()
        done.add_done_callback(settle)

    def _clear_rewrite_callback(self) -> None:
        self._cancel_rewrite = None
        self._queued_rewrite_id = None
        self._rewrite_completion = None

    def _emit_lifecycle_state(self) -> None:
        if self.__dict__.get('_ui_publisher') is None:
            return
        binding = self.binding
        if (binding and binding.session_store is not None and not getattr(binding.session_store, '_closed', False)
                and getattr(binding.host_agent, 'executor', None) is not None):
            self.ui_emit('state', self.ui_state())

    async def on_agent_stop(self) -> None:
        self._runtime_active = False
        self._clear_request_state()
        self._isolation = None

    def _install_request_guard(self, context: PluginContext) -> None:
        controller = context.controller
        if self.mode in PURE_MODES and controller is not None and controller._chat_with_recovery is not self._guarded_chat:
            chat_method = controller._chat_with_recovery
            original_chat = getattr(chat_method, '_rp_original_chat', chat_method)

            def chat(messages, **kwargs):
                ticket = self._request_options.get()
                if (ticket and self.binding is context and context.controller is controller
                        and ticket[1] is controller.llm and ticket[2] is current_task()):
                    self._request_options.set(None)
                    overrides = dict(ticket[3])
                    if 'extra_body' in overrides:
                        overrides['extra_body'] = {**kwargs.get('extra_body', {}), **overrides['extra_body']}
                    kwargs.update(overrides)
                return original_chat(messages, **kwargs)
            vars(chat)['_rp_original_chat'] = original_chat
            controller._chat_with_recovery = self._guarded_chat = chat

            def restore_sampling() -> None:
                if controller._chat_with_recovery is chat:
                    controller._chat_with_recovery = original_chat

            self._restore_sampling = restore_sampling

    async def on_load(self, context: PluginContext) -> None:
        self._detach_runtime_hooks()
        self.binding = context
        self._check_restored_rewrite = self.mode == 'novel'
        self._runtime_active = True
        self._web_panel_scope = uuid4().hex if self.mode == 'tavern' else ''
        agent = context.host_agent
        self._install_request_guard(context)
        if self.mode == 'tavern' and agent is not None:
            self._legacy_reply_capture = LegacyReplyCapture(self._capture_legacy_reply)
            agent.output_router.add_secondary(self._legacy_reply_capture)
        if self.mode not in ("novel", "npc") or agent is None:
            return
        original = agent._collect_and_push_feedback

        async def finish_feedback(controller, handles, handle_order, native_tool_call_ids, native_mode) -> bool:
            # KT 2.2.2 appends native results before draining input and queuing
            # feedback. Keep that settlement; defer queued player turns only
            # when a successful scene tool ends the model continuation.
            if not self._runtime_active or self.binding is not context or context.controller is not controller:
                return False
            if agent._collect_and_push_feedback is not finish_feedback:
                return await original(controller, handles, handle_order, native_tool_call_ids, native_mode)
            drain, push = agent._drain_mid_turn_pending_inputs, controller.push_event
            owner = current_task()
            settled = False
            withheld: TriggerEvent | None = None

            async def drain_input(active_controller) -> int:
                nonlocal settled
                marker = self._scene_feedback
                if self._committed_prose is not None:
                    marker = ("rp_commit_scene", self._committed_prose)
                if (agent._collect_and_push_feedback is finish_feedback
                        and current_task() is owner and active_controller is context.controller and marker is not None and handles
                        and (not native_mode or self._has_tool_result(controller.conversation.get_messages(), native_tool_call_ids.values(), *marker))):
                    settled = True
                    return 0
                return await drain(active_controller)

            async def push_feedback(event: TriggerEvent) -> None:
                nonlocal withheld
                if (agent._collect_and_push_feedback is finish_feedback
                        and current_task() is owner and settled and event.type == "tool_complete"):
                    withheld = event
                else:
                    await push(event)

            agent._drain_mid_turn_pending_inputs = drain_input
            controller.push_event = push_feedback
            try:
                again = await original(controller, handles, handle_order, native_tool_call_ids, native_mode)
            finally:
                if agent._drain_mid_turn_pending_inputs is drain_input:
                    agent._drain_mid_turn_pending_inputs = drain
                if controller.push_event is push_feedback:
                    controller.push_event = push
            if not self._runtime_active or self.binding is not context or context.controller is not controller:
                return False
            if agent._collect_and_push_feedback is not finish_feedback:
                if withheld is not None:
                    await push(withheld)
                return again
            self._scene_feedback = None
            if not withheld:
                return again
            if self._committed_prose is not None:
                choices = self._committed_choices
                chat_text = self._committed_prose
                settings = self.novel.settings(self.binding)
                if choices and effective_story_choices(settings.enableStoryChoices, settings.presentationStyle) and "kt_roleplay.choices" in attached_renderers(agent):
                    chat_text += "\n\n" + format_choice_fence(choices)
                await runtime_actions.publish_assistant(self, controller, chat_text, image=self._committed_image)
                if not self._runtime_active or self.binding is not context or context.controller is not controller:
                    return False
                self._committed_prose = None
                self._committed_choices = None
                self._committed_image = None
            return False

        def restore() -> None:
            if agent._collect_and_push_feedback is finish_feedback:
                agent._collect_and_push_feedback = original

        agent._collect_and_push_feedback = finish_feedback
        self._restore_feedback = restore

    def mark_scene_feedback(self, tool_name: str, output: str) -> None:
        self.require_runtime()
        self._scene_feedback = (tool_name, output)

    @staticmethod
    def _has_tool_result(messages, current_ids, tool_name: str, expected_output: str) -> bool:
        """Match the native result to the current assistant tool announcement."""
        result_ids = set()
        for message in reversed(messages):
            if message.role == "assistant":
                return any(
                    call["id"] in result_ids and call["function"]["name"] == tool_name
                    for call in message.tool_calls or ()
                )
            if message.role == "tool" and message.tool_call_id in current_ids and message.get_text_content() == expected_output:
                result_ids.add(message.tool_call_id)
        return False

    async def on_event(self, event) -> None:
        if not self._runtime_active:
            return
        if self.mode == 'novel':
            self._watch_queued_rewrite()
        if self.mode == "tavern" and event.type == "user_input" and not (event.context or {}).get("rerun"):
            # The host journals a fresh turn before this hook. Migrate old receipts
            # through its predecessor, not through the new input being processed.
            self._upgrade_saved_script_clock(before_current=True)
        if ((self.mode == "novel" and event.type in ("user_input", "roleplay_opening", "roleplay_resume"))
                or (self.mode == "npc" and event.type == "channel_message")):
            self._scene_feedback = None
        if self.mode == "novel" and event.type == "user_input" and self.binding and self.binding.session_store is not None:
            self._reconcile_rewrite()
            self.can_open_scene = self.story().pending is None
            if self.can_open_scene and active_revision(self.binding) is None:
                self.binding.set_state(PLAYER_INPUT, runtime_prompt.message_text({"content": event.content}))
            # Never apply an interrupted continuation to a new player turn.
            self._committed_prose = None
            self._committed_choices = None
            self._committed_image = None
        if self.mode == "npc" and event.type == "channel_message" and self.binding is not None and self.binding.host_agent is not None:
            raw = event.context.get("raw_content")
            if event.context.get("channel") == self.binding.agent_name and isinstance(raw, str):
                group = resolve_group_context(self.binding.host_agent.executor._build_tool_context(), require_privileged=False)
                channel = group.engine.channel(group.caller.graph_id, self.binding.agent_name)
                message_id = event.context.get("message_id")
                director = resolve_story_director(group)
                sender_id = director.creature_id
                # ChannelTrigger exposes the message ID, but not the stable sender ID.
                if channel is None or not any(message.message_id == message_id and message.sender_id == sender_id
                                              and message.content == raw for message in reversed(channel.history)):
                    return
                try:
                    incoming = json.loads(raw)
                except ValueError:
                    logger.warning("Ignored malformed novel cue for %s", self.binding.agent_name)
                    return
                plugin = director.agent.plugins.get_plugin("roleplay")
                scene = plugin.story().pending if plugin and plugin.mode == "novel" else None
                if (scene is not None and isinstance(incoming, dict) and incoming.get("actor") == self.binding.agent_name
                        and incoming.get("scene") == scene.number and incoming.get("attempt", "") == scene.attempt):
                    self.binding.set_state("cueScene", scene.number)
                    self.binding.set_state("cueAttempt", scene.attempt)
                    self.ui_emit("state", self.ui_state())

    def watch_reports(self, context) -> None:
        if not self._runtime_active:
            raise SceneError("The novel director's roleplay plugin is disabled")
        group = resolve_group_context(context, require_privileged=False)
        if not self.binding or resolve_story_director(group).agent is not self.binding.host_agent:
            raise ValueError("Reports must be collected by this graph's director")
        channel = context.environment.shared_channels.get("report_to_root")
        if channel is None:
            raise ValueError("Director has no report channel")
        if self.report_watch and self.report_watch[0] is channel:
            return
        self._unwatch_reports()
        epoch = self._prompt_epoch
        def accept(channel_name, message):
            if not self._runtime_active or self._prompt_epoch is not epoch:
                return
            old = self.story()
            story = ingest_report(group, old, message)
            if story is not old:
                self.save_story(story)
        channel.on_send(accept)
        self.report_watch = (channel, accept)

    def _unwatch_reports(self) -> None:
        if self.report_watch:
            channel, callback = self.report_watch
            channel.remove_on_send(callback)
            self.report_watch = None

    def _upgrade_saved_script_clock(self, *, before_current: bool = False) -> None:
        if self.mode != "tavern" or self.binding is None or self.binding.session_store is None:
            return
        record = self._record()
        raw = (record or {}).get("script_state")
        turn = self._script_turn_index()
        if not raw or raw.get("clock") == "turn" or turn is None or turn < 1:
            return
        play = TavernSession.model_validate(record)
        state = upgrade_script_clock(play.script_state, turn - int(before_current))
        self._save(play.model_copy(update={"script_state": state}).model_dump())

    def _capture_legacy_reply(self, text: str) -> None:
        if not self._runtime_active:
            return
        agent = self.binding.host_agent if self.binding else None
        turn = self._script_turn_index()
        if agent is None or not agent.is_processing or turn is None or turn == 0:
            return
        record = self._record()
        if not record or not record.get('web_panel_ready', True) or not (opening := record.get('legacy_opening_web')):
            return
        marked = opening['marker'] in text
        if not marked and not opening.get('mvu_status_adapter'):
            return
        play = TavernSession.model_validate(record)
        if not marked and (not mvu_reply_has_body(text) or play.mvu is None
                           or not approved(play.scripts, play.script_state)):
            return
        reply = LegacyReplyState(turn=turn, text=text, values=play.mvu.values if play.mvu else {})
        if reply != play.legacy_reply_web:
            self._save(play.model_copy(update={'legacy_reply_web': reply}).model_dump())
            self.ui_emit('state', self.ui_state())

    def _detach_runtime_hooks(self) -> None:
        self._clear_request_state()
        self._runtime_active = False
        self.can_open_scene = False
        self._isolation = None
        self._isolation_notes = []
        if self._restore_sampling is not None:
            self._restore_sampling()
            self._restore_sampling = None
        self._guarded_chat = None
        if not self._publishing_opening:
            self._opening_id = None
        if self._legacy_reply_capture is not None:
            self._legacy_reply_capture.detach()
            if self.binding and self.binding.host_agent:
                self.binding.host_agent.output_router.remove_secondary(self._legacy_reply_capture)
            self._legacy_reply_capture = None
        self._web_panel_scope = ''
        self._next_mvu_sibling = None
        self._checked_mvu_provider = None
        self._mvu_inflight = None
        self._unwatch_reports()
        if self._restore_feedback is not None:
            self._restore_feedback()
            self._restore_feedback = None
        self._scene_feedback = None
        self._committed_prose = None
        self._committed_choices = None
        self._committed_image = None

    def on_disable(self) -> None:
        self._detach_runtime_hooks()

    async def on_unload(self) -> None:
        context = self.binding
        self._detach_runtime_hooks()
        try:
            if self._cancel_rewrite:
                self._cancel_rewrite()
        finally:
            self._clear_rewrite_callback()
            self.binding = None
            # KT can stop a restored creature while its graph still owns the open store.
            # A fresh identity invalidates in-flight writes from the previous runtime.
            store = context.session_store if context is not None else None
            if context is not None and store is not None and not getattr(store, '_closed', False):
                self._dormant_binding = copy(context)
                self._bound_store = store
                if self.mode == 'tavern':
                    self._web_panel_scope = uuid4().hex
        self._emit_lifecycle_state()

    def get_tool_visibility(self, context: PluginContext) -> ToolVisibility | None:
        if not self._runtime_active and self.mode in PURE_MODES:
            return ToolVisibility(allowed_tools=frozenset(), allowed_subagents=frozenset())
        if self.mode == "tavern":
            record = self._record()
            allowed = set(SAFE_RP_TOOLS)
            if record and record.get("state_fields"):
                allowed.add("rp_set_card_state")
            if record:
                allowed.update({'rp_roll_dice', 'rp_update_objective', 'rp_update_memory_table'})
            if record and record.get('gameplay_pack'):
                allowed.update(pack_tools(record, context.host_agent))
            if record and record.get("mvu") is not None:
                allowed.update({"rp_update_mvu", "rp_apply_mvu_update"})
            if record and any(p.get("type") in ("inventory", "quest") for p in record.get("native_panels", [])):
                allowed.add("rp_apply_gameplay")
            if record and (record.get("script_state") or {}).get("approved") and record.get("mvu") is not None:
                play = TavernSession.model_validate(record)
                if self._script_turn_index() is not None and approved(play.scripts, play.script_state):
                    allowed.add("rp_run_card_script")
            return ToolVisibility(allowed_tools=frozenset(allowed), allowed_subagents=frozenset())
        if self.novel is None:
            return None
        if self.mode == "npc":
            return ToolVisibility(
                allowed_tools=SAFE_NPC_TOOLS | frozenset({'rp_report_scene'}) | (self._novel_phase_tools() & {'rp_roll_dice'}),
                allowed_subagents=frozenset(),
            )
        if self._queued_rewrite_id:
            return ToolVisibility(allowed_tools=self._novel_phase_tools(), allowed_subagents=frozenset())
        return ToolVisibility(
            allowed_tools=SAFE_RP_TOOLS | frozenset(
                {
                    "rp_commit_scene",
                    "rp_dispatch_scene",
                    "rp_list_library_cards",
                    "rp_spawn_cast_from_card",
                    "rp_create_cast_character", "rp_retire_cast_character",
                    "rp_bind_novel_worldbook", "rp_unbind_novel_worldbook",
                    "rp_roll_dice",
                    "rp_update_objective", "rp_update_memory_table",
                }
            ),
            allowed_subagents=frozenset(),
        )

    def _novel_phase_tools(self) -> frozenset[str]:
        if not self._runtime_active or not (self.binding and self.binding.session_store is not None):
            return frozenset()
        if self.mode == "npc":
            available = set(SAFE_NPC_TOOLS)
            cue = self.binding.get_state("cueScene")
            if (
                self.binding.get_state("character") is not None
                and cue is not None
                and cue != self.binding.get_state("reportedScene")
            ):
                available.add("rp_report_scene")
                if active_cue(self, director_for(self)):
                    available.add("rp_roll_dice")
            return frozenset(available)
        if not self._owns_rewrite_turn(self.binding.host_agent):
            return SAFE_RP_TOOLS
        scene = self.story().pending
        if scene is None and self.can_open_scene:
            rewrite = active_revision(self.binding)
            allowed = SAFE_RP_TOOLS | frozenset({"rp_commit_scene", "rp_roll_dice", "rp_update_objective", "rp_update_memory_table"})
            if rewrite is None:
                allowed |= {
                    "rp_dispatch_scene",
                    "rp_list_library_cards",
                    "rp_spawn_cast_from_card",
                    "rp_create_cast_character", "rp_retire_cast_character",
                    "rp_bind_novel_worldbook", "rp_unbind_novel_worldbook",
                }
            elif rewrite.mode == "full_rerun":
                allowed |= {"rp_dispatch_scene"}
            return allowed
        if scene is not None and scene.cues.keys() == scene.reports.keys():
            return SAFE_RP_TOOLS | frozenset({"rp_commit_scene", "rp_roll_dice", "rp_update_objective", "rp_update_memory_table"})
        return SAFE_RP_TOOLS

    async def pre_tool_dispatch(self, call, context: PluginContext):
        if self.mode in PURE_MODES:
            self.require_runtime()
            if not owned_rp_tool(context.host_agent, call.name, self._pack_owners()):
                raise PluginBlockError(f"Tool {call.name!r} is unavailable in dedicated RP mode")
        remember_call(self, call, context)
        if self.mode == "persona" and call.name in {"rp_roll_dice", "rp_update_objective", "rp_update_memory_table"}:
            raise PluginBlockError("Story tools require an active game")
        if self.novel is not None:
            allowed = self._novel_phase_tools()
            if call.name in allowed:
                return
            if allowed:
                guidance = f"Use {', '.join(sorted(allowed))} at this stage."
            elif not (self.binding and self.binding.session_store is not None):
                guidance = "No active novel session is attached."
            elif self.mode == "npc":
                guidance = "Wait for a new cue before calling rp_report_scene."
            elif self.story().pending is not None:
                guidance = "Wait for all invited actors to report before calling rp_commit_scene."
            else:
                guidance = "Wait for a new director turn."
            raise PluginBlockError(f"Tool {call.name!r} is unavailable. {guidance}")
        visibility = self.get_tool_visibility(context)
        if visibility is not None and call.name not in visibility.allowed_tools:
            raise PluginBlockError(f"Tool {call.name!r} is unavailable to the {self.mode} narrator")

    async def pre_subagent_run(self, task: str, **kwargs: object) -> None:
        if self.mode != "persona":
            raise PluginBlockError("Story creatures may not delegate outside their own perspective")

    def contribute_tools(self) -> list[BaseTool]:
        if self.mode == "tavern":
            return [SetCardState(self), UpdateMvu(self), ApplyMvuUpdate(self), PlayActions(self), RunCardScript(self), RollDice(self), UpdateObjective(self), UpdateMemoryTable(self)]
        if self.novel:
            tools = [*self.novel.tools(self), RollDice(self)]
            if self.mode=='novel':tools.extend([UpdateObjective(self), UpdateMemoryTable(self)])
            return tools
        return []

    def gameplay_settings(self, package: str) -> dict[str, JsonValue] | None:
        return pack_settings(self._record(), package) if self._runtime_active and self.mode == 'tavern' else None

    def script_record(self) -> tuple[dict, TavernSession]:
        self.require_runtime()
        if self.mode != "tavern" or (record := self._record()) is None:
            raise CardScriptError("Card scripts are only available in an active tavern")
        if self._script_turn_index() is None:
            raise CardScriptError(SCRIPT_CLOCK_UNAVAILABLE)
        return record, TavernSession.model_validate(record)

    async def invoke_card_script(self, script_id: str, args: JsonValue) -> None:
        await self._scripts.fire("tool", script_id=script_id, args=args)

    def apply_card_changes(self, changes: list[FieldUpdate]) -> None:
        self.require_runtime()
        if self.mode != "tavern" or self._record() is None:
            raise SceneError("Bind a card in a tavern session before changing state")
        play = TavernSession.model_validate(self._record())
        try:
            values = apply_field_changes(play.native_panels, play.state_fields, play.values, changes)
        except ValueError as exc:
            raise SettlementRejected(str(exc)) from exc
        self._save(play.model_copy(update={"values": values}).model_dump())
        self.ui_emit("state", self.ui_state())

    def apply_gameplay_actions(self, actions: list[Action]) -> None:
        self.require_runtime()
        if self.mode != "tavern" or (record := self._record()) is None:
            raise SceneError("Bind a tavern card before applying a gameplay action")
        play = TavernSession.model_validate(record)
        try:
            values = apply_actions(play.native_panels, play.state_fields, play.values, actions)
        except ValueError as exc:
            raise SettlementRejected(str(exc)) from exc
        self._save(play.model_copy(update={"values": values}).model_dump())
        self.ui_emit("state", self.ui_state())

    async def apply_mvu_changes(self, changes: list[MvuChange]) -> bool:
        return await self._update_mvu(changes)

    async def apply_mvu_legacy(self, update: str) -> bool:
        return await self._update_mvu(update)

    async def _update_mvu(self, update: str | list[MvuChange]) -> bool:
        ticket = self.require_runtime()
        async with self._scripts.lock:
            self.require_runtime(ticket)
            return await self._settle_mvu(update, 'tool')

    async def _settle_mvu(self, update: str | list[MvuChange], source: str, *, still_current: Callable[[], bool] | None = None) -> bool:
        """Settle a batch and report whether the saved MVU values changed."""
        ticket = self.require_runtime()
        if self.mode != "tavern" or (record := self._record()) is None:
            raise SceneError("Bind a card in a tavern session before changing variables")
        play = TavernSession.model_validate(record)
        turn = self._script_turn_index()
        settled = await self._prepare_mvu_update(play, record, update, source)
        self.require_runtime(ticket)
        if self._script_turn_index() != turn or (still_current is not None and not still_current()):
            raise SceneError('The reply changed before its update could be committed')
        before = play.mvu.values if play.mvu is not None else None
        after = settled.mvu.values if settled.mvu is not None else None
        changed = not json_equal(before, after)
        assert settled.mvu is not None
        settled = settled.model_copy(update={'mvu': settled.mvu.model_copy(update={'settled_turn': turn})})
        legacy = play.legacy_opening_web
        if legacy and legacy.counter and play.mvu and settled.mvu and self._script_turn_index() == play.openingTurn:
            # Integer eligibility is stricter than Python's numeric equality (35 == 35.0).
            old, new = play.mvu.values, settled.mvu.values
            if old != new or legacy.counter.current(old) != legacy.counter.current(new):
                opening = legacy.model_copy(update={'values': new, 'counter_revision': legacy.counter_revision + 1})
                settled = settled.model_copy(update={'legacy_opening_web': opening})
        self._save(settled.model_dump())
        self.ui_emit('state', self.ui_state())
        return changed

    async def _prepare_mvu_update(self, play: TavernSession, record: dict, update: str | list[MvuChange], source: str) -> TavernSession:
        if play.mvu is None:
            raise SceneError('This tavern has no initialized variables')
        binding = self.binding
        store = binding.session_store if binding else None
        try:
            state = upgrade_button_receipts(play.script_state)
            scripts = approved(play.scripts, state) if self._script_turn_index() is not None else []
            # An old diagnostic is not proof of absent listeners: re-probe unknown registrations.
            scripts = [s for s in scripts if state.mvu_listeners.get(s.id, True)]
            mvu, state = await settle_mvu_candidate(play.mvu, state, update, scripts, source)
            if self.binding is not binding or not binding or binding.session_store is not store or self._record() != record:
                raise ValueError('The tavern changed during the MVU update; try again')
        except (ValueError, RecursionError) as exc:
            raise SceneError(str(exc)) from exc
        return play.model_copy(update={'mvu': mvu, 'script_state': state})

    def _opening_web_message(self, play: TavernSession, values: dict[str, JsonValue]) -> dict[str, JsonValue]:
        return legacy_web_message(0, play.greeting, values, play.mvu_public)

    def _opening_counter_value(self, play: TavernSession) -> int | None:
        legacy = play.legacy_opening_web
        agent = self.binding.host_agent if self.binding else None
        if (not self._runtime_active or not agent or agent.is_processing or self._script_turn_index() != play.openingTurn or not play.openingSent
                or not play.web_panel_ready or not play.mvu or not legacy or not legacy.mvu_read_enabled
                or not legacy.counter or legacy.counter.public_id() not in play.mvu_public):
            return None
        return legacy.counter.current(play.mvu.values)

    async def _write_opening_counter(self, requested: OpeningCounterWrite, token: str) -> dict:
        binding = self.binding
        if not binding or (store := binding.session_store) is None or (agent := binding.host_agent) is None:
            raise OwnerArgumentError('The opening counter requires a persistent tavern session')

        def same_session() -> bool:
            return (self.binding is binding and binding.session_store is store and binding.host_agent is agent
                    and token == self._web_panel_scope)

        async with self._scripts.lock:
            if not same_session() or not (record := self._record()):
                raise OwnerArgumentError('The card web panel session changed; open the panel again')
            play = TavernSession.model_validate(record)
            legacy = play.legacy_opening_web
            now = self._opening_counter_value(play)
            if now is None or legacy is None or legacy.counter is None:
                raise OwnerArgumentError('The opening counter is no longer writable')
            if requested.revision != legacy.counter_revision or requested.expected != now:
                raise OwnerArgumentError('The opening counter changed; read the current value again')
            grant = legacy.counter
            if abs(requested.value - now) != 1 or not grant.minimum <= requested.value <= grant.maximum:
                raise OwnerArgumentError('The opening counter can only change by one step within its granted range')
            change = MvuChange(path=grant.path, op='set', value=requested.value)
            settled = await self._prepare_mvu_update(play, record, [change], 'manual')
            if (not same_session() or self._record() != record or self._opening_counter_value(play) != now
                    or settled.mvu is None or grant.current(settled.mvu.values) != requested.value):
                raise OwnerArgumentError('The opening counter could not be settled in the current game')
            after = legacy.model_copy(update={'values': settled.mvu.values, 'counter_revision': legacy.counter_revision + 1})
            settled = settled.model_copy(update={'legacy_opening_web': after})
            self._save(settled.model_dump())
            self.ui_emit('state', self.ui_state())
            return {'revision': after.counter_revision, 'data': self._opening_web_message(settled, after.values)['data']}

    def story(self) -> Story:
        if not self.novel or self.mode != "novel":
            raise ValueError("Only the director has the world state")
        return self.novel.story(self.binding)

    def require_open_scene(self) -> None:
        self.require_runtime()
        if self.mode != "novel" or not self.can_open_scene or self.story().pending is not None:
            raise SceneError("A fresh director turn with no pending scene is required")

    def save_story(self, story: Story) -> None:
        self.require_runtime()
        if self.mode != "novel" or self.binding is None:
            raise ValueError("Only the director may adjudicate")
        self.can_open_scene = False
        self._save(story.model_dump())
        self.ui_emit("state", self.ui_state())

    def open_dispatched_scene(self, before: Story, story: Story, output: str) -> None:
        self.require_runtime()
        binding = self.binding
        if binding is None or (store := binding.session_store) is None:
            raise SceneError("Dispatch requires a persistent novel session")
        if not self._owns_rewrite_turn(binding.host_agent):
            raise SceneError('This turn does not own the queued scene rewrite')
        rewrite = active_revision(binding)
        if rewrite and rewrite.mode == "director_rewrite":
            raise SceneError("Director-only rewrites cannot dispatch NPCs")
        if self.story() != before:
            raise SceneError('The story changed while preparing the dispatch; refresh before sending cues')
        rows = [(binding._state_key("novel"), story.model_dump())]
        if rewrite is None:
            rows.append((binding._state_key(BASELINE), before.model_dump()))
        store.state.put_many(rows)
        self.can_open_scene = False
        self.mark_scene_feedback("rp_dispatch_scene", output)
        self.ui_emit("state", self.ui_state())

    def save_adjudication(self, context: ToolContext, before: Story, story: Story, outcome: Outcome) -> None:
        """Commit the world and addressed NPC memories without waking a creature."""
        self.require_runtime()
        group = resolve_group_context(context)
        director = self.binding
        if self.novel is None or self.mode != "novel" or director is None or director.host_agent is not group.caller.agent:
            raise SceneError("Only the bound director can commit an adjudication")
        if not self._owns_rewrite_turn(director.host_agent):
            raise SceneError('This turn does not own the queued scene rewrite')
        store = director.session_store
        if store is None:
            raise SceneError("A persistent novel session is required")
        story = self.novel.apply_fields(director, story, outcome)
        rows = []
        updated_plugins = []
        memory_actors = outcome.private_updates.keys() | outcome.memory_updates.keys()
        sheet_actors = outcome.sheet_updates.keys() | outcome.card_updates.keys()
        for actor in (memory_actors | sheet_actors) & set(story.cast):
            target = resolve_group_target(group, actor)
            plugin = target.agent.plugins.get_plugin("roleplay")
            binding = plugin.binding if isinstance(plugin, RoleplayPlugin) else None
            if binding is None or plugin.mode != "npc" or binding.session_store is not store or binding.agent_name != actor:
                raise SceneError(f"Cannot deliver an adjudication to the session of {actor!r}")
            if actor in memory_actors:
                rows.append((binding._state_key("privateKnowledge"), actor_memory(story, actor).model_dump()))
            if actor in sheet_actors:
                rows.append((binding._state_key("characterSheet"), story.sheets[actor].model_dump()))
            if actor in outcome.card_updates:
                rows.append((binding._state_key("fieldValues"), story.card_values[actor]))
            updated_plugins.append(plugin)
        image = materialize_image(director, self.novel.members(director), story, outcome)
        chapter = story.chapters[-1]
        patch: dict[str, object] = {"imageUrl": image.url} if image is not None else {}
        settings = self.novel.settings(director)
        if not effective_story_choices(settings.enableStoryChoices, settings.presentationStyle):
            patch["choices"] = None
        if patch:
            story = story.model_copy(update={"chapters": [*story.chapters[:-1], chapter.model_copy(update=patch)]})
        latest = self.story()
        if self._used_note(latest.author_note):
            story = story.model_copy(update={'author_note':AuthorNote(revision=latest.author_note.revision+1)})
        else:
            story = story.model_copy(update={"author_note": latest.author_note})
        memory = latest.memory_tables
        needs_fork = memory_due(memory, story.completed, retry=False, completed_since_attempt=None)
        if needs_fork:
            memory = reservation(memory, story.completed, novel_identity(story.completed))
        story = story.model_copy(update={"objectives": latest.objectives, "memory_tables": memory})
        values = {"novel": story.model_dump(), **committed_revision(director, before, story)}
        store.state.put_many([*((director._state_key(key), value) for key, value in values.items()), *rows])
        self._clear_rewrite_callback()
        self._note_ticket = None
        for plugin in updated_plugins:
            plugin.ui_emit("state", plugin.ui_state())
        if needs_fork:
            task = create_task(finish_novel(self, novel_ticket(self), pre_reserved=True))
            self._memory_tasks.add(task)
            task.add_done_callback(self._memory_task_done)
        self._committed_prose = story.latest_prose
        self._committed_choices = story.chapters[-1].choices
        self._committed_image = image
        self.can_open_scene = False
        self.ui_emit("state", self.ui_state())

    def _memory_task_done(self, task):
        self._memory_tasks.discard(task)
        if not task.cancelled() and (exc := task.exception()) is not None:
            logger.warning("Memory settlement stopped before commit (%s)", type(exc).__name__)

    def _record(self):
        raw = self.binding.get_state(self.mode) if self.binding is not None else None
        return normalize_saved_tavern_record(raw) if self.mode == "tavern" else raw

    def _save(self, value: object) -> None:
        if self.binding is None or self.binding.session_store is None:
            raise OwnerArgumentError("Start a persistent KT session before binding a card")
        self.binding.set_state(self.mode, value)

    def ui_state(self) -> dict[str, object]:
        return runtime_views.ui_state(self)

    def _note_key(self, note: AuthorNote) -> tuple:
        scope = variant_id(self.binding) if self.mode == "novel" else self._web_panel_scope
        store = self.binding.session_store if self.binding else None
        return (self._prompt_epoch, id(self.binding), id(store), self._script_turn_index(), scope, note.revision)

    def _used_note(self, note: AuthorNote) -> bool:
        return bool(note.once and note.text and self._note_ticket == self._note_key(note))

    async def _request_legacy_plugin(self, call: LegacyRequest, panel_scope: str | None) -> dict[str, JsonValue]:
        record = self._record()
        if not record or call.pluginId not in record.get('legacy_plugins', []):
            raise OwnerArgumentError(f'Legacy plugin {call.pluginId} is not enabled in this tavern')
        binding = self.binding
        providers = await to_thread(configured_plugins, library_dir())
        if self.binding is not binding or not self._runtime_active:
            raise OwnerArgumentError('The tavern changed before the plugin request; open the panel again')
        current = self._record()
        if panel_scope is not None and panel_scope != self._web_panel_scope:
            raise OwnerArgumentError('The card web panel session changed; open the panel again')
        if not current or call.pluginId not in current.get('legacy_plugins', []):
            raise OwnerArgumentError(f'Legacy plugin {call.pluginId} is no longer enabled in this tavern')
        return await to_thread(request_plugin, providers, call)

    async def ui_call(self, action: str, args: dict[str, object], context, *,
                      prepared_worldbook: WorldbookSnapshot | None = None, prepared_preset: SessionPreset | None = None,
                      prepared_player: tuple[Player, str | None] | None = None) -> dict[str, object] | None:
        return await runtime_actions.ui_call(
            self, action, args, context, prepared_worldbook=prepared_worldbook,
            prepared_preset=prepared_preset, prepared_player=prepared_player,
        )

    async def publish_opening(self, text: str, *, opening: TavernSession | None = None) -> None:
        await runtime_actions.publish_opening(self, text, opening=opening)

    def _script_turn_index(self) -> int | None:
        if self.binding is None or self.binding.controller is None:
            return None
        turn = getattr(self.binding.host_agent, "_turn_index", None)
        return turn if type(turn) is int and turn >= 0 else None

    def _script_turn(self):
        record = self._record() if self.mode == "tavern" else None
        if not record or not (record.get("script_state") or {}).get("approved") or self.binding is None:
            return None
        turn = self._script_turn_index()
        controller = self.binding.controller
        return (controller, turn) if turn and controller is not None else None

    async def post_llm_call(self, messages: list[dict], response: str, usage: dict, **kwargs: object) -> str | None:
        return await runtime_actions.settle_tavern_reply(self, response)

    async def pre_llm_call(self, messages: list[dict], **kwargs: object) -> list[dict] | None:
        if self.mode == 'persona':
            if not self._runtime_active:
                return None
            record = self._record()
            return mount_persona(messages, Attach.model_validate(record).persona) if record is not None else None
        try:
            return await self._story_request(messages)
        except PluginBlockError:
            raise
        except Exception as exc:
            # KT otherwise proceeds with the unmodified request on a failed pre-hook.
            raise PluginBlockError('Could not safely assemble the roleplay request') from exc

    async def _story_request(self, messages: list[dict]) -> list[dict] | None:
        return await runtime_prompt.story_request(self, messages)
