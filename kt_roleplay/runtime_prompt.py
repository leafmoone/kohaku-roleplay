"""Assemble disposable roleplay requests and their telemetry."""

from __future__ import annotations

import json
from asyncio import current_task, to_thread
from copy import deepcopy
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

from kohakuterrarium.builtins.plugins.ui_declarative.plugin import attached_renderers
from kohakuterrarium.core.conversation.elide import (
    TOOL_FEEDBACK_KIND,
    estimate_message_tokens,
)
from kohakuterrarium.llm.message import UserMessage
from kohakuterrarium.modules.plugin.base import PluginBlockError, PluginContext

from .card_scripts import MAX_MESSAGE_SNIPPET
from .card_state import model_fields
from .director_state import AuthorNote, director_tail
from .isolation import without_mcp_section
from .lore import BaseMatches, LoreBook, LoreContext, LoreEntry, active_entries
from .lore_regex import MatchBudget
from .lore_templates import render_templates
from .lore_timing import LoreTiming
from .memory_tables import memory_tables_tail
from .novel import CHOICE_SHAPE, split_choices, story_chapters
from .novel_lore import novel_lore
from .novel_media import media_pool
from .novel_revision import active_revision
from .panels import InventoryPanel, QuestPanel, public_panels
from .presets import active_counts, preset_state, regex_counts, same_tavern_inputs
from .projections import (
    insert_roleplay_context,
    insert_tail_context,
    render_tavern_text,
    tavern_head_ids,
    tavern_lore_context,
    tavern_outlets,
)
from .rp_engine import (
    compile_rp_messages,
    display_rules,
    effective_story_choices,
    expanded_stop_strings,
    render_presentation_guidance,
    render_prose_tavern_head,
    render_prose_tavern_tail,
    room_cast,
    sync_session_sampling,
    tavern_presentation_guidance,
)
from .script_session import approved
from .st_macros import (
    MacroContext,
    canonical_text,
    history_values,
    render_lore_variables,
)
from .tavern_media import without_scene_images
from .tavern_state import TavernSession, effective_tavern_state_fields
from .tavern_turns import generation_trigger
from .telemetry import LoreTrace, append_tool_usage, mvu_summary, snapshot, summary
from .worldbook import TEMPLATE_BOOK_BUDGET

if TYPE_CHECKING:
    from .runtime import RoleplayPlugin


def message_text(message: dict[str, object]) -> str:
    body = message.get("content")
    if isinstance(body, str):
        return body
    if isinstance(body, list):
        return "\n".join(p["text"] for p in body if isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str))
    return ""


def _cost(text: str) -> int:
    return estimate_message_tokens(UserMessage(text))


def history_macros(plugin: RoleplayPlugin) -> dict[str, str]:
    controller = plugin.binding.controller if plugin.binding else None
    if controller is None:
        return {}
    return history_values(
        (m.role, m.get_text_content()) for m in controller.conversation.get_messages()
        if m.role in ('user', 'assistant') and (m.metadata or {}).get('kind') != TOOL_FEEDBACK_KIND
    )


def lore_clock(plugin: RoleplayPlugin) -> int | None:
    controller = plugin.binding.controller if plugin.binding else None
    if controller is None:
        return None
    return sum(
        m.role in ("user", "assistant") and bool(m.content) and (m.metadata or {}).get("kind") != TOOL_FEEDBACK_KIND
        for m in controller.conversation.get_messages()
    )


def tavern_choices_guidance(play: TavernSession, context: PluginContext) -> str:
    if (not effective_story_choices(play.enableStoryChoices, play.presentationStyle)
            or 'kt_roleplay.choices' not in attached_renderers(context.host_agent)):
        return 'Do not emit a kt_roleplay.choices fence.'
    return ("At the end of each completed narrative reply where the player can act next (not during tool-only steps), "
            f"append one closed ```kt_roleplay.choices JSON fence in the scene's language: {CHOICE_SHAPE}. "
            "Offer 6 genuinely distinct directions with a short tag, concise label and one-line summary: "
            "4 story-driven choices, 1 bold/daring choice, and 1 sensual/erotic adult choice (consenting adults only). "
            "In text, use a concrete action or speech from {{user}}'s perspective, never a slash command. "
            "Do not choose or act for {{user}} in the prose. Free text remains available. Do not repeat these choices in widgets.")


@dataclass(frozen=True)
class TurnPrompt:
    anchor: tuple
    raw: list[dict]
    prefix: list[dict]
    options: dict


def _tool_continuation(rows: list[dict], binding: PluginContext) -> bool:
    if not rows or rows[0].get('role') != 'assistant':
        return False
    # KT's text-mode feedback is a user row on the wire. Only trust its canonical metadata.
    canonical = binding.controller.conversation.get_messages() if binding.controller else []
    for offset, row in enumerate(rows, -len(rows)):
        role = row.get('role')
        if role in ('tool', 'function'):
            continue
        if role == 'assistant' and (row.get('tool_calls') or row.get('function_call')):
            continue
        if role not in ('assistant', 'user') or -offset > len(canonical):
            return False
        if role == 'assistant':
            if offset == -1 or rows[offset + 1].get('role') != 'user':
                return False
        elif (canonical[offset].metadata or {}).get('kind') != TOOL_FEEDBACK_KIND:
            return False
    return rows[-1].get('role') in ('tool', 'function', 'user')


async def story_request(plugin: RoleplayPlugin, messages: list[dict]) -> list[dict] | None:
    ticket = plugin.require_runtime()
    plugin._install_request_guard(ticket[0])
    if plugin.mode == 'novel':
        plugin._reconcile_rewrite()
        if plugin._check_restored_rewrite and active_revision(ticket[0]):
            raise PluginBlockError('Wait for the restored cast before continuing the interrupted rewrite')
        plugin._watch_queued_rewrite()
    epoch = plugin._prompt_epoch
    llm = getattr(plugin.binding.host_agent, 'llm', None) if plugin.binding else None
    if not plugin.binding or not plugin.binding.host_agent:
        return None
    messages, outbound_mcp = without_mcp_section(messages)
    plugin.check_isolation(plugin.binding.host_agent, outbound_mcp=outbound_mcp)
    plugin._request_options.set(None)
    caps = plugin._capabilities()
    anchor = None
    if plugin.mode == 'tavern':
        messages = without_scene_images(messages)
        turn = plugin._script_turn_index()
        completion = getattr(plugin.binding.host_agent, '_turn_completion', None)
        cached, plugin._turn_prompt = plugin._turn_prompt, None
        if turn is not None and completion is not None and not completion.done():
            anchor = (epoch, id(ticket[0]), id(ticket[1]), id(plugin.binding.controller), id(llm), turn,
                      completion, caps, plugin._mcp_prompt_dirty, plugin._isolation)
        if cached and cached.anchor == anchor and messages[:len(cached.raw)] == cached.raw:
            extra = messages[len(cached.raw):]
            if _tool_continuation(extra, ticket[0]):
                if cached.options and plugin._guarded_chat is not None:
                    plugin._request_options.set((ticket, llm, current_task(), cached.options))
                appended = deepcopy(extra)
                plugin._turn_prompt = TurnPrompt(cached.anchor, cached.raw + appended, cached.prefix + appended, cached.options)
                if plugin._prompt_telemetry is not None:
                    plugin._prompt_telemetry = append_tool_usage(plugin._prompt_telemetry, extra, message_text)
                    plugin.ui_emit('state', plugin.ui_state())
                return [*deepcopy(cached.prefix), *extra]
    macro_history = history_macros(plugin) if plugin.binding.controller is not None else history_values(
        (row.get('role', ''), canonical_text(row.get('content'))) for row in messages
    )
    world_depth = []
    trace = LoreTrace()
    record = plugin._record()
    play = TavernSession.model_validate(record) if plugin.mode == 'tavern' and record is not None else None
    preset = None
    if play:
        preset, _ = preset_state(play.preset, play.preset_revision)
    elif plugin.mode == 'novel' and plugin.novel and plugin.binding:
        preset, _ = plugin.novel.preset_state(plugin.binding)
    char_name = player_name = presentation = ''
    macro_fields = {}
    card_display_rules = []
    display_enabled = True
    note = AuthorNote()
    segments = {"dynamicLore": "", "stateAndMvu": "", "objectivesAndDirector": "", "chaptersOrOther": "", "memoryTables": ""}
    if (active := plugin._script_turn()) is not None:
        controller, turn = active
        history = controller.conversation.get_messages()
        if history:
            message = history[-1]
            if message.role == "user" and (message.metadata or {}).get("kind") != TOOL_FEEDBACK_KIND:
                await plugin._scripts.fire("user", sequence=turn, args={"text": message.get_text_content()[:MAX_MESSAGE_SNIPPET]})
                plugin.require_runtime(ticket)
                record = plugin._record()
                play = TavernSession.model_validate(record) if record is not None else None
    fields = effective_tavern_state_fields(play) if play else []
    if plugin.novel:
        head = plugin.novel.prompt_head(plugin.binding)
        tail = plugin.novel.prompt_tail(plugin.binding)
        if plugin.mode == "npc":
            return insert_roleplay_context(insert_tail_context(messages, tail), head)
        if plugin.mode == "novel":
            story = plugin.story()
            segments["stateAndMvu"] = tail
            recent = story_chapters(story)[-3:]
            chapters = ('\n\n## Committed Chapters\n' + '\n\n'.join(
                f'{c.number}. {c.title}\n{split_choices(c.prose)[0][-1800:]}' for c in recent)
                + '\nThese chapters supersede earlier drafts.' if recent else '')
            segments["chaptersOrOther"] = chapters
            tail += chapters
            messages = without_scene_images(messages)
            settings = plugin.novel.settings(plugin.binding)
            char_name = settings.narrator.name if settings.narrator else settings.title
            player_name = settings.playerName
            presentation = render_presentation_guidance(settings.presentationStyle) + '\n' + plugin.novel.choices_guidance(settings)
            macro_fields = {'persona': settings.playerPersona, 'scenario': settings.premise,
                            'description': settings.narrator.description if settings.narrator else '',
                            'personality': settings.narrator.personality if settings.narrator else ''}
            card_display_rules = settings.display_regex_rules
            display_enabled = settings.apply_display_regex
            shelves = plugin.novel.worldbooks(plugin.binding)
            timed = [
                row.id for row in shelves if any(e.sticky_messages or e.cooldown_messages for e in row.book.entries)
            ]
            count = lore_clock(plugin) if timed else None
            clocks = (
                {key: LoreTiming(count, story.lore_activation.get(key, {})) for key in timed}
                if count is not None
                else {}
            )
            lore = await novel_lore(messages, shelves, settings, message_text, _cost, trace=trace, timing_by_book=clocks, depth_entries=world_depth)
            if plugin._prompt_epoch is not epoch or (shelves and plugin.story() != story):
                raise PluginBlockError("Director session changed during prompt assembly; retry this request")
            if clocks:
                timers_next = {key: clock.next for key, clock in clocks.items() if clock.next}
                if timers_next != story.lore_activation:
                    plugin._save(story.model_copy(update={"lore_activation": timers_next}).model_dump())
            if lore:
                segments["dynamicLore"] = "\n\n## World Context\n" + '\n\n'.join(lore)
                tail += segments["dynamicLore"]
            media = media_pool(plugin.binding, plugin.novel.members(plugin.binding))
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
        ctx = LoreContext(char_name, play.card.tags, {**macro_fields, 'creator_notes': play.card.creator_notes,
                          'depth_prompt': play.card.depth_prompt}, generation_trigger(ticket[0]))
        card_display_rules = play.display_regex_rules
        display_enabled = play.apply_display_regex
        history = [text for m in messages if m.get('role') in ('user', 'assistant')
                   and (text := message_text(m)).strip()]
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
            chat_count = lore_clock(plugin)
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
                # The shared allowance must not change with the current generation trigger.
                has_templates = True
                if not entry.eligible(ctx):
                    continue
                depth = book.scan_depth if entry.scan_depth is None else entry.scan_depth
                if depth not in scan:
                    scan[depth] = "\n".join(history[-depth:]) if depth else ""
                matched_keys: list[str] = []
                try:
                    score = entry.match_score(entry.scan_input(scan[depth], ctx), regex_budget, matched_keys=matched_keys)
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
            latest = plugin._record()
            if plugin._prompt_epoch is not epoch or latest is None or not same_tavern_inputs(record, latest):
                raise PluginBlockError("Roleplay session changed while rendering the worldbook; retry this turn")
            # Render with the captured preset but merge lore timers into the current save.
            record = latest
        entries = []
        allowance = TEMPLATE_BOOK_BUDGET if has_templates else 2048
        remaining = allowance

        live_variables = MacroContext({}, play.mvu.values if play.mvu else {},
                                      {f.key: play.values.get(f.key, f.initial) for f in fields})
        injected_entries: list[LoreEntry] = []

        def render_dynamic(entry: LoreEntry) -> LoreEntry:
            body, injected = render_lore_variables(entry.content, live_variables)
            rendered_entry = entry.model_copy(update={'content': body}) if body != entry.content else entry
            if injected:
                injected_entries.append(rendered_entry)
            return rendered_entry

        def lore_cost(text: str) -> int:
            return _cost(render_tavern_text(text, play.card, play.player))

        outlets = tavern_outlets(play.card)
        head_ids = tavern_head_ids(books, outlets, lore_cost, allowance, ctx)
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
                head_ids=head_ids, render_dynamic=render_dynamic,
                base_matches=base_matches.get(kind), lore_context=ctx,
            )
            entries.extend(chosen)
            remaining -= sum(e['tokens'] for e in trace.entries[start:] if not e['ignoreBudget'])
            if timing is not None and timing.next:
                activation[kind] = timing.next
            elif timing is not None:
                activation.pop(kind, None)
        if activation != play.lore_activation:
            plugin._save({**record, 'lore_activation': activation})
        static_lore, dynamic_lore = tavern_lore_context(play.card, play.player, books, entries, head_ids=head_ids, include_depth=False)
        world_depth = [(entry.depth, entry.insertion_order, render_tavern_text(entry.content, play.card, play.player))
                       for entry in entries if entry.position == 'at_depth']
        head = render_prose_tavern_head(play.card, play.player, play.notes, static_lore)
        presentation = (tavern_presentation_guidance(play.presentationStyle, play.enableChatStatusWidget)
                        + '\n' + tavern_choices_guidance(play, ticket[0]))
        state = [room_cast(play.guests, play.card.name, play.player.name)] if play.guests else []
        if fields:
            state.append(
                "Use rp_set_card_state for changed declared fields only. Settle independent in-world actions "
                "in separate tool calls, even in the same turn. Group only steps that must succeed together. "
                "Do not replay successful calls if a different call fails. Keep private fields out of prose.\n"
                + json.dumps(model_fields(fields, play.values), ensure_ascii=False)
            )
            if not play.state_fields:
                state.append('Use rp_set_card_state to keep time, location, present, mood and affection in sync with '
                             'the scene. On the first turn replace 当前 and 当前场景 with the story time and location; '
                             'afterwards update only what changes. Do not repeat the status card in prose.')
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
            if play.mvu_settle_mode == 'fork':
                instruction = ('Write narrative prose only. Do not emit an <UpdateVariable> block or call MVU tools; '
                               'an independent settlement follows the completed reply.')
            elif play.mvu_legacy:
                instruction = ('Append exactly one <UpdateVariable>...</UpdateVariable> block at the very end of '
                               "the completed reply using the card's literal MVU commands (or "
                               '<JSONPatch>[...]</JSONPatch> for RFC 6902 JSON Patch). Do not call MVU tools.')
            else:
                instruction = ('Batch all justified changes into one rp_update_mvu call. Do not repeat updates '
                               'or emit an <UpdateVariable> block.')
            displayed = [json.loads(key) for key in play.mvu_public]
            payload: dict[str, object] = {'mvu_displayed_paths': [path for path in displayed if '$meta' not in path]}
            if not any(item is chosen for item in injected_entries for chosen in entries):
                payload['mvu_variables'] = play.mvu.values
            state.append(
                instruction + " Variables not selected for display are private; do not copy "
                "their values into prose.\n"
                + json.dumps(payload, ensure_ascii=False)
            )
        if play.script_state.approved and plugin._script_turn_index() is not None:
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
    if plugin._prompt_epoch is not epoch:
        raise PluginBlockError("The session stopped during prompt assembly")
    tail += segments['objectivesAndDirector'] + segments['memoryTables']
    presentation = '\n\n## Presentation\n' + presentation.replace('{{user}}', player_name)
    tail += presentation
    segments['chaptersOrOther'] += presentation
    macro_context = MacroContext({'char': char_name, 'user': player_name, **macro_fields, **macro_history},
                                 play.mvu.values if play and play.mvu else {},
                                 {f.key: play.values.get(f.key, f.initial) for f in fields} if play else {})
    compiled = compile_rp_messages(messages, preset=preset, capabilities=caps, prose_head=head, prose_tail=tail,
                                   char_name=char_name, player_name=player_name, world_depth=world_depth, macro_context=macro_context,
                                   system_prompt_clean=not plugin._mcp_prompt_dirty,
                                   imported_system_restriction=plugin._role_restriction(preset, play, messages))
    sampling_preset = preset
    if preset and preset.runtimeOptions.applySampling and preset.sampling.stopStrings:
        stops = expanded_stop_strings(preset.sampling.stopStrings, macro_context)
        sampling_preset = preset.model_copy(update={'sampling': preset.sampling.model_copy(update={'stopStrings': stops})})
    options, applied, notes = sync_session_sampling(sampling_preset, caps, llm)
    if options and plugin._guarded_chat is not None:
        plugin._request_options.set((ticket, llm, current_task(), options))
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
        'regexEnabled': preset.runtimeOptions.applyPromptRegex, 'stopStringCount': len(preset.sampling.stopStrings),
        'squashMessages': preset.runtimeOptions.squashMessages, 'hasSystemBlocks': any(b.enabled and b.sourceRole == 'system' for b in preset.blocks),
        'providerTier':caps.tier, 'systemRoleHonored':compiled.system_role_honored, 'degradations':[*plugin._isolation_notes, *compiled.degradations, *notes]}
    plugin._note_ticket = plugin._note_key(note) if note.once and note.text else None
    previous = summary(plugin._prompt_telemetry)
    plugin._prompt_telemetry = snapshot(
        plugin.mode, compiled.static_key, plugin._previous_head, compiled.history, trace, mvu_summary(play), segments, message_text,
        preset_info=preset_info, isolation=plugin._isolation, capabilities=caps.model_dump(), compiled=compiled
    )
    plugin._prompt_telemetry.update({**regex_counts(preset.regexRules if preset else []),
        'applyDisplayRegex': display_enabled,
        'displayRegexCount': len(display_rules(card_display_rules, preset)), 'regexMatches': compiled.regex_matches})
    plugin._prompt_telemetry['degradations'] = list(dict.fromkeys([*plugin._isolation_notes, *compiled.degradations, *notes]))
    plugin._previous_head = compiled.static_key
    if anchor is not None:
        # A provider prefill is not part of the transcript once a tool call follows it.
        prefix = compiled.messages[:-1] if compiled.prefill_applied else compiled.messages
        raw, prefix = deepcopy((messages, prefix))
        plugin._turn_prompt = TurnPrompt(anchor, raw, prefix, options)
    if summary(plugin._prompt_telemetry) != previous:
        plugin.ui_emit("state", plugin.ui_state())
    return compiled.messages
