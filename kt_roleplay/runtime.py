"""Bind confirmed character data to a live KT creature without mutating its config."""

import json
import logging
from asyncio import Lock, Task, create_task, current_task, to_thread
from collections.abc import Callable
from contextvars import ContextVar
from copy import copy
from typing import Literal, cast
from uuid import uuid4

from kohakuterrarium.builtins.plugins.ui_declarative.plugin import attached_renderers
from kohakuterrarium.core.conversation.elide import (
    TOOL_FEEDBACK_KIND,
    estimate_message_tokens,
)
from kohakuterrarium.core.events import TriggerEvent
from kohakuterrarium.llm.message import ImagePart, UserMessage
from kohakuterrarium.modules.output.event import OutputEvent
from kohakuterrarium.modules.plugin.base import (
    BasePlugin,
    PluginBlockError,
    PluginContext,
    ToolVisibility,
)
from kohakuterrarium.modules.tool.base import BaseTool, ToolContext
from kohakuterrarium.modules.ui_owner import OwnerArgumentError, OwnerForbiddenError
from kohakuterrarium.parsing import is_action_event, parse_full
from kohakuterrarium.terrarium.tools.context import (
    resolve_group_context,
    resolve_group_target,
)
from pydantic import Field, JsonValue, TypeAdapter, ValidationError

from .card_scripts import (
    MAX_MESSAGE_SNIPPET,
    script_fingerprint,
    visible_script_buttons,
)
from .card_state import FieldUpdate, model_fields, public_fields
from .cards import CardError
from .cast import NovelBinding
from .director_state import AuthorNote, director_tail
from .errors import SettlementRejected
from .gameplay import Action, PlayActions, apply_actions, apply_field_changes
from .gameplay_pack import (
    GameplayPackUnavailable,
    pack_settings,
    pack_tools,
    tavern_creature,
)
from .header_summary import MAX_HEADER_PINS, header_summary
from .isolation import (
    PURE_MODES,
    SAFE_NPC_TOOLS,
    SAFE_RP_TOOLS,
    disconnect_instance_mcp,
    enforce_pure_rp_isolation,
    has_mcp_section,
    owned_rp_tool,
    refresh_rp_prompt,
    without_mcp_section,
)
from .legacy_plugins import (
    LegacyPluginError,
    LegacyRequest,
    LegacySelection,
    configured_plugins,
    request_plugin,
)
from .legacy_web import (
    LegacyReplyCapture,
    LegacyReplyState,
    OpeningCounterWrite,
    legacy_web_message,
    mvu_reply_has_body,
)
from .library import CardNotFound, get_card
from .library_view import (
    card_detail,
    cards_view,
    media_summary,
    media_view,
    portrait_view,
)
from .lore import BaseMatches, LoreBook, active_entries
from .lore_regex import MatchBudget
from .lore_templates import render_templates
from .lore_timing import LoreTiming
from .memory_fork import due as memory_due
from .memory_fork import finish_novel, finish_tavern, novel_ticket, reservation
from .memory_tables import memory_tables_tail
from .memory_tables_session import ACTIONS as MEMORY_ACTIONS
from .memory_tables_session import UpdateMemoryTable, call_memory, memory_view
from .module_linker import RETRYABLE_MODULE_ISSUES, link_card_scripts
from .mvu import MvuChange, public_options
from .mvu_legacy import response_span
from .mvu_patch import json_equal
from .mvu_session import MVU_ACTIONS, call_mvu, mvu_view
from .mvu_settlement import settle_mvu_candidate
from .mvu_tool import ApplyMvuUpdate, UpdateMvu
from .novel import (
    CHOICE_SHAPE,
    ChoicePrompt,
    Outcome,
    SceneError,
    Story,
    StoryChoicesToggle,
    actor_memory,
    format_choice_fence,
    split_choices,
    story_chapters,
)
from .novel_lore import novel_lore
from .novel_media import materialize_image, media_pool
from .novel_reader import READER_ACTIONS, call_reader
from .novel_revision import (
    BASELINE,
    PLAYER_INPUT,
    active_revision,
    committed_revision,
    reconcile_interrupted_rewrite,
    revision_view,
    variant_id,
)
from .panels import ChoicePanel, InventoryPanel, QuestPanel, public_panels
from .paths import library_dir
from .play_controls import ACTIONS as CONTROL_ACTIONS
from .play_controls import (
    RollDice,
    UpdateObjective,
    active_cue,
    call_control,
    director_for,
    recent_dice,
    remember_call,
)
from .portraits import chosen_key
from .preset_library import (
    PresetNotFound,
    default_preset_for_card,
    list_presets,
    preset_for_session,
)
from .presets import (
    BindSessionPreset,
    PromptRegexRule,
    ResetPresetBlocks,
    SessionPreset,
    TogglePresetBlock,
    UpdatePresetRuntimeOptions,
    active_counts,
    apply_block_toggle,
    preset_state,
    regex_counts,
    same_tavern_inputs,
)
from .projections import (
    Persona,
    insert_roleplay_context,
    insert_tail_context,
    mount_persona,
    render_tavern_text,
    tavern_head_ids,
    tavern_lore_context,
    tavern_outlets,
)
from .recovery import resume_scene
from .rp_engine import (
    apply_display_regex,
    compile_rp_messages,
    detect_provider_capabilities,
    project_display_chapters,
    render_prose_tavern_head,
    render_prose_tavern_tail,
    sync_session_sampling,
)
from .scene_tools import ingest_report, resolve_story_director
from .script_session import (
    ScriptSession,
    approved,
    upgrade_button_receipts,
    upgrade_script_clock,
)
from .script_tool import CardScriptError, RunCardScript
from .st_macros import MacroContext, canonical_text, history_values
from .state_tool import SetCardState
from .tavern_media import (
    attach_scene_image,
    save_scene_image,
    scene_image,
    without_scene_images,
)
from .tavern_opening import (
    SCRIPT_CLOCK_UNAVAILABLE,
    WorldbookSnapshot,
    card_scripts_unavailable,
    prepare_tavern_opening,
)
from .tavern_state import Arguments, Play, TavernSession, normalize_saved_tavern_record
from .tavern_web import WEB_ACTIONS, call_web_panel
from .telemetry import LoreTrace, legacy_lore_view, mvu_summary, snapshot, summary
from .worldbook import TEMPLATE_BOOK_BUDGET, read_worldbook
from .worldbook_library import WorldbookNotFound, snapshot_detail, worldbook_for_play

logger = logging.getLogger(__name__)


class Attach(Arguments):
    cardId: str
    persona: Persona


class Notes(Arguments):
    notes: str


class MvuSelection(Arguments):
    ids: list[str] = Field(max_length=128)


class DisplayRegexToggle(Arguments):
    enabled: bool


class PanelSelection(Arguments):
    panelId: str
    index: int = Field(ge=0)


def _text(message: dict[str, object]) -> str:
    body = message.get("content")
    if isinstance(body, str):
        return body
    if isinstance(body, list):
        return "\n".join(p["text"] for p in body if isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str))
    return ""


def _display_rules(card: list[PromptRegexRule], preset: SessionPreset | None) -> list[PromptRegexRule]:
    rules = [*card, *preset.regexRules] if preset and preset.runtimeOptions.applyDisplayRegex else card
    return [rule for rule in rules if rule.enabled and rule.markdownOnly]


def _cost(text: str) -> int:
    return estimate_message_tokens(UserMessage(text))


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

    def _clear_request_state(self):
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
                if choices and "kt_roleplay.choices" in attached_renderers(agent) and self.novel.settings(self.binding).enableStoryChoices:
                    chat_text += "\n\n" + format_choice_fence(choices)
                await self._publish_assistant(controller, chat_text, image=self._committed_image)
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
                self.binding.set_state(PLAYER_INPUT, _text({"content": event.content}))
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

    def presentation_contribution(self, context: PluginContext) -> str | None:
        if not self._runtime_active or self.mode != "tavern" or not (self._record() or {}).get("enableStoryChoices", True):
            return None
        if "kt_roleplay.choices" not in attached_renderers(context.host_agent):
            return None
        return ("At the end of each completed narrative reply where the player can act next (not during tool-only steps), "
                f"append one closed ```kt_roleplay.choices JSON fence in the scene's language: {CHOICE_SHAPE}. "
                "Offer 3–4 genuinely distinct directions with a short tag, concise label and one-line summary. "
                "In text, use a concrete action or speech from {{user}}'s perspective, never a slash command. "
                "Do not choose or act for {{user}} in the prose. Free text remains available.")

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
                    "rp_create_cast_character",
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
                    "rp_create_cast_character",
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
        if legacy and legacy.counter and play.mvu and settled.mvu and self._script_turn_index() == 0:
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
        if (not self._runtime_active or not agent or agent.is_processing or self._script_turn_index() != 0 or not play.openingSent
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
        if not self.novel.settings(director).enableStoryChoices:
            patch["choices"] = None
        if patch:
            story = story.model_copy(update={"chapters": [*story.chapters[:-1], chapter.model_copy(update=patch)]})
        latest = self.story()
        if self._used_note(latest.author_note):
            story = story.model_copy(update={'author_note':AuthorNote(revision=latest.author_note.revision+1)})
        else:
            story = story.model_copy(update={"author_note": latest.author_note})
        memory = latest.memory_tables
        needs_fork = memory_due(memory, story.completed)
        if needs_fork:
            memory = reservation(memory, story.completed, story.latest_prose)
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
        view = self._roleplay_view()
        view['runtimeActive'] = self._runtime_active and self.binding is not None
        if self.mode in PURE_MODES:
            view.update(isolation=self._isolation, isolationDegradations=list(self._isolation_notes), providerCapabilities=self._capabilities().model_dump())
        return view

    def _roleplay_view(self) -> dict[str, object]:
        if self.novel:
            view = self.novel.view(self.binding)
            if self.mode == "novel" and view["active"]:
                view["mediaPool"] = media_pool(self.binding, self.novel.members(self.binding))
                view["revision"] = revision_view(self, self.story(), bool(view["isProcessing"]))
                view.update(self._controls_view(self.story()))
                settings = self.novel.settings(self.binding)
                preset, _ = self.novel.preset_state(self.binding)
                rules = _display_rules(settings.display_regex_rules, preset)
                view.update(applyDisplayRegex=settings.apply_display_regex, displayRegexCount=len(rules))
                if settings.apply_display_regex and rules:
                    bindings = {'char': settings.narrator.name if settings.narrator else settings.title,
                                'user': settings.playerName}
                    chapters = list(reversed(cast(list[dict[str, object]], view['chapters'])))
                    prose = [cast(str, chapter['prose']) for chapter in chapters]
                    for chapter, raw, display in zip(chapters, prose, project_display_chapters(prose, rules, bindings), strict=True):
                        if display != raw:
                            chapter['displayProse'] = display
            elif self.mode == 'novel':
                view.update(preset=None, presetRevision=0, applyDisplayRegex=True, displayRegexCount=0)
            return view
        record = self._record()
        if record is None:
            return {"mode": self.mode, "active": False, **({'preset': None, 'presetRevision': 0,
                'applyDisplayRegex': True, 'displayRegexCount': 0, 'displayPreview': None} if self.mode == 'tavern' else {})}
        if self.mode == "persona":
            return {"mode": self.mode, "active": True, **Attach.model_validate(record).model_dump()}
        play = TavernSession.model_validate(record)
        view = {"mode": self.mode, "active": True, "cardId": play.cardId, "name": play.card.name,
                "player": play.player.model_dump(), "greeting": play.greeting, "greetingIndex": play.greetingIndex,
                "enableStoryChoices": play.enableStoryChoices, "openingSent": play.openingSent, "hasPortrait": play.hasPortrait, "notes": play.notes,
                "worldbookEntries": len(play.worldbook.entries) if play.worldbook else None,
                "worldbookRef": play.worldbookRef,
                "worldbookDiagnostics": play.worldbook.diagnostics() if play.worldbook else None,
                "cardLoreDiagnostics": play.lore.diagnostics() if play.lore else None,
                "lore": legacy_lore_view(self._prompt_telemetry),
                "media": media_summary(play.media), "mediaIssues": play.media_issues,
                'legacyPlugins': play.legacy_plugins}
        if play.web_panel and play.web_panel_ready:
            panel_view: dict[str, object] = {'title': play.web_panel.title, 'readOnly': not self._runtime_active}
            if play.legacy_opening_web is not None:
                panel_view['source'] = 'legacyOpening'
                if play.legacy_reply_web is not None:
                    panel_view['latestMessageId'] = play.legacy_reply_web.turn
            view['webPanel'] = panel_view
        elif play.web_panel_issue is not None:
            view['webPanelIssue'] = play.web_panel_issue
        if play.scripts:
            clock_available = self._script_turn_index() is not None
            host_ok = self._runtime_active and clock_available
            issues = play.script_state.issues if clock_available else {**play.script_state.issues, "$host": SCRIPT_CLOCK_UNAVAILABLE}
            runnable = {s.id for s in approved(play.scripts, play.script_state)} if host_ok else set()
            views = [s.view() if s.id not in runnable else {
                **s.view(), 'buttons': visible_script_buttons(s, play.script_state.appended_buttons.get(s.id, [])),
            } for s in play.scripts]
            view["cardScripts"] = {"entries": views,
                                    "canEnable": host_ok and play.mvu is not None and any(
                                        s.enabled and (s.issue is None or s.issue in RETRYABLE_MODULE_ISSUES) for s in play.scripts),
                                   "enabled": bool(runnable),
                                   "issues": issues, 'inactiveEvents': play.script_state.inactive_events}
        selected = chosen_key(play.portrait_rules, play.state_fields, play.values)
        if selected is not None:
            view.update(hasPortrait=True, portraitKey=selected)
        if play.scene_media_rules:
            selected_scene = scene_image(play)
            view["sceneMediaKey"] = selected_scene.key if selected_scene else next(
                (asset.key for asset in play.media if asset.kind == "icon"), None)
        visible = public_fields(play.state_fields, play.values)
        if visible:
            view["stateFields"] = visible
        if play.native_panels or play.invalid_native_panels:
            view["nativePanels"] = public_panels(play.native_panels, play.state_fields, play.values)
            view["invalidNativePanels"] = play.invalid_native_panels
        if play.mvu is not None:
            view["mvu"] = mvu_view(self, play, full=False)
        preset, _ = preset_state(play.preset, play.preset_revision)
        rules = _display_rules(play.display_regex_rules, preset)
        view.update(applyDisplayRegex=play.apply_display_regex, displayRegexCount=len(rules), displayPreview=None)
        if play.apply_display_regex and rules:
            controller = self.binding.controller if self.binding else None
            reply = next((m for m in reversed(controller.conversation.get_messages())
                          if m.role == 'assistant' and not m.tool_calls), None) if controller else None
            if reply is not None and (raw := reply.get_text_content()):
                text, matches = apply_display_regex(raw, rules, role='assistant', depth=0,
                                                     bindings={'char': play.card.name, 'user': play.player.name})
                view['displayPreview'] = {'text': text, 'changed': text != raw, 'matches': matches}
        view.update(self._controls_view(play))
        view["headerSummary"] = header_summary(view, play.header_pins)
        return view

    def _controls_view(self, state) -> dict:
        preset, revision = (self.novel.preset_state(self.binding) if self.novel else
                            preset_state(state.preset, state.preset_revision))
        return {
            'preset': preset.view() if preset else None,
            'presetRevision': revision,
            "objectives": [item.model_dump() for item in state.objectives],
            "authorNote": state.author_note.model_dump(),
            "recentDice": recent_dice(self),
            "telemetrySummary": summary(self._prompt_telemetry),
            'memoryTablesSummary': memory_view(self,state.memory_tables),
        }

    def _history_macros(self) -> dict[str, str]:
        controller = self.binding.controller if self.binding else None
        if controller is None:
            return {}
        return history_values(
            (m.role, m.get_text_content()) for m in controller.conversation.get_messages()
            if m.role in ('user', 'assistant') and (m.metadata or {}).get('kind') != TOOL_FEEDBACK_KIND
        )

    def _lore_clock(self) -> int | None:
        controller = self.binding.controller if self.binding else None
        if controller is None:
            return None
        return sum(
            m.role in ("user", "assistant") and bool(m.content) and (m.metadata or {}).get("kind") != TOOL_FEEDBACK_KIND
            for m in controller.conversation.get_messages()
        )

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

    def _change_preset(self, action: str, args: dict[str, object]) -> None:
        if not self.binding or self.binding.session_store is None or (record := self._record()) is None:
            raise OwnerArgumentError('Start a persistent session before changing presets')
        if self.novel:
            current, revision = self.novel.preset_state(self.binding)
        else:
            play = TavernSession.model_validate(record)
            current, revision = preset_state(play.preset, play.preset_revision)
        request = (BindSessionPreset.model_validate(args) if action == 'bind_session_preset'
                   else TogglePresetBlock.model_validate(args) if action == 'toggle_preset_block'
                   else UpdatePresetRuntimeOptions.model_validate(args) if action == 'update_preset_options'
                   else ResetPresetBlocks.model_validate(args))
        if request.expectedRevision != revision:
            raise OwnerArgumentError('Session preset revision changed; reload before editing')
        next_revision = revision + 1
        if isinstance(request, BindSessionPreset):
            updated = preset_for_session(library_dir(), request.presetId, next_revision) if request.presetId else None
        elif current is None:
            raise OwnerArgumentError('Bind a session preset first')
        elif isinstance(request, UpdatePresetRuntimeOptions):
            changes = request.model_dump(exclude_none=True, exclude_unset=True, exclude={'expectedRevision'})
            updated = current.model_copy(update={'revision': next_revision, 'runtimeOptions': current.runtimeOptions.model_copy(update=changes)})
        elif isinstance(request, TogglePresetBlock):
            try:
                updated = apply_block_toggle(current, request.blockId, request.enabled)
            except ValueError as exc:
                raise OwnerArgumentError(str(exc)) from exc
        else:
            blocks = [b.model_copy(update={'enabled': current.defaultEnabled.get(b.id, b.enabled)}) for b in current.blocks]
            updated = current.model_copy(update={'blocks': blocks, 'revision': next_revision})
        # No await between the revision check and the write. A novel preference is not a chapter edit.
        if self.novel:
            self.novel.save_preset(self.binding, updated, next_revision)
        else:
            self._save({**record, 'preset': updated.model_dump() if updated else None, 'preset_revision': next_revision})

    async def _choose_panel_option(self, record, args):
        self.require_runtime()
        choice = PanelSelection.model_validate(args)
        play = TavernSession.model_validate(record)
        panel = next((p for p in play.native_panels if isinstance(p, ChoicePanel) and p.id == choice.panelId), None)
        if panel is None or choice.index >= len(panel.options):
            raise OwnerArgumentError('This action is not available for the current card')
        agent = self.binding.host_agent if self.binding else None
        if agent is None or not agent.is_running or agent.paused or agent.is_processing:
            raise OwnerArgumentError('Start or unpause the tavern and wait for it to become idle before sending an action')
        await agent.inject_input([{'type': 'text', 'text': panel.options[choice.index].text}], source='web')
        return self.ui_state()

    async def ui_call(self, action: str, args: dict[str, object], context, *,
                      prepared_worldbook: WorldbookSnapshot | None = None, prepared_preset: SessionPreset | None = None) -> dict[str, object] | None:
        if context is not None and context.multi_user:
            raise OwnerForbiddenError("Roleplay currently supports single-user KT hosts only")
        binding = self.binding
        # A stopped graph may expose saved state, not a model turn, script, or external panel action.
        if not self._runtime_active and action not in {
            'start_tavern', 'resume_scene', 'cards', 'detail', 'portrait', 'media', 'novel_worldbook_detail',
            'worldbook_slot_detail', 'set_worldbook', 'bind_library_worldbook', 'set_notes', 'set_story_choices', 'set_display_regex',
            'list_library_presets', 'bind_session_preset', 'toggle_preset_block', 'reset_preset_blocks', 'update_preset_options',
            'card_web_panel', 'card_web_state', 'get_memory_tables', 'get_mvu_tree', 'get_prompt_telemetry',
            'get_dice_receipt', 'roll_dice', 'set_author_note', 'upsert_objective', 'delete_objective',
            'set_header_pins', 'set_mvu_public', 'apply_persona', 'remove_persona', 'legacy_plugin_options',
        }:
            raise OwnerArgumentError('Start this creature in KT before using this action')
        try:
            self._reconcile_rewrite()
            if self.mode in ('tavern', 'novel') and action == 'list_library_presets':
                if args:
                    raise OwnerArgumentError('Listing presets takes no arguments')
                presets, _ = await to_thread(list_presets, library_dir())
                return {'presets': presets}
            if self.mode in ('tavern', 'novel') and action in ('bind_session_preset', 'toggle_preset_block', 'reset_preset_blocks', 'update_preset_options'):
                self._change_preset(action, args)
                view = self.ui_state()
                self.ui_emit('state', view)
                return view
            if action == 'set_display_regex' and self.mode in ('tavern', 'novel'):
                if binding is None or binding.session_store is None:
                    raise OwnerArgumentError('Start a persistent roleplay session first')
                toggle = DisplayRegexToggle.model_validate(args)
                if self.novel:
                    settings = self.novel.settings(binding)
                    binding.set_state('novelSettings', settings.model_copy(update={'apply_display_regex': toggle.enabled}).model_dump())
                elif (record := self._record()) is not None:
                    self._save({**record, 'apply_display_regex': toggle.enabled})
                else:
                    raise OwnerArgumentError('Start a tavern before changing display regex')
                view = self.ui_state()
                self.ui_emit('state', view)
                return view
            if action in MEMORY_ACTIONS:
                try:return await call_memory(self,action,args)
                except ValueError as exc:raise OwnerArgumentError(str(exc)) from exc
            if action in CONTROL_ACTIONS:
                try:
                    return await call_control(self,action,args)
                except ValueError as exc:
                    raise OwnerArgumentError(str(exc)) from exc
            if action in MVU_ACTIONS and self.mode == "tavern":
                return await call_mvu(self, action, args)
            if self.mode == "novel" and action in READER_ACTIONS:
                return await call_reader(self, action, args)
            if action == "set_story_choices" and self.mode == "tavern":
                record = self._record()
                if record is None:
                    raise OwnerArgumentError("Start a tavern before setting story choices")
                toggle = StoryChoicesToggle.model_validate(args)
                self._save({**record, "enableStoryChoices": toggle.enabled})
                view = self.ui_state()
                self.ui_emit("state", view)
                return view
            if action == "resume_scene" and self.mode == "novel":
                number = args.get("scene")
                if type(number) is not int or set(args) != {"scene"}:
                    raise OwnerArgumentError("Expected the current numeric scene identifier")
                await resume_scene(self, number)
                return self.ui_state()
            if action == "cards" and self.mode in ("persona", "tavern"):
                return cards_view(library_dir())
            if action in WEB_ACTIONS and self.mode == 'tavern':
                return await call_web_panel(self, action, args)
            if action == "worldbook_slot_detail" and self.mode == "tavern" and (record := self._record()) is not None:
                slot = args.get("slot")
                if set(args) != {"slot"} or slot not in ("embedded", "attached"):
                    raise OwnerArgumentError("Choose the embedded or attached worldbook")
                play = TavernSession.model_validate(record)
                if slot == "embedded":
                    return snapshot_detail(play.card.name, play.lore) if play.lore is not None else None
                name = play.worldbookRef["name"] if play.worldbookRef else ""
                return snapshot_detail(name, play.worldbook) if play.worldbook is not None else None
            if action in ('legacy_plugin_options', 'set_legacy_plugins', 'legacy_plugin_request') and self.mode == 'tavern':
                if (record := self._record()) is None:
                    raise OwnerArgumentError('Start a tavern before using legacy plugins')
                play = TavernSession.model_validate(record)
                if action == 'legacy_plugin_request':
                    return {**await self._request_legacy_plugin(LegacyRequest.model_validate(args), None)}
                if action == 'legacy_plugin_options':
                    if args:
                        raise OwnerArgumentError('Plugin options do not take any arguments')
                    providers = await to_thread(configured_plugins, library_dir())
                    return {'available': sorted(providers), 'enabled': play.legacy_plugins}
                requested = LegacySelection.model_validate(args).pluginIds
                if len(requested) != len(set(requested)):
                    raise OwnerArgumentError('Do not select the same plugin twice')
                if requested:
                    providers = await to_thread(configured_plugins, library_dir())
                    if any(name not in providers for name in requested):
                        raise OwnerArgumentError('Only plugins configured by the KT operator can be enabled')
                    if not self._runtime_active or self.binding is not binding or self._record() != record:
                        raise OwnerArgumentError('The tavern changed while setting plugins; try again')
                self._save(play.model_copy(update={'legacy_plugins': requested}).model_dump())
                view = self.ui_state()
                self.ui_emit('state', view)
                return {'enabled': requested}
            if action == "set_card_scripts" and self.mode == "tavern" and (record := self._record()) is not None:
                if set(args) != {"enabled"} or type(args["enabled"]) is not bool:
                    raise OwnerArgumentError("Expected an explicit script enable or disable choice")
                play = TavernSession.model_validate(record)
                if args["enabled"] and self._script_turn_index() is None:
                    raise OwnerArgumentError(SCRIPT_CLOCK_UNAVAILABLE)
                if args["enabled"]:
                    if play.mvu is None:
                        raise card_scripts_unavailable(play.scripts, play.mvu)
                    if not approved(play.scripts, play.script_state) and any(
                            s.enabled and not s.module and (s.issue is None or s.issue in RETRYABLE_MODULE_ISSUES)
                            for s in play.scripts):
                        scripts = await to_thread(link_card_scripts, library_dir(), play.cardId, play.scripts)
                        if not self._runtime_active or self.binding is not binding or self._record() != record:
                            raise OwnerArgumentError("The tavern changed while linking modules; try again")
                        if scripts != play.scripts:
                            unchanged = {old.id for old, new in zip(play.scripts, scripts) if old == new}
                            saved = {key: rows for key, rows in play.script_state.appended_buttons.items() if key in unchanged}
                            play = play.model_copy(update={"scripts": scripts, "script_state": play.script_state.model_copy(
                                update={'appended_buttons': saved})})
                    if not any(s.enabled and not s.issue for s in play.scripts):
                        self._save(play.model_dump())
                        self.ui_emit("state", self.ui_state())
                        raise card_scripts_unavailable(play.scripts, play.mvu)
                consent = script_fingerprint(play.scripts) if args["enabled"] else None
                permission = play.script_state.model_copy(update={'approved': consent})
                if consent != play.script_state.approved:
                    permission = permission.model_copy(update={'mvu_listeners': {}, 'issues': {}, 'inactive_events': {}})
                self._save(play.model_copy(update={'script_state': permission}).model_dump())
                view = self.ui_state()
                self.ui_emit("state", view)
                return view
            if action == "invoke_script_button" and self.mode == "tavern" and self._record() is not None:
                script_id, button = args.get("scriptId"), args.get("button")
                if set(args) != {"scriptId", "button"} or not isinstance(script_id, str) or not isinstance(button, str):
                    raise OwnerArgumentError("Expected a script id and a published button")
                agent = self.binding.host_agent if self.binding else None
                if agent and agent.is_processing:
                    raise OwnerArgumentError("Wait for the tavern to finish responding before using a script button")
                await self._scripts.fire("button:" + button, script_id=script_id)
                return self.ui_state()
            if action == "set_header_pins" and self.mode == "tavern" and (record := self._record()) is not None:
                pins = args.get("ids")
                if (set(args) != {"ids"} or not isinstance(pins, list) or len(pins) > MAX_HEADER_PINS
                        or any(not isinstance(key, str) for key in pins) or len(set(pins)) != len(pins)):
                    raise OwnerArgumentError("Choose up to eight different public summary items")
                view = self.ui_state()
                summary = view["headerSummary"]
                if not isinstance(summary, dict) or not set(pins).issubset(item["id"] for item in summary["options"]):
                    raise OwnerArgumentError("Only current public summary items can be pinned")
                play = TavernSession.model_validate(record)
                self._save(play.model_copy(update={"header_pins": pins}).model_dump())
                view = self.ui_state()
                self.ui_emit("state", view)
                return view
            if action == "set_mvu_public" and self.mode == "tavern" and (record := self._record()) is not None:
                selection = MvuSelection.model_validate(args).ids
                play = TavernSession.model_validate(record)
                if play.mvu is None or len(selection) != len(set(selection)) or not set(selection).issubset(
                    item["id"] for item in public_options(play.mvu.values)
                ):
                    raise OwnerArgumentError("Choose existing variable paths only")
                pins = [key for key in play.header_pins if not key.startswith("mvu:") or key[4:] in selection]
                legacy = play.legacy_opening_web
                if legacy and legacy.counter and set(selection) != set(play.mvu_public):
                    legacy = legacy.model_copy(update={'counter_revision': legacy.counter_revision + 1})
                self._save(play.model_copy(update={'mvu_public': selection, 'header_pins': pins,
                                                  'legacy_opening_web': legacy}).model_dump())
                view = self.ui_state()
                self.ui_emit("state", view)
                return view
            if action == "choose_panel_option" and self.mode == "tavern" and (record := self._record()) is not None:
                return await self._choose_panel_option(record, args)
            if action == "media" and self.mode == "tavern" and self._record() is not None:
                play = TavernSession.model_validate(self._record())
                key = args.get("key")
                if args.get("id") != play.cardId or not isinstance(key, str) or not any(item.key == key for item in play.media):
                    raise OwnerArgumentError("Only media from the selected tavern card can be viewed here")
                return {**await to_thread(media_view, library_dir(), play.cardId, key)}
            if action in ("detail", "portrait") and (self.mode != "npc" or action == "portrait"):
                key = args.get("id")
                if not isinstance(key, str) or not key:
                    raise OwnerArgumentError("A card id is required")
                if self.mode == "novel" and (self.novel is None or action != "portrait" or key not in {m.cardId for m in self.novel.members(self.binding)}):
                    raise OwnerArgumentError("The reader can only request portraits from this cast")
                if self.mode == "npc" and key != self.ui_state().get("cardId"):
                    raise OwnerArgumentError("Only this NPC's portrait can be requested")
                if action == "detail":
                    return card_detail(library_dir(), key)
                selected = args.get("variant")
                if selected is not None:
                    view = self.ui_state()
                    entries = view["cast"] if self.mode == "novel" else [view]
                    if not isinstance(selected, str) or not isinstance(entries,list) or not any(isinstance(e,dict) and e.get("cardId") == key and e.get("portraitKey") == selected for e in entries):
                        raise OwnerArgumentError("Portrait is not selected in this session")
                return portrait_view(library_dir(), key, selected)
            if action == "apply_persona" and self.mode == "persona":
                request = Attach.model_validate(args)
                get_card(library_dir(), request.cardId)
                self._save(request.model_dump())
            elif action == "remove_persona" and self.mode == "persona":
                self._save(None)
            elif action == "start_tavern" and self.mode == "tavern":
                if self._record() is not None:
                    raise OwnerArgumentError("This session already has an opening; start a new session for another game")
                if binding is None or binding.session_store is None:
                    raise OwnerArgumentError("Start a persistent session before setting an opening")
                agent = binding.host_agent
                if not self._runtime_active or agent is None or not agent.is_running or agent.paused:
                    raise OwnerArgumentError('Start this creature in KT before setting its opening, or unpause it if paused')
                if agent.is_processing:
                    raise OwnerArgumentError("Wait for the session to become idle before setting its opening")
                choice = Play.model_validate(args)
                ticket = self.require_runtime()

                def check_opening_target() -> None:
                    self.require_runtime(ticket)
                    if (self._opening_id is not None or self._record() is not None
                            or not agent.is_running or agent.paused or agent.is_processing):
                        raise OwnerArgumentError('The session changed before its opening could be set')

                card = await to_thread(get_card, library_dir(), choice.cardId, with_scripts=True)
                check_opening_target()
                if pack := card.gameplay_pack:
                    tavern_creature(pack)
                    provider = agent.plugins.get_plugin(pack.name) if agent and agent.plugins.is_enabled(pack.name) else None
                    validate = getattr(provider, 'validate_roleplay_settings', None)
                    if not callable(validate):
                        raise OwnerArgumentError(f'Start this card with the {pack.name} gameplay creature')
                    validate(pack.model_copy(deep=True).settings)
                play, enable_scripts = await prepare_tavern_opening(
                    library_dir(), choice, card, prepared_worldbook=prepared_worldbook,
                    has_script_clock=lambda: self._script_turn_index() is not None, ensure_current=check_opening_target,
                )
                if prepared_preset is None:
                    key = choice.presetId if 'presetId' in choice.model_fields_set else await to_thread(default_preset_for_card, library_dir(), choice.cardId)
                    if key:
                        prepared_preset = await to_thread(preset_for_session, library_dir(), key)
                check_opening_target()
                play = play.model_copy(update={'preset': prepared_preset, 'preset_revision': prepared_preset.revision if prepared_preset else 0})
                await self._complete_opening(play, enable_scripts, ticket)
            elif action in ("set_worldbook", "bind_library_worldbook") and self.mode == "tavern" and (record := self._record()) is not None:
                book_ref = None
                if action == "set_worldbook":
                    if set(args) != {"book"} or (args["book"] is not None and not isinstance(args["book"], dict)):
                        raise OwnerArgumentError("Expected a world-info object or null to remove the book")
                    book = read_worldbook(args["book"]) if args["book"] is not None else None
                else:
                    book_id = args.get("bookId")
                    if set(args) != {"bookId"} or (book_id is not None and (not isinstance(book_id, str) or not book_id)):
                        raise OwnerArgumentError("Expected a library book id or null to remove the book")
                    book_ref, book = worldbook_for_play(library_dir(), book_id) if book_id is not None else (None, None)
                existing = TavernSession.model_validate(record)
                timers = {kind: starts for kind, starts in existing.lore_activation.items() if kind != "worldbook"}
                self._save(existing.model_copy(update={"worldbook": book, "worldbookRef": book_ref, "lore_activation": timers}).model_dump())
                assert self.binding is not None
                self._prompt_telemetry = None
            elif action == "set_notes" and self.mode == "tavern" and self._record() is not None:
                existing = TavernSession.model_validate(self._record())
                self._save(existing.model_copy(update=Notes.model_validate(args).model_dump()).model_dump())
            else:
                raise OwnerArgumentError(f"Action {action!r} is not available in the current {self.mode} session")
        except (ValidationError, CardError, CardNotFound, PresetNotFound, WorldbookNotFound, CardScriptError, SceneError, GameplayPackUnavailable, LegacyPluginError, SettlementRejected, PluginBlockError) as exc:
            raise OwnerArgumentError(f"Invalid roleplay request: {exc}") from exc
        view = self.ui_state()
        self.ui_emit("state", view)
        return view

    async def _complete_opening(self, play: TavernSession, enable_scripts: bool, ticket) -> None:
        # Stage locally: no saved card, script receipt, or panel is published before the opening commits.
        opening_id = self._opening_id = uuid4().hex
        try:
            if enable_scripts:
                staged = await self._scripts.fire('opening', sequence=0, opening=play)
                if not isinstance(staged, TavernSession):
                    raise CardScriptError('The opening script did not finish preparing this tavern')
                play = staged
            self.require_runtime(ticket)
            changes = {'openingId': opening_id, 'openingSent': bool(play.greeting), 'web_panel_ready': True}
            if play.greeting and play.legacy_opening_web and play.mvu:
                changes['legacy_opening_web'] = play.legacy_opening_web.model_copy(update={'values': play.mvu.values})
            play = play.model_copy(update=changes)
            self._check_unpublished_opening(play, ticket)
            if play.greeting:
                await self.publish_opening(play.greeting, opening=play)
            else:
                self._save(play.model_dump())
        finally:
            if self._opening_id == opening_id:
                self._opening_id = None

    def _check_unpublished_opening(self, play: TavernSession, ticket) -> None:
        binding, _, _ = self.require_runtime(ticket)
        agent = binding.host_agent
        if (agent is None or self._opening_id != play.openingId or self._record() is not None or not agent.is_running
                or agent.paused or agent.is_processing):
            raise OwnerArgumentError('The session changed before its opening could be published')

    async def _tavern_scene_image(self, opening: TavernSession | None = None) -> ImagePart | None:
        binding = self.binding
        store = binding.session_store if binding is not None else None
        record = self._record() if self.mode == "tavern" and store is not None else None
        if binding is None or store is None or (opening is None and (not record or not record.get('scene_media_rules'))):
            return None
        play = opening or TavernSession.model_validate(record)
        if not play.scene_media_rules or (scene := scene_image(play)) is None:
            return None
        try:
            image = await to_thread(save_scene_image, library_dir(), play.cardId, scene, store)
        except (CardError, CardNotFound, OSError, ValueError) as exc:
            logger.warning("Could not attach a Roleplay scene image: %s", exc)
            return None
        if self.binding is binding and binding.session_store is store and self._record() == record:
            return image
        return None

    async def publish_opening(self, text: str, *, opening: TavernSession | None = None) -> None:
        binding = self.binding
        if not self._runtime_active or binding is None or binding.controller is None:
            raise OwnerArgumentError("Publishing requires a live controller")
        controller, agent, store = binding.controller, binding.host_agent, binding.session_store
        ticket = self.require_runtime()
        history = getattr(agent, "_session_output", None)
        image = await self._tavern_scene_image(opening)
        if not self._runtime_active or self.binding is not binding or binding.controller is not controller or binding.session_store is not store:
            raise OwnerArgumentError("The session changed before publishing its opening")

        # KT 2.2.2 treats every live text frame as model streaming, and a
        # synthetic processing_end would also activate Studio's summary hook.
        # Persist the opening first, then refresh attached chats as already idle.
        from kohakuterrarium.studio.attach._event_stream import StreamOutput

        await binding.emit(OutputEvent(type="assistant_round_start"))
        if not self._runtime_active or self.binding is not binding:
            raise OwnerArgumentError('The session changed before publishing its message')
        sink = history or binding
        if opening is not None:
            self._check_unpublished_opening(opening, ticket)
            if history is None or store is None:
                raise OwnerArgumentError('Publishing a tavern opening requires persistent history')
            self._publishing_opening = True
            try:
                await history.emit(OutputEvent(type='text', content=text))
                # Acknowledging an accepted history write belongs to its store, even if the runtime just stopped.
                owner = self.binding
                if (not owner or owner.host_agent is not agent or owner.agent_name != binding.agent_name
                        or owner.session_store is not store or self._record() is not None):
                    raise OwnerArgumentError('The opening was delivered but its original session is no longer available')
                self._save(opening.model_dump())
                message = controller.conversation.append('assistant', text, metadata={'roleplayOpeningId': opening.openingId})
            finally:
                self._publishing_opening = False
        else:
            message = controller.conversation.append('assistant', text)
            await sink.emit(OutputEvent(type='text', content=text))
        self.require_runtime(ticket)
        if image is not None:
            # Like the opening text, persist it and let the idle refresh load
            # the whole row rather than synthesize a live model turn.
            await sink.emit(attach_scene_image(message, image))
            self.require_runtime(ticket)
        wire = message.to_dict()
        if opening is not None:
            # KT's provider-oriented to_dict omits internal metadata. Keep the receipt in the journal only.
            wire['metadata'] = {'roleplayOpeningId': opening.openingId}
        await binding.emit(OutputEvent(type='assistant_message', payload={'message': wire}))
        self.require_runtime(ticket)
        if history is None:
            return
        await history.drain()
        self.require_runtime(ticket)
        if agent is not None and not agent.is_processing:
            for output in agent.output_router._secondary_outputs:
                if isinstance(output, StreamOutput):
                    output._put({"type": "idle"})

    async def _publish_assistant(self, controller, text: str, *, image: ImagePart | None = None) -> None:
        binding = self.binding
        if not self._runtime_active or binding is None:
            raise OwnerArgumentError("Publishing requires a live session")
        ticket = self.require_runtime()
        await binding.emit(OutputEvent(type="assistant_round_start"))
        if not self._runtime_active or self.binding is not binding:
            raise OwnerArgumentError('The session changed before publishing its message')
        message = controller.conversation.append("assistant", text)
        await binding.emit(OutputEvent(type="text", content=text))
        self.require_runtime(ticket)
        if image is not None:
            await binding.emit(attach_scene_image(message, image))
            self.require_runtime(ticket)
        await binding.emit(OutputEvent(type="assistant_message", payload={"message": message.to_dict()}))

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
        if not self._runtime_active:
            return None
        binding = self._active_binding
        if self.mode != "tavern" or binding is None or binding.controller is None or not response.strip():
            return
        controller = binding.controller
        message = controller._completed_assistant_message
        history = controller.conversation.get_messages()
        if message is None or not history or history[-1] is not message or message.tool_calls:
            return
        if controller._interrupted:
            return
        # Native calls are present on the message; text-mode calls are encoded
        # in the prose. Neither an intermediate call nor an aborted reply gets CG.
        if not controller._is_native_mode and any(
            is_action_event(event) for event in parse_full(message.get_text_content(), controller._parser_config)
        ):
            return
        if (active := self._script_turn()) is not None:
            await self._scripts.fire('assistant', sequence=active[1], args={'text':response[:MAX_MESSAGE_SNIPPET]})
        record = self._record()
        if not self._runtime_active or not record or self.binding is not binding or controller._interrupted or controller._completed_assistant_message is not message:
            return None
        rewritten = None
        if record.get('mvu') is not None or (record.get('memory_tables') or {}).get('auto_mode') == 'fork':
            await finish_tavern(self, controller, message, response)
            if not self._runtime_active or self.binding is not binding or controller._completed_assistant_message is not message or controller._interrupted:
                return None
            current = (self._record() or {}).get('mvu') or {}
            if current.get('settled_turn') is not None and current['settled_turn'] == self._script_turn_index():
                try:
                    span = response_span(response)
                except ValueError:
                    span = None
                if span:
                    rewritten = (response[:span[0]] + response[span[1]:]).rstrip()
        if record.get('scene_media_rules'):
            image = await self._tavern_scene_image()
            if (image is not None and self._runtime_active and self.binding is binding and not controller._interrupted
                    and controller._completed_assistant_message is message):
                await binding.emit(attach_scene_image(message, image))
        if (self._note_ticket is not None and self._runtime_active and self.binding is binding and not controller._interrupted
                and controller._completed_assistant_message is message):
            current_play = TavernSession.model_validate(self._record())
            if self._used_note(current_play.author_note):
                self._save(
                    current_play.model_copy(
                        update={"author_note": AuthorNote(revision=current_play.author_note.revision + 1)}
                    ).model_dump()
                )
                self._note_ticket = None
                self.ui_emit("state", self.ui_state())
        if (self._runtime_active and self.binding is binding and controller._completed_assistant_message is message
                and not controller._interrupted
                and (record.get('display_regex_rules') or (record.get('preset') or {}).get('regexRules'))):
            self.ui_emit('state', self.ui_state())
        # KT replaces the entire canonical content on a rewrite. Never flatten its parts or erase a block-only reply.
        if (
            rewritten
            and self._runtime_active
            and isinstance(message.content, str)
            and self.binding is binding
            and controller._completed_assistant_message is message
            and not controller._interrupted
        ):
            return rewritten
        return None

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
        ticket = self.require_runtime()
        self._install_request_guard(ticket[0])
        if self.mode == 'novel':
            self._reconcile_rewrite()
            if self._check_restored_rewrite and active_revision(ticket[0]):
                raise PluginBlockError('Wait for the restored cast before continuing the interrupted rewrite')
            self._watch_queued_rewrite()
        epoch = self._prompt_epoch
        llm = getattr(self.binding.host_agent, 'llm', None) if self.binding else None
        if not self.binding or not self.binding.host_agent:
            return None
        macro_history = self._history_macros() if self.binding.controller is not None else history_values(
            (row.get('role', ''), canonical_text(row.get('content'))) for row in messages
        )
        messages, outbound_mcp = without_mcp_section(messages)
        self.check_isolation(self.binding.host_agent, outbound_mcp=outbound_mcp)
        self._request_options.set(None)
        world_depth = []
        trace = LoreTrace()
        record = self._record()
        play = TavernSession.model_validate(record) if self.mode == 'tavern' and record is not None else None
        preset = None
        if play:
            preset, _ = preset_state(play.preset, play.preset_revision)
        elif self.mode == 'novel' and self.novel and self.binding:
            preset, _ = self.novel.preset_state(self.binding)
        char_name = player_name = ''
        macro_fields = {}
        card_display_rules = []
        display_enabled = True
        note = AuthorNote()
        segments = {"dynamicLore": "", "stateAndMvu": "", "objectivesAndDirector": "", "chaptersOrOther": "", "memoryTables": ""}
        if (active := self._script_turn()) is not None:
            controller, turn = active
            history = controller.conversation.get_messages()
            if history:
                message = history[-1]
                if message.role == "user" and (message.metadata or {}).get("kind") != TOOL_FEEDBACK_KIND:
                    await self._scripts.fire("user", sequence=turn, args={"text": message.get_text_content()[:MAX_MESSAGE_SNIPPET]})
                    self.require_runtime(ticket)
                    record = self._record()
                    play = TavernSession.model_validate(record) if record is not None else None
        if self.novel:
            head = self.novel.prompt_head(self.binding)
            tail = self.novel.prompt_tail(self.binding)
            if self.mode == "npc":
                return insert_roleplay_context(insert_tail_context(messages, tail), head)
            if self.mode == "novel":
                story = self.story()
                segments["stateAndMvu"] = tail
                recent = story_chapters(story)[-3:]
                chapters = ('\n\n## Committed Chapters\n' + '\n\n'.join(
                    f'{c.number}. {c.title}\n{split_choices(c.prose)[0][-1800:]}' for c in recent)
                    + '\nThese chapters supersede earlier drafts.' if recent else '')
                segments["chaptersOrOther"] = chapters
                tail += chapters
                messages = without_scene_images(messages)
                settings = self.novel.settings(self.binding)
                char_name = settings.narrator.name if settings.narrator else settings.title
                player_name = settings.playerName
                macro_fields = {'persona': settings.playerPersona, 'scenario': settings.premise,
                                'description': settings.narrator.description if settings.narrator else '',
                                'personality': settings.narrator.personality if settings.narrator else ''}
                card_display_rules = settings.display_regex_rules
                display_enabled = settings.apply_display_regex
                shelves = self.novel.worldbooks(self.binding)
                timed = [
                    row.id for row in shelves if any(e.sticky_messages or e.cooldown_messages for e in row.book.entries)
                ]
                count = self._lore_clock() if timed else None
                clocks = (
                    {key: LoreTiming(count, story.lore_activation.get(key, {})) for key in timed}
                    if count is not None
                    else {}
                )
                lore = await novel_lore(messages, shelves, settings, _text, _cost, trace=trace, timing_by_book=clocks, depth_entries=world_depth)
                if self._prompt_epoch is not epoch or (shelves and self.story() != story):
                    raise PluginBlockError("Director session changed during prompt assembly; retry this request")
                if clocks:
                    timers_next = {key: clock.next for key, clock in clocks.items() if clock.next}
                    if timers_next != story.lore_activation:
                        self._save(story.model_copy(update={"lore_activation": timers_next}).model_dump())
                if lore:
                    segments["dynamicLore"] = "\n\n## World Context\n" + '\n\n'.join(lore)
                    tail += segments["dynamicLore"]
                media = media_pool(self.binding, self.novel.members(self.binding))
                if media:
                    media_text = "\nAvailable local scene image keys: " + json.dumps(
                        [{k: item[k] for k in ("key", "name")} for item in media], ensure_ascii=False
                    )
                    tail += media_text
                    segments["chaptersOrOther"] += media_text
                segments['memoryTables']=memory_tables_tail(story.memory_tables)
                note = story.author_note
                segments["objectivesAndDirector"] = director_tail(story.objectives, note)
        elif record is None:
            return messages if outbound_mcp else None
        else:
            assert play is not None
            char_name, player_name = play.card.name, play.player.name
            macro_fields = {'persona': play.player.description, 'scenario': play.card.scenario,
                            'description': play.card.description, 'personality': play.card.personality}
            card_display_rules = play.display_regex_rules
            display_enabled = play.apply_display_regex
            messages = without_scene_images(messages)
            history = [_text(m) for m in messages if m.get("role") in ("user", "assistant")]
            sources: dict[Literal["lore", "worldbook"], LoreBook] = {}
            if play.lore is not None:
                sources["lore"] = play.lore
            if play.worldbook is not None:
                sources["worldbook"] = play.worldbook
            books = list(sources.values())
            timers = {
                kind
                for kind, book in sources.items()
                if any(e.sticky_messages or e.cooldown_messages for e in book.entries)
            }
            chat_count = None
            if timers or any(entry.delay_messages for book in books for entry in book.entries):
                chat_count = self._lore_clock()
            # Reserve worker slots for entries that can activate now before speculating about recursive matches.
            authored, recursive = [], []
            scan = {}
            base_matches: dict[str, BaseMatches] = {}
            regex_budget = MatchBudget()
            has_templates = False
            for kind, book in sources.items():
                for index, entry in enumerate(book.entries):
                    if not entry.enabled or not entry.content_template:
                        continue
                    has_templates = True
                    depth = book.scan_depth if entry.scan_depth is None else entry.scan_depth
                    if depth not in scan:
                        scan[depth] = "\n".join(history[-depth:]) if depth else ""
                    matched_keys: list[str] = []
                    try:
                        score = entry.match_score(scan[depth], regex_budget, matched_keys=matched_keys)
                    except TimeoutError:
                        score = None
                    base_matches.setdefault(kind, {})[index] = score, matched_keys
                    if score is not None or str(index) in play.lore_activation.get(kind, {}):
                        authored.append(entry.content)
                    elif book.recursive_scanning and not entry.exclude_recursion:
                        recursive.append(entry.content)
            rendered, template_failures = {}, 0
            if authored or recursive:
                rendered, template_failures = await to_thread(
                    render_templates, authored + recursive, play.mvu.values if play.mvu else {}, play.player.name
                )
                latest = self._record()
                if self._prompt_epoch is not epoch or latest is None or not same_tavern_inputs(record, latest):
                    raise PluginBlockError("Roleplay session changed while rendering the worldbook; retry this turn")
                # Render with the captured preset but merge lore timers into the current save.
                record = latest
            entries = []
            allowance = TEMPLATE_BOOK_BUDGET if has_templates else 2048
            remaining = allowance

            def lore_cost(text: str) -> int:
                return _cost(render_tavern_text(text, play.card, play.player))

            outlets = tavern_outlets(play.card)
            head_ids = tavern_head_ids(books, outlets)
            trace.total = sum(len(book.entries) for book in books)
            trace.budget = min(allowance, sum(book.token_budget for book in books))
            trace.failures = template_failures
            activation = dict(play.lore_activation)
            for kind, book in sources.items():
                timing = (
                    LoreTiming(chat_count, activation.get(kind, {}))
                    if kind in timers and chat_count is not None
                    else None
                )
                start = len(trace.entries)
                chosen = active_entries(
                    book,
                    history,
                    lore_cost,
                    remaining,
                    chat_messages=chat_count,
                    regex_budget=regex_budget,
                    outlets=outlets,
                    timing=timing,
                    rendered_templates=rendered,
                    trace=trace.entries,
                    source=kind,
                    head_ids=head_ids,
                    base_matches=base_matches.get(kind),
                )
                entries.extend(chosen)
                remaining -= sum(e["tokens"] for e in trace.entries[start:])
                if timing is not None and timing.next:
                    activation[kind] = timing.next
                elif timing is not None:
                    activation.pop(kind, None)
            if activation != play.lore_activation:
                self._save({**record, 'lore_activation': activation})
            static_lore, dynamic_lore = tavern_lore_context(play.card, play.player, books, entries, head_ids=head_ids, include_depth=False)
            world_depth = [(entry.depth, entry.insertion_order, render_tavern_text(entry.content, play.card, play.player))
                           for entry in entries if entry.position == 'at_depth']
            head = render_prose_tavern_head(play.card, play.player, play.notes, static_lore)
            if not play.enableStoryChoices:
                head += "\nDo not output a kt_roleplay.choices block."
            elif self.binding and (choice_direction := self.presentation_contribution(self.binding)):
                head += "\n" + choice_direction
            state = []
            if play.state_fields:
                state.append(
                    "Use rp_set_card_state for changed declared fields only. Settle independent in-world actions "
                    "in separate tool calls, even in the same turn. Group only steps that must succeed together. "
                    "Do not replay successful calls if a different call fails. Keep private fields out of prose.\n"
                    + json.dumps(model_fields(play.state_fields, play.values), ensure_ascii=False)
                )
            gameplay = public_panels(
                [panel for panel in play.native_panels if isinstance(panel, (InventoryPanel, QuestPanel))],
                play.state_fields,
                play.values,
            )
            if gameplay:
                state.append(
                    "For an inventory or quest action, use rp_apply_gameplay with these panel IDs; "
                    "do not replace inventory contents or set a quest to its completed value through rp_set_card_state.\n"
                    + json.dumps(gameplay, ensure_ascii=False)
                )
            if play.mvu is not None:
                instruction = (
                    "Write the narrative; an independent settlement follows the completed reply."
                    if play.mvu_settle_mode == "fork"
                    else "Use rp_update_mvu or rp_apply_mvu_update for justified changes."
                )
                state.append(
                    instruction + " Variables not selected for display are private; do not copy "
                    "their values into prose.\n"
                    + json.dumps(
                        {
                            "mvu_variables": play.mvu.values,
                            "mvu_displayed_paths": [json.loads(key) for key in play.mvu_public],
                        },
                        ensure_ascii=False,
                    )
                )
            if play.script_state.approved and self._script_turn_index() is not None:
                script_choices = [
                    {"id": script.id, "name": script.name} for script in approved(play.scripts, play.script_state)
                ]
                if script_choices:
                    state.append(
                        "Only use rp_run_card_script for a justified action with a registered ID from this list:\n"
                        + json.dumps(script_choices, ensure_ascii=False)
                    )
            tail = render_prose_tavern_tail(dynamic_lore, state)
            segments["dynamicLore"] = render_prose_tavern_tail(dynamic_lore, [])
            segments["stateAndMvu"] = "\n".join(state)
            segments["chaptersOrOther"] = '## Current State' if state else ''
            segments['memoryTables']=memory_tables_tail(play.memory_tables)
            note = play.author_note
            segments["objectivesAndDirector"] = director_tail(play.objectives, note)
        if self._prompt_epoch is not epoch:
            raise PluginBlockError("The session stopped during prompt assembly")
        tail += segments['objectivesAndDirector'] + segments['memoryTables']
        caps = self._capabilities()
        macro_context = MacroContext({'char': char_name, 'user': player_name, **macro_fields, **macro_history},
                                     play.mvu.values if play and play.mvu else {},
                                     {f.key: play.values.get(f.key, f.initial) for f in play.state_fields} if play else {})
        compiled = compile_rp_messages(messages, preset=preset, capabilities=caps, prose_head=head, prose_tail=tail,
                                       char_name=char_name, player_name=player_name, world_depth=world_depth, macro_context=macro_context,
                                       system_prompt_clean=not self._mcp_prompt_dirty,
                                       imported_system_restriction=self._role_restriction(preset, play, messages))
        options, applied, notes = sync_session_sampling(preset, caps, llm)
        if options and self._guarded_chat is not None:
            self._request_options.set((ticket, llm, current_task(), options))
        elif options:
            applied = {}
            notes.append('No request-scoped sampling adapter available.')
        if world_depth:
            segments['dynamicLore'] += '\n'.join(text for _,_,text in world_depth)
        segments['chaptersOrOther'] += compiled.explicit_prefill
        segments['presetTail'] = compiled.tail_text
        segments['presetDepth'] = compiled.depth_text
        preset_info = None if preset is None else {'presetId':preset.presetId, 'name':preset.name, 'revision':preset.revision,
            'headTokens':_cost(compiled.head_text) if compiled.head_text else 0, 'depthTokens':_cost(compiled.depth_text) if compiled.depth_text else 0,
            'tailTokens':_cost(compiled.tail_text) if compiled.tail_text else 0, **active_counts(preset.blocks),
            **regex_counts(preset.regexRules), 'prefillApplied':compiled.prefill_applied, 'regexMatches':compiled.regex_matches, 'samplingApplied':applied,
            'regexEnabled': preset.runtimeOptions.applyPromptRegex, 'hasSystemBlocks': any(b.enabled and b.sourceRole == 'system' for b in preset.blocks),
            'providerTier':caps.tier, 'systemRoleHonored':compiled.system_role_honored, 'degradations':[*self._isolation_notes, *compiled.degradations, *notes]}
        self._note_ticket = self._note_key(note) if note.once and note.text else None
        previous = summary(self._prompt_telemetry)
        self._prompt_telemetry = snapshot(
            self.mode, compiled.static_key, self._previous_head, compiled.history, trace, mvu_summary(play), segments, _text,
            preset_info=preset_info, isolation=self._isolation, capabilities=caps.model_dump(), compiled=compiled
        )
        self._prompt_telemetry.update({**regex_counts(preset.regexRules if preset else []),
            'applyDisplayRegex': display_enabled,
            'displayRegexCount': len(_display_rules(card_display_rules, preset)), 'regexMatches': compiled.regex_matches})
        self._prompt_telemetry['degradations'] = list(dict.fromkeys([*self._isolation_notes, *compiled.degradations, *notes]))
        self._previous_head = compiled.static_key
        if summary(self._prompt_telemetry) != previous:
            self.ui_emit("state", self.ui_state())
        return compiled.messages
