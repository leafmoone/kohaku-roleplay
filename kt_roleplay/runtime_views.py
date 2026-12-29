"""Project roleplay state for the KT owner without editing saved state."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from typing import TYPE_CHECKING, TypeVar, cast

from kohakuterrarium.modules.plugin.base import PluginContext
from kohakuterrarium.session.conversation.continuation import selected_branch_view
from kohakuterrarium.session.history.replay import replay_conversation

from .card_scripts import visible_script_buttons
from .card_state import public_fields
from .header_summary import header_summary
from .isolation import PURE_MODES
from .library_view import media_summary
from .memory_tables_session import memory_view
from .mvu_session import mvu_view
from .novel_media import media_pool
from .novel_reader import can_continue_chapter
from .novel_revision import revision_view
from .panels import public_panels
from .paths import library_dir
from .play_controls import recent_dice
from .portraits import chosen_key
from .presets import preset_state
from .projections import Persona
from .quick_replies import list_quick_replies
from .rp_engine import (
    apply_display_regex,
    display_rules,
    effective_story_choices,
    project_display_chapters,
)
from .script_session import approved
from .tavern_media import scene_image
from .tavern_opening import SCRIPT_CLOCK_UNAVAILABLE
from .tavern_state import (
    Arguments,
    TavernSession,
    default_status_eligible,
    effective_tavern_state_fields,
)
from .tavern_turns import completed_turns, greeting_turn, has_completed_reply
from .telemetry import legacy_lore_view, summary

if TYPE_CHECKING:
    from .runtime import RoleplayPlugin


class Attach(Arguments):
    cardId: str
    persona: Persona


def ui_state(plugin: RoleplayPlugin) -> dict[str, object]:
    view = roleplay_view(plugin)
    if plugin.mode == 'tavern':
        view['quickReplies'] = list_quick_replies(library_dir())
    view['runtimeActive'] = plugin._runtime_active and plugin.binding is not None
    if plugin.mode in PURE_MODES:
        view.update(isolation=plugin._isolation, isolationDegradations=list(plugin._isolation_notes), providerCapabilities=plugin._capabilities().model_dump())
    return view


def idle_tavern(runtime_active: bool, binding: PluginContext | None) -> bool:
    agent = binding.host_agent if binding else None
    return bool(runtime_active and agent and agent.is_running and not agent.paused and not agent.is_processing)


def tavern_actions(binding: PluginContext, view: dict[int, int], opening_id: str | None) -> tuple[bool, list[int], int | None]:
    agent, controller, store = binding.host_agent, binding.controller, binding.session_store
    if agent is None or controller is None or store is None:
        return False, [], None
    events = store.get_events(agent.config.name)
    replay = replay_conversation(events, branch_view=view)
    last = replay[-1] if replay else {}
    turns = [turn.index for turn in completed_turns(events, view, None) if turn.is_player_turn]
    return has_completed_reply(last), turns, greeting_turn(events, view, opening_id) if not turns else None


T = TypeVar('T')


def cached_projection(plugin: RoleplayPlugin, name: str, key: tuple, build: Callable[[], T]) -> T:
    entry = plugin._ui_projections.get(name)
    if entry is None or entry[0] != key:
        entry = plugin._ui_projections[name] = (key, build())
    return entry[1]


def display_projection(plugin: RoleplayPlugin, name: str, key: tuple, build: Callable[[], T]) -> T | None:
    """Coalesce display work; only the host loop may read or publish session state."""
    entry = plugin._ui_projections.get(name)
    if entry is not None and entry[0] == key:
        return entry[1]
    if plugin._display_task is not None:
        return None
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        # Synchronous readers outside a KT event loop have no publisher to refresh them.
        return cached_projection(plugin, name, key, build)
    binding = plugin.binding
    if binding is None or not (plugin._runtime_active or binding is plugin._dormant_binding):
        return None
    epoch = plugin._prompt_epoch

    async def refresh() -> None:
        try:
            result = await asyncio.to_thread(build)
        finally:
            if plugin._display_task is asyncio.current_task():
                plugin._display_task = None
        if plugin._prompt_epoch is not epoch or plugin.binding is not binding:
            return
        plugin._ui_projections[name] = (key, result)
        # Rebuild from live inputs. A newer key starts one replacement instead of publishing stale text.
        state = plugin.ui_state()
        if plugin._display_task is None:
            plugin.ui_emit('state', state)

    def completed(task: asyncio.Task[None]) -> None:
        if not task.cancelled() and (error := task.exception()) is not None:
            logging.getLogger(__name__).error('Display projection failed', extra={'projection': name}, exc_info=error)

    plugin._display_task = loop.create_task(refresh())
    plugin._display_task.add_done_callback(completed)
    return None


def roleplay_view(plugin: RoleplayPlugin) -> dict[str, object]:
    if plugin.novel:
        view = plugin.novel.view(plugin.binding)
        if plugin.mode == "novel" and view["active"]:
            view["mediaPool"] = media_pool(plugin.binding, plugin.novel.members(plugin.binding))
            story = plugin.story()
            view.update(revision_view(plugin, story, bool(view['isProcessing'])))
            view['canContinueChapter'] = can_continue_chapter(plugin, story)
            view.update(controls_view(plugin, story))
            settings = plugin.novel.settings(plugin.binding)
            view.update(settlementModel=settings.settlementModel, antiRepetition=settings.antiRepetition)
            preset, _ = plugin.novel.preset_state(plugin.binding)
            rules = display_rules(settings.display_regex_rules, preset)
            view.update(applyDisplayRegex=settings.apply_display_regex, displayRegexCount=len(rules))
            if settings.apply_display_regex and rules:
                bindings = {'char': settings.narrator.name if settings.narrator else settings.title,
                            'user': settings.playerName}
                chapters = cast(list[dict[str, object]], view['chapters'])
                prose = [cast(str, chapter['prose']) for chapter in chapters]
                key = (plugin.binding, view.get('presetRevision'), rules, bindings, prose)
                projected = display_projection(plugin, 'chapters', key, lambda: project_display_chapters(prose, rules, bindings))
                if projected is not None:
                    for chapter, raw, display in zip(chapters, prose, projected, strict=True):
                        if display != raw:
                            chapter['displayProse'] = display
        elif plugin.mode == 'novel':
            view.update(canContinueChapter=False, branchOverview=[], preset=None, presetRevision=0, applyDisplayRegex=True, displayRegexCount=0,
                        presentationStyle='interactive', playerPersonaId=None, settlementModel=None, antiRepetition=False)
        return view
    record = plugin._record()
    if record is None:
        return {"mode": plugin.mode, "active": False, **({'preset': None, 'presetRevision': 0,
            'applyDisplayRegex': True, 'displayRegexCount': 0, 'displayPreview': None,
            'presentationStyle': 'interactive', 'playerPersonaId': None, 'settlementModel': None, 'antiRepetition': False,
            'useDefaultStatusFields': True, 'usingDefaultStatusFields': False, 'defaultStatusFieldsEligible': False,
            'canContinue': False, 'canSwipe': False, 'guests': [], 'greetingCount': 0, 'canSwipeGreeting': False, 'enableChatStatusWidget': True} if plugin.mode == 'tavern' else {})}
    if plugin.mode == "persona":
        return {"mode": plugin.mode, "active": True, **Attach.model_validate(record).model_dump()}
    play = TavernSession.model_validate(record)
    fields = effective_tavern_state_fields(play)
    view = {"mode": plugin.mode, "active": True, "cardId": play.cardId, "name": play.card.name,
            "player": play.player.model_dump(), "greeting": play.greeting, "greetingIndex": play.greetingIndex,
            'playerPersonaId': play.personaId, 'presentationStyle': play.presentationStyle,
            'enableChatStatusWidget': play.enableChatStatusWidget,
            'settlementModel': play.settlementModel, 'antiRepetition': play.antiRepetition,
            'useDefaultStatusFields': play.useDefaultStatusFields, 'usingDefaultStatusFields': bool(fields and not play.state_fields),
            'defaultStatusFieldsEligible': default_status_eligible(play),
            'guests': [guest.model_dump(include={'cardId', 'name', 'hasPortrait', 'entryContext', 'introduced'}) for guest in play.guests],
            'effectiveStoryChoices': effective_story_choices(play.enableStoryChoices, play.presentationStyle),
            "enableStoryChoices": play.enableStoryChoices, "openingSent": play.openingSent, "hasPortrait": play.hasPortrait, "notes": play.notes,
            "worldbookEntries": len(play.worldbook.entries) if play.worldbook else None,
            "worldbookRef": play.worldbookRef,
            "worldbookDiagnostics": play.worldbook.diagnostics() if play.worldbook else None,
            "cardLoreDiagnostics": play.lore.diagnostics() if play.lore else None,
            "lore": legacy_lore_view(plugin._prompt_telemetry),
            "media": media_summary(play.media), "mediaIssues": play.media_issues}
    binding = plugin.binding
    count = 1 + len(play.card.alternate_greetings)
    can_continue, swipe_turns, opening = False, [], None
    history = ()
    if binding and binding.host_agent and binding.session_store:
        branches = selected_branch_view(binding.host_agent)
        namespace = binding.host_agent.config.name
        history = (binding.session_store, namespace, binding.session_store.max_event_id(namespace), tuple(branches.items()), play.openingId)
        if idle_tavern(plugin._runtime_active, binding):
            can_continue, swipe_turns, opening = cached_projection(plugin, 'actions', (*history, count),
                lambda: tavern_actions(binding, branches, play.openingId if count > 1 else None))
    view.update(canContinue=can_continue, canSwipe=bool(swipe_turns), greetingCount=count,
                canSwipeGreeting=opening is not None and plugin._opening_id is None)
    if play.web_panel and play.web_panel_ready:
        view['webPanel'] = {'title': play.web_panel.title, 'readOnly': not plugin._runtime_active}
    if play.scripts:
        clock_available = plugin._script_turn_index() is not None
        host_ok = plugin._runtime_active and clock_available
        issues = play.script_state.issues if clock_available else {**play.script_state.issues, "$host": SCRIPT_CLOCK_UNAVAILABLE}
        runnable = {s.id for s in approved(play.scripts, play.script_state)} if host_ok else set()
        uses_mvu = play.mvu is not None or play.mvu_legacy
        views = [s.view(uses_mvu) if s.id not in runnable else {
            **s.view(uses_mvu), 'buttons': visible_script_buttons(s, play.script_state.appended_buttons.get(s.id, [])),
        } for s in play.scripts]
        view["cardScripts"] = {"entries": views,
                                "canEnable": host_ok and play.mvu is not None and any(
                                    s.enabled and s.issue is None for s in play.scripts),
                               "enabled": bool(runnable),
                               "issues": issues, 'inactiveEvents': play.script_state.inactive_events}
    selected = chosen_key(play.portrait_rules, play.state_fields, play.values)
    if selected is not None:
        view.update(hasPortrait=True, portraitKey=selected)
    if play.scene_media_rules:
        selected_scene = scene_image(play)
        view["sceneMediaKey"] = selected_scene.key if selected_scene else next(
            (asset.key for asset in play.media if asset.kind == "icon"), None)
    view['stateFields'] = public_fields(fields, play.values)
    if play.native_panels or play.invalid_native_panels:
        view["nativePanels"] = public_panels(play.native_panels, play.state_fields, play.values)
        view["invalidNativePanels"] = play.invalid_native_panels
    if play.mvu is not None:
        view["mvu"] = mvu_view(plugin, play, full=False)
    preset, _ = preset_state(play.preset, play.preset_revision)
    rules = display_rules(play.display_regex_rules, preset)
    view.update(applyDisplayRegex=play.apply_display_regex, displayRegexCount=len(rules), displayPreview=None)
    if play.apply_display_regex and rules:
        controller = plugin.binding.controller if plugin.binding else None
        reply = controller.conversation.get_last_assistant_message() if controller else None
        if controller and reply is not None and reply.tool_calls:
            conversation = controller.conversation
            reply = cached_projection(plugin, 'last_narrative', (*history, conversation, len(conversation), id(reply)),
                lambda: next((m for m in reversed(conversation.get_messages()) if m.role == 'assistant' and not m.tool_calls), None))
        if reply is not None and (raw := reply.get_text_content()):
            bindings = {'char': play.card.name, 'user': play.player.name}
            key = (play.preset_revision, rules, bindings, raw)
            preview = display_projection(plugin, 'preview', key, lambda: apply_display_regex(
                raw, rules, role='assistant', depth=0, bindings=bindings))
            if preview is not None:
                text, matches = preview
                view['displayPreview'] = {'text': text, 'changed': text != raw, 'matches': matches}
    view.update(controls_view(plugin, play))
    view["headerSummary"] = header_summary(view, play.header_pins)
    return view


def controls_view(plugin: RoleplayPlugin, state) -> dict:
    preset, revision = (plugin.novel.preset_state(plugin.binding) if plugin.novel else
                        preset_state(state.preset, state.preset_revision))
    return {
        'preset': preset.view() if preset else None,
        'presetRevision': revision,
        "objectives": [item.model_dump() for item in state.objectives],
        "authorNote": state.author_note.model_dump(),
        "recentDice": recent_dice(plugin),
        "telemetrySummary": summary(plugin._prompt_telemetry),
        'memoryTablesSummary': memory_view(plugin,state.memory_tables),
    }
