"""Handle roleplay owner actions and settle Tavern openings and replies."""

from __future__ import annotations

import logging
from asyncio import to_thread
from typing import TYPE_CHECKING
from uuid import uuid4

from kohakuterrarium.errors import AgentNotRunningError, ConflictError
from kohakuterrarium.llm.message import ImagePart, changed, make_multimodal_content
from kohakuterrarium.modules.output.event import OutputEvent
from kohakuterrarium.modules.plugin.base import PluginBlockError, PluginContext
from kohakuterrarium.modules.ui_owner import OwnerArgumentError, OwnerForbiddenError
from kohakuterrarium.parsing import (
    CommandEvent,
    SubAgentCallEvent,
    ToolCallEvent,
    parse_full,
)
from kohakuterrarium.session.conversation.chosen import normalize_branch_view
from kohakuterrarium.session.conversation.continuation import (
    persist_branch_view,
    selected_branch_view,
)
from pydantic import Field, ValidationError

from .cards import CardError
from .chat_status_widget import emit_chat_status
from .director_state import AuthorNote
from .errors import SettlementRejected
from .gameplay_pack import GameplayPackUnavailable, tavern_creature
from .library import CardNotFound, get_card
from .library_view import card_detail, cards_view, media_view, portrait_view
from .memory_fork import finish_tavern
from .memory_tables_session import ACTIONS as MEMORY_ACTIONS
from .memory_tables_session import call_memory
from .mvu import public_options
from .mvu_legacy import response_span, strip_ui_markers, truncated_span
from .mvu_session import (
    MVU_ACTIONS,
    call_mvu,
    current_answer,
    list_settlement_models,
    settlement_model,
    validate_settlement_model,
)
from .novel import SceneError, StoryChoicesToggle, format_choice_fence, split_choices
from .novel_reader import READER_ACTIONS, call_reader
from .panels import ChoicePanel
from .paths import library_dir
from .persona_library import (
    PersonaNotFound,
    PlayerPersonaSelection,
    get_persona,
    persona_state,
)
from .play_controls import ACTIONS as CONTROL_ACTIONS
from .play_controls import call_control
from .preset_library import (
    PresetNotFound,
    default_preset_for_card,
    list_presets,
    preset_for_session,
    upgrade_builtin,
)
from .presets import (
    BindSessionPreset,
    ResetPresetBlocks,
    SessionPreset,
    TogglePresetBlock,
    UpdatePresetRuntimeOptions,
    apply_block_toggle,
    preset_state,
)
from .projections import Player
from .quick_replies import delete_quick_reply, save_quick_reply
from .recovery import resume_scene
from .runtime_views import Attach, idle_tavern, tavern_actions
from .script_session import approved
from .script_tool import CardScriptError
from .tavern_jsonl import export_file, import_messages, notify_idle, parse_chat_rows
from .tavern_media import save_scene_image, scene_image, scene_image_event
from .tavern_opening import (
    SCRIPT_CLOCK_UNAVAILABLE,
    WorldbookSnapshot,
    card_scripts_unavailable,
    prepare_tavern_opening,
    resolve_tavern_player,
)
from .tavern_state import (
    Arguments,
    Play,
    PresentationSelection,
    TavernGuest,
    TavernSession,
)
from .tavern_turns import CONTINUE_INPUT, SPEAKER_SOURCE, greeting_turn, speaker_input
from .tavern_web import open_card_web_app
from .worldbook import read_worldbook
from .worldbook_library import WorldbookNotFound, snapshot_detail, worldbook_for_play

if TYPE_CHECKING:
    from .runtime import RoleplayPlugin


logger = logging.getLogger(f"{__package__}.runtime")


class SettlementSelection(Arguments):
    model: str | None


class Notes(Arguments):
    notes: str


class MvuSelection(Arguments):
    ids: list[str]


class DisplayRegexToggle(Arguments):
    enabled: bool


class QuickReply(Arguments):
    id: str | None = None
    label: str
    text: str


class ReplyId(Arguments):
    id: str


class PlayerText(Arguments):
    text: str


class ChatImport(Arguments):
    content: str


class GuestId(Arguments):
    cardId: str


class GuestEntry(GuestId):
    context: str = ''


class Speaker(Arguments):
    cardId: str | None = None
    note: str = ''


class TavernContinuation(Arguments):
    branchView: dict[str | int, int] | None = None


class TavernSwipe(TavernContinuation):
    turnIndex: int | None = Field(default=None, gt=0)


class PanelSelection(Arguments):
    panelId: str
    index: int = Field(ge=0)


async def tavern_continue_or_swipe(plugin: RoleplayPlugin, binding: PluginContext, action: str, args: dict[str, object]) -> dict[str, object]:
    agent = binding.host_agent
    record = plugin._record()
    if not idle_tavern(plugin._runtime_active, binding) or agent is None or record is None:
        raise OwnerArgumentError('Continue or swipe requires a live, idle tavern')
    request = TavernSwipe.model_validate(args) if action == 'swipe_tavern' else TavernContinuation.model_validate(args)
    view = normalize_branch_view(request.branchView)
    if view is None:
        view = selected_branch_view(agent)
    can_continue, turns, _ = tavern_actions(binding, view, None)
    if isinstance(request, TavernSwipe):
        if not turns:
            raise OwnerArgumentError('Swipe needs a completed player turn; the opening greeting alone cannot be swiped')
        turn = request.turnIndex if request.turnIndex is not None else turns[-1]
        if turn not in turns:
            raise OwnerArgumentError('The selected turn has no completed player reply on this branch')
        await agent.regenerate_last_response(turn_index=turn, branch_view=view)
        started = True
    else:
        if not can_continue:
            raise OwnerArgumentError('Continue needs a completed assistant reply on this branch')
        started = bool(await agent.inject_input(CONTINUE_INPUT, source='web', branch_view=view))
    state = plugin.ui_state()
    plugin.ui_emit('state', state)
    return {**state, 'started': started}


def change_preset(plugin: RoleplayPlugin, action: str, args: dict[str, object]) -> None:
    if not plugin.binding or plugin.binding.session_store is None or (record := plugin._record()) is None:
        raise OwnerArgumentError('Start a persistent session before changing presets')
    if plugin.novel:
        current, revision = plugin.novel.preset_state(plugin.binding)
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
        if request.keepSelections:
            if current is None or updated is None:
                raise OwnerArgumentError('Select the currently bound built-in preset to update it')
            updated = upgrade_builtin(current, updated)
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
    if plugin.novel:
        plugin.novel.save_preset(plugin.binding, updated, next_revision)
    else:
        plugin._save({**record, 'preset': updated.model_dump() if updated else None, 'preset_revision': next_revision})


async def choose_panel_option(plugin: RoleplayPlugin, record, args):
    plugin.require_runtime()
    choice = PanelSelection.model_validate(args)
    play = TavernSession.model_validate(record)
    panel = next((p for p in play.native_panels if isinstance(p, ChoicePanel) and p.id == choice.panelId), None)
    if panel is None or choice.index >= len(panel.options):
        raise OwnerArgumentError('This action is not available for the current card')
    agent = plugin.binding.host_agent if plugin.binding else None
    if agent is None or not agent.is_running or agent.paused or agent.is_processing:
        raise OwnerArgumentError('Start or unpause the tavern and wait for it to become idle before sending an action')
    await agent.inject_input([{'type': 'text', 'text': panel.options[choice.index].text}], source='web')
    return plugin.ui_state()


async def set_player_persona(plugin: RoleplayPlugin, binding: PluginContext, selection: PlayerPersonaSelection) -> None:
    player = None
    if selection.personaId is not None:
        persona = await to_thread(get_persona, library_dir(), selection.personaId)
        player = Player(name=persona.name, description=persona.description)
    elif selection.name is not None and selection.description is not None:
        player = Player(name=selection.name, description=selection.description)
    if plugin.binding is not binding:
        raise OwnerArgumentError('The session changed before its player persona could be saved')
    if plugin.novel:
        settings = plugin.novel.settings(binding)
        update: dict[str, object] = {'personaId': selection.personaId}
        if player is not None:
            update.update(playerName=player.name, playerPersona=player.description)
        binding.set_state('novelSettings', settings.model_copy(update=update).model_dump())
    else:
        record = plugin._record()
        if record is None:
            raise OwnerArgumentError('Start a tavern before changing the player persona')
        plugin._save({**record, 'personaId': selection.personaId,
                    'player': player.model_dump() if player is not None else record['player']})


def update_room(plugin: RoleplayPlugin, play: TavernSession, action: str, args: dict[str, object]) -> dict[str, object]:
    entry = GuestEntry.model_validate(args) if action == 'add_tavern_guest' else None
    key = entry.cardId if entry else GuestId.model_validate(args).cardId
    guests = [g for g in play.guests if g.cardId != key]
    if entry:
        if key == play.cardId or len(guests) != len(play.guests) or len(guests) >= 6:
            raise OwnerArgumentError('Choose a different card; a room can hold at most six guests')
        card = get_card(library_dir(), key)
        guests.append(TavernGuest(cardId=key, hasPortrait=card.portrait is not None, entryContext=entry.context.strip(),
                      **card.fields.model_dump(include={'name', 'description', 'personality', 'scenario', 'mes_example'})))
    elif len(guests) == len(play.guests):
        raise OwnerArgumentError('The selected card is not a guest in this room')
    plugin._save(play.model_copy(update={'guests': guests}).model_dump())
    return emit_state(plugin)


async def chat_action(plugin: RoleplayPlugin, action: str, args: dict[str, object]) -> dict[str, object]:
    binding = plugin.binding
    if binding is None or binding.session_store is None or (record := plugin._record()) is None:
        raise OwnerArgumentError('Start a persistent tavern session before using this action')
    play = TavernSession.model_validate(record)
    if action == 'export_tavern_jsonl':
        Arguments.model_validate(args)
        return export_file(binding, play)
    if action in ('add_tavern_guest', 'remove_tavern_guest'):
        return update_room(plugin, play, action, args)
    if not idle_tavern(plugin._runtime_active, binding) or binding.host_agent is None or plugin._opening_id:
        raise OwnerArgumentError('This action requires an idle, running tavern')
    if action == 'import_tavern_jsonl':
        messages = parse_chat_rows(ChatImport.model_validate(args).content)
        await import_messages(plugin, binding, messages)
        return {'importedCount': len(messages), **emit_state(plugin)}
    source = 'web'
    if action == 'send_quick_reply':
        text = PlayerText.model_validate(args).text
        if not text.strip():
            raise OwnerArgumentError('The quick reply cannot be empty')
    else:
        selection = Speaker.model_validate(args)
        guest = next((g for g in play.guests if g.cardId == selection.cardId), None)
        if selection.cardId is not None and guest is None:
            raise OwnerArgumentError('The selected speaker is not in this room')
        name = guest.name if guest else play.card.name
        others = ([play.card.name] if guest else []) + [g.name for g in play.guests if g.cardId != selection.cardId]
        text = speaker_input(name, others, play.player.name, guest.entryContext if guest else '',
                             guest is not None and not guest.introduced, selection.note.strip())
        source = SPEAKER_SOURCE + name
    accepted = await binding.host_agent.inject_input(text, source=source, branch_view=selected_branch_view(binding.host_agent))
    return {'started': bool(accepted), **emit_state(plugin)}


async def ui_call(plugin: RoleplayPlugin, action: str, args: dict[str, object], context, *,
                  prepared_worldbook: WorldbookSnapshot | None, prepared_preset: SessionPreset | None,
                  prepared_player: tuple[Player, str | None] | None) -> dict[str, object] | None:
    if context is not None and context.multi_user:
        raise OwnerForbiddenError("Roleplay currently supports single-user KT hosts only")
    binding = plugin.binding
    # A stopped graph may expose saved state, not a model turn, script, or external panel action.
    if not plugin._runtime_active and action not in {
        'start_tavern', 'resume_scene', 'cards', 'detail', 'portrait', 'media', 'novel_worldbook_detail',
        'bind_novel_worldbook', 'unbind_novel_worldbook', 'export_tavern_jsonl', 'open_card_web_app',
        'save_quick_reply', 'delete_quick_reply', 'add_tavern_guest', 'remove_tavern_guest',
        'worldbook_slot_detail', 'set_worldbook', 'bind_library_worldbook', 'set_notes', 'set_story_choices', 'set_display_regex',
        'list_personas', 'set_player_persona', 'set_presentation_style', 'set_chat_status_widget', 'set_default_status_fields',
        'list_library_presets', 'bind_session_preset', 'toggle_preset_block', 'reset_preset_blocks', 'update_preset_options',
        'get_memory_tables', 'get_mvu_tree', 'get_prompt_telemetry',
        'get_dice_receipt', 'roll_dice', 'set_author_note', 'upsert_objective', 'delete_objective',
        'set_header_pins', 'set_mvu_public', 'apply_persona', 'remove_persona',
        'list_settlement_models', 'set_settlement_model', 'set_anti_repetition',
    }:
        raise OwnerArgumentError('Start this creature in KT before using this action')
    try:
        if action == 'list_settlement_models':
            Arguments.model_validate(args)
            return {'models': await to_thread(list_settlement_models), 'current': settlement_model(plugin)}
        if action in ('set_settlement_model', 'set_anti_repetition'):
            if plugin.mode not in ('tavern', 'novel') or not binding or binding.session_store is None:
                raise OwnerArgumentError('Start a persistent tavern or novel before changing settings')
            if action == 'set_settlement_model':
                model = SettlementSelection.model_validate(args).model
                update = {'settlementModel': await to_thread(validate_settlement_model, model)}
            else:
                update = {'antiRepetition': StoryChoicesToggle.model_validate(args).enabled}
            if plugin.binding is not binding or (saved := plugin._record()) is None:
                raise OwnerArgumentError('Session changed or has not started; reload and retry')
            if plugin.mode == 'novel' and plugin.novel:
                settings = plugin.novel.settings(binding).model_copy(update=update)
                binding.set_state('novelSettings', settings.model_dump())
            else:
                plugin._save({**saved, **update})
            return emit_state(plugin)
        if action in ('set_director_slip', 'clear_director_slip'):
            if plugin.mode not in ('tavern', 'novel') or binding is None or binding.host_agent is None:
                raise OwnerArgumentError('Director slips require a live tavern or novel director')
            if action == 'clear_director_slip' and args:
                raise OwnerArgumentError('Clearing a director slip takes no arguments')
            text = PlayerText.model_validate(args).text.strip() if action == 'set_director_slip' else ''
            plugin.set_director_slip(text)
            return emit_state(plugin)
        if plugin.mode == 'tavern' and action in ('save_quick_reply', 'delete_quick_reply'):
            if action == 'save_quick_reply':
                reply = QuickReply.model_validate(args)
                save_quick_reply(library_dir(), reply.id, reply.label, reply.text)
            else:
                delete_quick_reply(library_dir(), ReplyId.model_validate(args).id)
            return emit_state(plugin)
        if plugin.mode == 'tavern' and action in ('export_tavern_jsonl', 'import_tavern_jsonl', 'send_quick_reply',
                                                 'add_tavern_guest', 'remove_tavern_guest', 'trigger_tavern_speaker'):
            return await chat_action(plugin, action, args)
        if plugin.mode == 'tavern' and action in ('continue_tavern', 'swipe_tavern'):
            if binding is None:
                raise OwnerArgumentError('Start a tavern before continuing or swiping')
            try:
                return await tavern_continue_or_swipe(plugin, binding, action, args)
            except (ValueError, ConflictError, AgentNotRunningError) as exc:
                raise OwnerArgumentError(str(exc)) from exc
        if plugin.mode in ('tavern', 'novel') and action == 'list_personas':
            if args:
                raise OwnerArgumentError('Listing personas takes no arguments')
            return await to_thread(persona_state, library_dir())
        if plugin.mode in ('tavern', 'novel') and action == 'set_player_persona':
            if binding is None or binding.session_store is None:
                raise OwnerArgumentError('Start a persistent roleplay session before changing the player persona')
            await set_player_persona(plugin, binding, PlayerPersonaSelection.model_validate(args))
            return emit_state(plugin)
        plugin._reconcile_rewrite()
        if plugin.mode in ('tavern', 'novel') and action == 'list_library_presets':
            if args:
                raise OwnerArgumentError('Listing presets takes no arguments')
            presets, _ = await to_thread(list_presets, library_dir())
            return {'presets': presets}
        if plugin.mode in ('tavern', 'novel') and action in ('bind_session_preset', 'toggle_preset_block', 'reset_preset_blocks', 'update_preset_options'):
            change_preset(plugin, action, args)
            return emit_state(plugin)
        if action == 'set_display_regex' and plugin.mode in ('tavern', 'novel'):
            set_display_regex(plugin, binding, args)
            return emit_state(plugin)
        if action in MEMORY_ACTIONS:
            try:
                return await call_memory(plugin, action, args)
            except ValueError as exc:
                raise OwnerArgumentError(str(exc)) from exc
        if action in CONTROL_ACTIONS:
            try:
                return await call_control(plugin,action,args)
            except ValueError as exc:
                raise OwnerArgumentError(str(exc)) from exc
        if action in MVU_ACTIONS and plugin.mode == "tavern":
            return await call_mvu(plugin, action, args)
        if plugin.mode == "novel" and action in READER_ACTIONS:
            return await call_reader(plugin, action, args)
        if action in ('set_story_choices', 'set_presentation_style', 'set_chat_status_widget', 'set_default_status_fields') and plugin.mode == 'tavern':
            set_tavern_presentation(plugin, action, args)
            return emit_state(plugin)
        if action == "resume_scene" and plugin.mode == "novel":
            number = args.get("scene")
            if type(number) is not int or set(args) != {"scene"}:
                raise OwnerArgumentError("Expected the current numeric scene identifier")
            await resume_scene(plugin, number)
            return plugin.ui_state()
        if action == "cards" and plugin.mode in ("persona", "tavern"):
            return cards_view(library_dir())
        if action == 'open_card_web_app' and plugin.mode == 'tavern':
            return await open_card_web_app(plugin, args)
        if action == "worldbook_slot_detail" and plugin.mode == "tavern" and (record := plugin._record()) is not None:
            slot = args.get("slot")
            if set(args) != {"slot"} or slot not in ("embedded", "attached"):
                raise OwnerArgumentError("Choose the embedded or attached worldbook")
            play = TavernSession.model_validate(record)
            if slot == "embedded":
                return snapshot_detail(play.card.name, play.lore) if play.lore is not None else None
            name = play.worldbookRef["name"] if play.worldbookRef else ""
            return snapshot_detail(name, play.worldbook) if play.worldbook is not None else None
        if action == "set_card_scripts" and plugin.mode == "tavern" and (record := plugin._record()) is not None:
            if set(args) != {"enabled"} or type(args["enabled"]) is not bool:
                raise OwnerArgumentError("Expected an explicit script enable or disable choice")
            play = TavernSession.model_validate(record)
            if args["enabled"] and plugin._script_turn_index() is None:
                raise OwnerArgumentError(SCRIPT_CLOCK_UNAVAILABLE)
            if args["enabled"]:
                if play.mvu is None:
                    raise card_scripts_unavailable(play.scripts, play.mvu)
                if not any(s.enabled and not s.issue for s in play.scripts):
                    plugin._save(play.model_dump())
                    plugin.ui_emit("state", plugin.ui_state())
                    raise card_scripts_unavailable(play.scripts, play.mvu)
            consent = args['enabled']
            permission = play.script_state.model_copy(update={'approved': consent})
            if consent != play.script_state.approved:
                permission = permission.model_copy(update={'mvu_listeners': {}, 'issues': {}, 'inactive_events': {}})
            plugin._save(play.model_copy(update={'script_state': permission}).model_dump())
            view = plugin.ui_state()
            plugin.ui_emit("state", view)
            return view
        if action == "invoke_script_button" and plugin.mode == "tavern" and plugin._record() is not None:
            script_id, button = args.get("scriptId"), args.get("button")
            if set(args) != {"scriptId", "button"} or not isinstance(script_id, str) or not isinstance(button, str):
                raise OwnerArgumentError("Expected a script id and a published button")
            agent = plugin.binding.host_agent if plugin.binding else None
            if agent and agent.is_processing:
                raise OwnerArgumentError("Wait for the tavern to finish responding before using a script button")
            await plugin._scripts.fire("button:" + button, script_id=script_id)
            return plugin.ui_state()
        if action == "set_header_pins" and plugin.mode == "tavern" and (record := plugin._record()) is not None:
            pins = args.get("ids")
            if (set(args) != {"ids"} or not isinstance(pins, list)
                    or any(not isinstance(key, str) for key in pins) or len(set(pins)) != len(pins)):
                raise OwnerArgumentError("Choose distinct public summary items")
            view = plugin.ui_state()
            summary = view["headerSummary"]
            if not isinstance(summary, dict) or not set(pins).issubset(item["id"] for item in summary["options"]):
                raise OwnerArgumentError("Only current public summary items can be pinned")
            play = TavernSession.model_validate(record)
            plugin._save(play.model_copy(update={"header_pins": pins}).model_dump())
            view = plugin.ui_state()
            plugin.ui_emit("state", view)
            return view
        if action == "set_mvu_public" and plugin.mode == "tavern" and (record := plugin._record()) is not None:
            selection = MvuSelection.model_validate(args).ids
            play = TavernSession.model_validate(record)
            if play.mvu is None or len(selection) != len(set(selection)) or not set(selection).issubset(
                item["id"] for item in public_options(play.mvu.values)
            ):
                raise OwnerArgumentError("Choose existing variable paths only")
            pins = [key for key in play.header_pins if not key.startswith("mvu:") or key[4:] in selection]
            plugin._save(play.model_copy(update={'mvu_public': selection, 'header_pins': pins}).model_dump())
            view = plugin.ui_state()
            plugin.ui_emit("state", view)
            return view
        if action == "choose_panel_option" and plugin.mode == "tavern" and (record := plugin._record()) is not None:
            return await choose_panel_option(plugin, record, args)
        if action == "media" and plugin.mode == "tavern" and plugin._record() is not None:
            play = TavernSession.model_validate(plugin._record())
            key = args.get("key")
            if args.get("id") != play.cardId or not isinstance(key, str) or not any(item.key == key for item in play.media):
                raise OwnerArgumentError("Only media from the selected tavern card can be viewed here")
            return {**await to_thread(media_view, library_dir(), play.cardId, key)}
        if action in ("detail", "portrait") and (plugin.mode != "npc" or action == "portrait"):
            key = args.get("id")
            if not isinstance(key, str) or not key:
                raise OwnerArgumentError("A card id is required")
            if plugin.mode == "novel" and (plugin.novel is None or action != "portrait" or key not in {m.cardId for m in plugin.novel.members(plugin.binding)}):
                raise OwnerArgumentError("The reader can only request portraits from this cast")
            if plugin.mode == "npc" and key != plugin.ui_state().get("cardId"):
                raise OwnerArgumentError("Only this NPC's portrait can be requested")
            if action == "detail":
                return card_detail(library_dir(), key)
            selected = args.get("variant")
            if selected is not None:
                view = plugin.ui_state()
                entries = view["cast"] if plugin.mode == "novel" else [view]
                if not isinstance(selected, str) or not isinstance(entries,list) or not any(isinstance(e,dict) and e.get("cardId") == key and e.get("portraitKey") == selected for e in entries):
                    raise OwnerArgumentError("Portrait is not selected in this session")
            return portrait_view(library_dir(), key, selected)
        if action == "apply_persona" and plugin.mode == "persona":
            request = Attach.model_validate(args)
            get_card(library_dir(), request.cardId)
            plugin._save(request.model_dump())
        elif action == "remove_persona" and plugin.mode == "persona":
            plugin._save(None)
        elif action == "start_tavern" and plugin.mode == "tavern":
            if plugin._record() is not None:
                raise OwnerArgumentError("This session already has an opening; start a new session for another game")
            if binding is None or binding.session_store is None:
                raise OwnerArgumentError("Start a persistent session before setting an opening")
            agent = binding.host_agent
            if not plugin._runtime_active or agent is None or not agent.is_running or agent.paused:
                raise OwnerArgumentError('Start this creature in KT before setting its opening, or unpause it if paused')
            if agent.is_processing:
                raise OwnerArgumentError("Wait for the session to become idle before setting its opening")
            choice = Play.model_validate(args)
            ticket = plugin.require_runtime()

            def check_opening_target() -> None:
                plugin.require_runtime(ticket)
                if (plugin._opening_id is not None or plugin._record() is not None
                        or not agent.is_running or agent.paused or agent.is_processing):
                    raise OwnerArgumentError('The session changed before its opening could be set')

            player = prepared_player if prepared_player is not None else await to_thread(resolve_tavern_player, library_dir(), choice)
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
                library_dir(), choice, card, prepared_worldbook=prepared_worldbook, player_snapshot=player,
                has_script_clock=lambda: plugin._script_turn_index() is not None, ensure_current=check_opening_target,
            )
            if prepared_preset is None:
                key = choice.presetId if 'presetId' in choice.model_fields_set else await to_thread(default_preset_for_card, library_dir(), choice.cardId)
                if key:
                    prepared_preset = await to_thread(preset_for_session, library_dir(), key)
            check_opening_target()
            play = play.model_copy(update={'preset': prepared_preset, 'preset_revision': prepared_preset.revision if prepared_preset else 0})
            await complete_opening(plugin, play, enable_scripts, ticket, None)
        elif action == 'swipe_greeting' and plugin.mode == 'tavern':
            await swipe_greeting(plugin, args)
        elif action in ("set_worldbook", "bind_library_worldbook") and plugin.mode == "tavern" and (record := plugin._record()) is not None:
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
            plugin._save(existing.model_copy(update={"worldbook": book, "worldbookRef": book_ref,
                        "worldbookBinding": existing.worldbookBinding + 1, "lore_activation": timers}).model_dump())
            assert plugin.binding is not None
            plugin._prompt_telemetry = None
        elif action == "set_notes" and plugin.mode == "tavern" and plugin._record() is not None:
            existing = TavernSession.model_validate(plugin._record())
            plugin._save(existing.model_copy(update=Notes.model_validate(args).model_dump()).model_dump())
        else:
            raise OwnerArgumentError(f"Action {action!r} is not available in the current {plugin.mode} session")
    except (ValidationError, CardError, CardNotFound, PersonaNotFound, PresetNotFound, WorldbookNotFound, CardScriptError, SceneError, GameplayPackUnavailable, SettlementRejected, PluginBlockError) as exc:
        raise OwnerArgumentError(f"Invalid roleplay request: {exc}") from exc
    return emit_state(plugin)


def emit_state(plugin: RoleplayPlugin) -> dict[str, object]:
    view = plugin.ui_state()
    plugin.ui_emit('state', view)
    return view


def set_display_regex(plugin: RoleplayPlugin, binding: PluginContext | None, args: dict[str, object]) -> None:
    if binding is None or binding.session_store is None:
        raise OwnerArgumentError('Start a persistent roleplay session first')
    toggle = DisplayRegexToggle.model_validate(args)
    if plugin.novel:
        settings = plugin.novel.settings(binding)
        binding.set_state('novelSettings', settings.model_copy(update={'apply_display_regex': toggle.enabled}).model_dump())
    elif (record := plugin._record()) is not None:
        plugin._save({**record, 'apply_display_regex': toggle.enabled})
    else:
        raise OwnerArgumentError('Start a tavern before changing display regex')


def set_tavern_presentation(plugin: RoleplayPlugin, action: str, args: dict[str, object]) -> None:
    record = plugin._record()
    if record is None:
        raise OwnerArgumentError('Start a tavern before changing its presentation')
    if action == 'set_presentation_style':
        update = {'presentationStyle': PresentationSelection.model_validate(args).style}
    else:
        key = {'set_chat_status_widget': 'enableChatStatusWidget', 'set_story_choices': 'enableStoryChoices',
               'set_default_status_fields': 'useDefaultStatusFields'}[action]
        update = {key: StoryChoicesToggle.model_validate(args).enabled}
    plugin._save({**record, **update})
    if update.get('enableChatStatusWidget') is False or update.get('presentationStyle') == 'prose':
        plugin.stop_status_listener()


async def swipe_greeting(plugin: RoleplayPlugin, args: dict[str, object]) -> None:
    binding = plugin.binding
    previous = plugin._record()
    if not binding or not idle_tavern(plugin._runtime_active, binding) or not previous or plugin._opening_id:
        raise OwnerArgumentError('Greeting swipe requires a live idle tavern')
    play = TavernSession.model_validate(previous)
    count = len(play.card.alternate_greetings) + 1
    agent, store = binding.host_agent, binding.session_store
    ticket = plugin.require_runtime()

    def check_target() -> None:
        plugin.require_runtime(ticket)
        if (agent is None or store is None or count < 2 or agent.is_processing or agent.paused
                or not agent.is_running or not same_opening(plugin._record(), previous) or plugin._opening_id
                or greeting_turn(store.get_events(agent.config.name), selected_branch_view(agent), play.openingId) is None):
            raise OwnerArgumentError('Only a branched opening with alternate greetings and no player turns can be swiped')

    check_target()
    if set(args) == {'direction'} and args['direction'] in ('next', 'prev'):
        index = (play.greetingIndex + (1 if args['direction'] == 'next' else -1)) % count
    elif set(args) == {'index'} and type(args['index']) is int and 0 <= args['index'] < count:
        index = args['index']
    else:
        raise OwnerArgumentError('Choose next, prev, or a valid greeting index')
    if index == play.greetingIndex:
        return
    card = await to_thread(get_card, library_dir(), play.cardId, with_scripts=True)
    check_target()
    # Use the session's player, card text, permissions and worldbook, not current library defaults.
    choice = Play(cardId=play.cardId, greetingIndex=index, enableCardScripts=bool(approved(play.scripts, play.script_state)))
    fresh, scripts = await prepare_tavern_opening(
        library_dir(), choice, card.model_copy(update={'fields': play.card, 'scripts': play.scripts}),
        prepared_worldbook=(play.worldbookRef, play.worldbook), player_snapshot=(play.player, play.personaId),
        has_script_clock=lambda: plugin._script_turn_index() is not None, ensure_current=check_target)
    check_target()
    update = {key: getattr(fresh, key) for key in ('greeting', 'greetingIndex', 'mvu', 'mvu_legacy', 'script_state',
              'web_panel',)}
    update['lore_activation'] = {}
    await complete_opening(plugin, play.model_copy(update=update), scripts, ticket, previous)


async def complete_opening(plugin: RoleplayPlugin, play: TavernSession, enable_scripts: bool, ticket, previous: dict | None) -> None:
    # Stage locally: no saved card, script receipt, or panel is published before the opening commits.
    opening_id = plugin._opening_id = uuid4().hex
    try:
        if enable_scripts:
            staged = await plugin._scripts.fire('opening', sequence=0, opening=play)
            if not isinstance(staged, TavernSession):
                raise CardScriptError('The opening script did not finish preparing this tavern')
            play = staged
        plugin.require_runtime(ticket)
        changes = {'openingId': opening_id, 'openingSent': bool(play.greeting), 'web_panel_ready': True}
        play = play.model_copy(update=changes)
        check_unpublished_opening(plugin, play, ticket, previous)
        if play.greeting or play.card.alternate_greetings:
            await _publish_opening(plugin, play.greeting, play, previous)
        else:
            plugin._save(play.model_dump())
    finally:
        if plugin._opening_id == opening_id:
            plugin._opening_id = None


def same_opening(current: dict | None, previous: dict | None) -> bool:
    if current is None or previous is None:
        return current is previous
    return all(current.get(k) == previous.get(k) for k in ('cardId', 'openingId', 'openingTurn', 'greetingIndex'))


def check_unpublished_opening(plugin: RoleplayPlugin, play: TavernSession, ticket, previous: dict | None) -> None:
    binding, _, _ = plugin.require_runtime(ticket)
    agent = binding.host_agent
    if (agent is None or plugin._opening_id != play.openingId or not same_opening(plugin._record(), previous) or not agent.is_running
            or agent.paused or agent.is_processing):
        raise OwnerArgumentError('The session changed before its opening could be published')


async def tavern_scene_image(plugin: RoleplayPlugin, opening: TavernSession | None) -> ImagePart | None:
    binding = plugin.binding
    store = binding.session_store if binding is not None else None
    record = plugin._record() if plugin.mode == "tavern" and store is not None else None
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
    if plugin.binding is binding and binding.session_store is store and plugin._record() == record:
        return image
    return None


async def publish_opening(plugin: RoleplayPlugin, text: str, *, opening: TavernSession | None) -> None:
    await _publish_opening(plugin, text, opening, None)


async def _publish_opening(plugin: RoleplayPlugin, text: str, opening: TavernSession | None, previous: dict | None) -> None:
    binding = plugin.binding
    if not plugin._runtime_active or binding is None or binding.controller is None:
        raise OwnerArgumentError("Publishing requires a live controller")
    controller, agent, store = binding.controller, binding.host_agent, binding.session_store
    ticket = plugin.require_runtime()
    history = getattr(agent, "_session_output", None)
    image = await tavern_scene_image(plugin, opening)
    if not plugin._runtime_active or plugin.binding is not binding or binding.controller is not controller or binding.session_store is not store:
        raise OwnerArgumentError("The session changed before publishing its opening")

    if opening is not None and (agent is None or history is None or store is None):
        raise OwnerArgumentError('Publishing a tavern opening requires persistent history')
    prepared = opening.model_dump() if opening is not None else {}
    if opening is not None and agent is not None and store is not None:
        check_unpublished_opening(plugin, opening, ticket, previous)
        if previous is not None:
            turn = greeting_turn(store.get_events(agent.config.name), selected_branch_view(agent), previous['openingId'])
            if turn is None:
                raise OwnerArgumentError('The opening branch is no longer eligible for a swipe')
            branch = max(agent._branch_id, store.max_branch_id(agent.config.name, turn)) + 1
            await agent.rewind_to(0)
            check_unpublished_opening(plugin, opening, ticket, previous)
            agent._turn_index, agent._branch_id, agent._parent_branch_path = turn, branch, []
            plugin.stop_status_listener()
            plugin.stop_panel_listener()
            plugin._web_panel_scope = uuid4().hex
        elif agent._turn_index == 0 and agent._branch_id == 0:
            agent._turn_index, agent._branch_id, agent._parent_branch_path = 1, 1, []
        opening = opening.model_copy(update={'openingTurn': agent._turn_index})
        prepared['openingTurn'] = agent._turn_index
    await binding.emit(OutputEvent(type="assistant_round_start"))
    if not plugin._runtime_active or plugin.binding is not binding:
        raise OwnerArgumentError('The session changed before publishing its message')
    sink = history or binding
    content = make_multimodal_content(text, [image] if image else None)
    if opening is not None:
        check_unpublished_opening(plugin, opening, ticket, previous)
        if history is None or store is None:
            raise OwnerArgumentError('Publishing a tavern opening requires persistent history')
        plugin._publishing_opening = True
        try:
            await history.emit(OutputEvent(type='text', content=text))
            plugin.require_runtime(ticket)
            latest = plugin._record()
            if plugin._opening_id != opening.openingId or not same_opening(latest, previous):
                raise OwnerArgumentError('The opening was delivered but its original session is no longer available')
            if latest is not None:
                owned = ('greeting', 'greetingIndex', 'mvu', 'mvu_legacy', 'script_state', 'web_panel',
                         'lore_activation', 'openingId', 'openingTurn', 'openingSent', 'web_panel_ready')
                prepared = {**latest, **{key: prepared[key] for key in owned}}
            plugin._save(prepared)
            message = controller.conversation.append('assistant', content, metadata={'roleplayOpeningId': opening.openingId})
        finally:
            plugin._publishing_opening = False
    else:
        message = controller.conversation.append('assistant', content)
        await sink.emit(OutputEvent(type='text', content=text))
    plugin.require_runtime(ticket)
    if image is not None:
        # Like the opening text, persist it and let the idle refresh load
        # the whole row rather than synthesize a live model turn.
        await sink.emit(scene_image_event(image))
        plugin.require_runtime(ticket)
    wire = message.to_dict()
    if opening is not None:
        # KT's provider-oriented to_dict omits internal metadata. Keep the receipt in the journal only.
        wire['metadata'] = {'roleplayOpeningId': opening.openingId}
    await binding.emit(OutputEvent(type='assistant_message', payload={'message': wire}))
    plugin.require_runtime(ticket)
    if history is None:
        return
    await history.drain()
    plugin.require_runtime(ticket)
    if agent is not None and not agent.is_processing:
        if opening and opening.openingTurn and store is not None:
            persist_branch_view(store, agent.config.name, {opening.openingTurn: agent._branch_id})
        notify_idle(agent)


async def publish_assistant(plugin: RoleplayPlugin, controller, text: str, *, image: ImagePart | None) -> None:
    binding = plugin.binding
    if not plugin._runtime_active or binding is None:
        raise OwnerArgumentError("Publishing requires a live session")
    ticket = plugin.require_runtime()
    await binding.emit(OutputEvent(type="assistant_round_start"))
    if not plugin._runtime_active or plugin.binding is not binding:
        raise OwnerArgumentError('The session changed before publishing its message')
    content = make_multimodal_content(text, [image] if image else None)
    message = controller.conversation.append("assistant", content)
    await binding.emit(OutputEvent(type="text", content=text))
    plugin.require_runtime(ticket)
    if image is not None:
        await binding.emit(scene_image_event(image))
        plugin.require_runtime(ticket)
    await binding.emit(OutputEvent(type="assistant_message", payload={"message": message.to_dict()}))


async def settle_tavern_reply(plugin: RoleplayPlugin, response: str) -> str | None:
    if not plugin._runtime_active:
        return None
    binding = plugin._active_binding
    if plugin.mode != "tavern" or binding is None or binding.controller is None or not response.strip():
        return
    controller, agent = binding.controller, binding.host_agent
    if agent is None or agent.running_turn is None:
        return
    running, message = agent.running_turn, controller.answer
    if message is None or message.tool_calls or not current_answer(binding, controller, message, running):
        return

    def current() -> bool:
        return (plugin._runtime_active and plugin.binding is binding and binding.controller is controller
                and current_answer(binding, controller, message, running))

    # Native calls are present on the message; text-mode calls are encoded
    # in the prose. Neither an intermediate call nor an aborted reply gets CG.
    if not controller._is_native_mode and any(
        isinstance(event, (ToolCallEvent, SubAgentCallEvent, CommandEvent))
        for event in parse_full(message.get_text_content(), controller._parser_config)
    ):
        return
    # Persist the turn's display name outside provider messages (ST names may include spaces or Unicode).
    if (store := binding.session_store) is not None:
        for item in running.run:
            source = (item.event.context or {}).get('source', '')
            if item.event.type == 'user_input' and source.startswith(SPEAKER_SOURCE):
                store.append_event(binding.agent_name, 'roleplay_speaker', {'name': source[len(SPEAKER_SOURCE):]},
                                   turn_index=agent._turn_index, branch_id=agent._branch_id,
                                   parent_branch_path=agent._parent_branch_path)
                break
    if (active := plugin._script_turn()) is not None:
        await plugin._scripts.fire('assistant', sequence=active[1], args={'text':response})
    record = plugin._record()
    if not record or not current():
        return None
    rewritten = None
    if record.get('mvu') is not None or (record.get('memory_tables') or {}).get('auto_mode') == 'fork':
        await finish_tavern(plugin, controller, message, response)
        if not current():
            return None
        settled = ((plugin._record() or {}).get('mvu') or {}).get('settled_turn')
        if settled is not None and settled == plugin._script_turn_index():
            try:
                span = truncated_span(response) or response_span(response)
            except ValueError:
                span = None
            if span:
                rewritten = strip_ui_markers((response[:span[0]] + response[span[1]:]).rstrip())
    else:
        # MVU is dormant: cards that seed variables through an opening block instead of an
        # [initvar] entry still emit top-level UpdateVariable blocks. Keep the block and its
        # trailing UI marker out of the chat so the reply renders as prose.
        try:
            span = response_span(response)
        except ValueError:
            span = None
        if span:
            rewritten = strip_ui_markers((response[:span[0]] + response[span[1]:]).rstrip())
    if rewritten is None:
        cleaned = strip_ui_markers(response)
        if cleaned and cleaned != response:
            rewritten = cleaned
    visible = rewritten if rewritten and isinstance(message.content, str) else response
    if record.get('enableStoryChoices', True) and '```' in visible and isinstance(message.content, str):
        prose, choices = split_choices(visible)
        if choices is not None:
            canonical = '\n\n'.join(filter(None, (prose, format_choice_fence(choices))))
            if visible != canonical:
                visible = rewritten = canonical
    if record.get('scene_media_rules'):
        image = await tavern_scene_image(plugin, None)
        if image is not None and current() and controller.answer is not None:
            # A string return from this hook would replace all parts, including the image.
            answer = controller.answer
            parts = (make_multimodal_content(visible, [image]) if isinstance(answer.content, str)
                     else [*answer.content, image])
            controller.answer = changed(answer, content=parts)
            rewritten = None
            await binding.emit(scene_image_event(image))
    if plugin._note_ticket is not None and current():
        current_play = TavernSession.model_validate(plugin._record())
        if plugin._used_note(current_play.author_note):
            plugin._save(
                current_play.model_copy(
                    update={"author_note": AuthorNote(revision=current_play.author_note.revision + 1)}
                ).model_dump()
            )
            plugin._note_ticket = None
            plugin.ui_emit("state", plugin.ui_state())
    if current() and (latest := plugin._record()) is not None:
        play = TavernSession.model_validate(latest)
        arrivals = any(not guest.introduced for guest in play.guests)
        if arrivals:
            play = play.model_copy(update={'guests': [g.model_copy(update={'introduced': True}) for g in play.guests]})
            plugin._save(play.model_dump())
        if arrivals or play.display_regex_rules or (play.preset and play.preset.regexRules):
            plugin.ui_emit('state', plugin.ui_state())
        await emit_chat_status(plugin, binding, play, visible, plugin._script_turn_index())
    # KT replaces the entire canonical content on a rewrite. Never flatten its parts or erase a block-only reply.
    if rewritten and isinstance(message.content, str) and current():
        return rewritten
    return None
