"""Compile disposable story requests without editing the conversation or provider profiles."""

import json
import re
from collections import defaultdict
from collections.abc import Mapping
from dataclasses import dataclass
from html import escape
from time import perf_counter
from typing import TYPE_CHECKING, Literal, NamedTuple

from pydantic import Field

from .novel import Chapter, split_choices
from .presets import (
    SAMPLING_KEYS,
    Model,
    PromptRegexRule,
    SessionPreset,
    compile_rule,
    get_builtin_preset,
)
from .projections import render_tavern_text
from .st_macros import (
    MacroContext,
    canonical_text,
    history_values,
    render_macros,
    render_with_notes,
)

if TYPE_CHECKING:
    from .tavern_state import TavernGuest

PresentationStyle = Literal['prose', 'interactive', 'game']

# Strip scaffolding from authored templates, never from interpolated history or player input.
_CATGODML_MARKERS = re.compile(r'<<<\|catgodml\|(?:(?!>>>|<<<\|)[^\r\n])*>>>')


def display_rules(card: list[PromptRegexRule], preset: SessionPreset | None) -> list[PromptRegexRule]:
    rules = [*card, *preset.regexRules] if preset and preset.runtimeOptions.applyDisplayRegex else card
    return [rule for rule in rules if rule.enabled and rule.markdownOnly]


def effective_story_choices(enabled: bool, style: PresentationStyle) -> bool:
    return enabled and style != 'prose'


def render_presentation_guidance(style: PresentationStyle) -> str:
    return {
        'prose': 'Keep the visible story in immersive prose. No interactive prompts, widgets, <ui> blocks or choice fences.',
        'interactive': ('Lead with story prose. Ask only for necessary player input. Reserve widgets for in-scene '
                        'interactions, not automatic story branches.'),
        'game': ('Use available UI for RPG checks, events, inventory and boards, not automatic story branches. '
                 'Fall back to prose when unavailable; never repeat options across widgets.'),
    }[style]


class ProviderCapabilities(Model):
    tier: Literal["full", "anthropic", "antigravity", "codex"]
    multiSystem: bool
    depthInjection: bool = True
    assistantPrefill: bool
    samplingParams: bool
    notes: list[str] = Field(default_factory=list)


def _transport(llm) -> str:
    classes = {cls.__name__ for cls in type(llm).__mro__}
    name = str(getattr(llm, "provider_name", "")).lower()
    for cls, transport in (
        ("AntigravityProvider", "antigravity"),
        ("CodexOAuthProvider", "codex"),
        ("LiteLLMProvider", "litellm"),
        ("AnthropicProvider", "anthropic"),
    ):
        if cls in classes:
            return transport
    if getattr(llm, "_websocket_mode", False):
        return "responses_ws"
    if "OpenAIProvider" in classes:
        return "chat_completions"
    return {
        "litellm": "litellm",
        "openai": "chat_completions",
        "anthropic": "anthropic",
        "codex": "codex",
        "grok-subscription": "chat_completions",
        "google-antigravity": "antigravity",
        "antigravity": "antigravity",
    }.get(name, "unknown")


def detect_provider_capabilities(llm) -> ProviderCapabilities:
    transport = _transport(llm)

    tier: Literal["full", "anthropic", "antigravity", "codex"] = "full"
    if transport == "antigravity":
        tier = "antigravity"
    elif transport == "codex":
        tier = "codex"
    elif transport == "anthropic":
        tier = "anthropic"
    multi_system = transport in ("chat_completions", "litellm")
    prefill = multi_system or transport == "anthropic"
    sampling = prefill or transport == "responses_ws"
    notes = []
    if not multi_system:
        notes.append("Role-separated story notes are placed as user context.")
    if not sampling:
        notes.append(f"Sampling overrides are unavailable on the {transport} transport.")
    if prefill:
        notes.append("Assistant prefill continuation depends on the endpoint.")
    else:
        notes.append(f"Assistant prefill is unavailable on the {transport} transport.")
    return ProviderCapabilities(
        tier=tier,
        multiSystem=multi_system,
        assistantPrefill=prefill,
        samplingParams=sampling,
        notes=notes,
    )


def _sections(items):
    return "\n\n".join(
        f"## {label}\n{value.strip()}"
        for label, value in items
        if isinstance(value, str) and value.strip()
    )


def _examples(text):
    return "\n\n".join(
        s.strip() for s in re.split(r"<START>", text, flags=re.IGNORECASE) if s.strip()
    )


def _world(lore):
    return "\n\n".join(
        str(text)
        for value in lore.values()
        for text in (value if isinstance(value, list) else [value])
        if text
    )


def _lore_sections(lore):
    directions = {"card_roleplay_direction", "scene_direction"}
    return [
        (
            "World Context",
            _world({k: v for k, v in lore.items() if k not in directions}),
        ),
        ("Story Direction", _world({k: v for k, v in lore.items() if k in directions})),
    ]


def room_cast(guests: list['TavernGuest'], primary: str, player_name: str) -> str:
    if not guests:
        return ''
    from .projections import expand

    cast = ', '.join([f'{primary} (primary)', *(g.name for g in guests), f'{player_name} (player)'])
    lines = ['## Room Cast & Shared Scene', f'Present: {cast}.']
    for guest in guests:
        profile = {k: expand(getattr(guest, k), guest.name, player_name, '')
                   for k in ('description', 'personality', 'scenario', 'mes_example') if getattr(guest, k)}
        if guest.entryContext:
            profile['entryContext'] = guest.entryContext
        lines.append(f'{guest.name}: ' + json.dumps(profile, ensure_ascii=False))
        if not guest.introduced:
            others = ', '.join([primary, *(g.name for g in guests if g.cardId != guest.cardId), player_name])
            cue = guest.entryContext or 'Bridge the arrival naturally from the current location and conversation.'
            lines.append(f'New Arrival Cue: weave {guest.name} into the scene with {others}. {cue}')
    return '\n'.join(lines)


def render_prose_tavern_head(card, player, notes, lore):
    def render(text):
        return render_tavern_text(text, card, player)

    return _sections(
        [
            ("Character", f"{card.name}\n{render(card.description)}"),
            ("Personality", render(card.personality)),
            ("Scenario", render(card.scenario)),
            ('World Context', '\n\n'.join(lore.get('before_em', []))),
            ("Dialogue Examples", _examples(render(card.mes_example))),
            ('World Context', '\n\n'.join(lore.get('after_em', []))),
            ("Player", f"{player.name}\n{player.description}"),
            *_lore_sections({k: v for k, v in lore.items() if k not in ('before_em', 'after_em')}),
            ("Session Notes", notes),
        ]
    )


def render_prose_tavern_tail(lore, state):
    return _sections([*_lore_sections(lore), ("Current State", "\n\n".join(state))])


def render_prose_novel_head(settings, cast):
    items = [
        ("Story", settings.title),
        ("Premise", settings.premise),
        ("Character Sheets", settings.sheetHint),
    ]
    for label, voice in (
        ("Narrator", settings.narrator),
        ("Prose Style", settings.style),
    ):
        if voice:
            items.append(
                (
                    label,
                    "\n".join(
                        filter(
                            None,
                            (
                                voice.name,
                                voice.description,
                                voice.personality,
                                _examples(voice.voice_examples),
                            ),
                        )
                    ),
                )
            )
    for actor, data in cast.items():
        items.append(
            (
                f"Character: {actor}",
                "\n".join(
                    str(v)
                    for k, v in data.items()
                    if v and k not in ("name", "voice_examples")
                ),
            )
        )
        items.append(("Dialogue Examples", _examples(data["voice_examples"])))
    return _sections(items)


def render_scene_values(value) -> str:
    if isinstance(value, dict):
        return "\n".join(
            f"{key}: {render_scene_values(v)}"
            for key, v in value.items()
            if v not in (None, "", [], {})
        )
    if isinstance(value, list):
        return "\n".join(f"- {render_scene_values(v)}" for v in value)
    return str(value)


class NovelTail(NamedTuple):
    scene: str
    recent: list[Chapter]
    context: str


def _missing_chapters(recent: list[Chapter], history: list[dict]) -> str:
    """Match whole assistant turns after prompt filtering, using each occurrence only once."""
    missing = [(chapter, split_choices(chapter.prose)[0]) for chapter in recent]
    for row in reversed(history):
        if not missing:
            break
        if row.get('role') != 'assistant' or row.get('tool_calls') or row.get('function_call'):
            continue
        text = canonical_text(row.get('content'))
        if '```kt_roleplay.choices' in text:
            text = split_choices(text)[0]
        for index in reversed(range(len(missing))):
            if text and text == missing[index][1]:
                missing.pop(index)
                break
    if not missing:
        return ''
    body = '\n\n'.join(f'{chapter.number}. {chapter.title}\n{prose}' for chapter, prose in missing)
    return f'\n\n## Committed Chapters\n{body}\nThese chapters supersede earlier drafts.'


@dataclass(frozen=True)
class CompiledRequest:
    messages: list[dict]
    static_key: str
    prefix: list[dict]
    history: list[dict]
    system_role_honored: bool
    head_text: str
    depth_text: str
    tail_text: str
    prefill_applied: bool
    explicit_prefill: str
    regex_matches: int
    degradations: list[str]
    placements: list[dict[str, str]]
    protocol_role: Literal['system', 'user']
    chapter_text: str


_JS_REFERENCE = re.compile(r"\$(?:\$|&|[1-9][0-9]?|0[1-9]|<[^<>]{1,80}>)")


_DISPLAY_TOKEN = re.compile(_JS_REFERENCE.pattern + r'|\{\{\s*(\w+)\s*\}\}')
_Fragment = tuple[int, int, str]


_REGEX_TIMEOUT = 2.0


def _rewrite(text: str, rule: PromptRegexRule, deadline: float, bindings: Mapping[str, str] | None,
             fragments: list[_Fragment] | None) -> tuple[str, int]:
    pattern = compile_rule(rule.pattern)
    parts = []
    pos = matches = written = 0
    replacement = rule.replacement
    tokens = list((_JS_REFERENCE if bindings is None else _DISPLAY_TOKEN).finditer(replacement))
    previous = iter(fragments or ())
    pending = next(previous, None)
    surviving: list[_Fragment] = []
    capture = fragments is not None and '<' in replacement

    def append(value):
        nonlocal written
        written += len(value)
        if perf_counter() >= deadline:
            raise TimeoutError
        parts.append(value)

    def copy_unchanged(start: int, end: int) -> None:
        nonlocal pending
        shift = written - start
        append(text[start:end])
        while pending is not None and pending[0] < end:
            left, right, fragment = pending
            if start <= left and right <= end:
                surviving.append((left + shift, right + shift, fragment))
            pending = next(previous, None)

    for match in pattern.finditer(text, timeout=max(0.000001, deadline - perf_counter())):
        copy_unchanged(pos, match.start())
        fragment_start = written
        widget_parts: list[str] = []
        last = 0
        for ref in tokens:
            append(replacement[last : ref.start()])
            key = ref[0][1:]
            if bindings is not None and ref[1] is not None:
                value = bindings.get(ref[1].casefold(), ref[0])
            elif key == "$":
                value = "$"
            else:
                group = (
                    0 if key == "&" else key[1:-1] if key.startswith("<") else int(key)
                )
                try:
                    value = match[group] or ""
                except IndexError:
                    if (
                        len(key) == 2
                        and key.isdigit()
                        and 0 < int(key[0]) <= pattern.groups
                    ):
                        value = (match[int(key[0])] or "") + key[1]
                    else:
                        value = ref[0]
            append(value)
            if capture:
                widget_parts.extend((replacement[last:ref.start()], escape(value)))
            last = ref.end()
        append(replacement[last:])
        if capture and written > fragment_start:
            widget_parts.append(replacement[last:])
            surviving.append((fragment_start, written, ''.join(widget_parts)))
        matches += 1
        pos = match.end()
        if rule.pattern.startswith("/") and "g" not in rule.pattern.rpartition("/")[2]:
            break
    if not matches:
        return text, 0
    copy_unchanged(pos, len(text))
    if fragments is not None:
        fragments[:] = surviving
    return "".join(parts), matches


def _filtered(history, rules, notes):
    result = history.copy()
    total = 0
    for rule in rules:
        if not rule.enabled or not rule.promptOnly:
            continue
        deadline = perf_counter() + _REGEX_TIMEOUT
        edits = []
        try:
            for depth, message in enumerate(reversed(result)):
                if rule.maxDepth is not None and depth > rule.maxDepth:
                    break
                if perf_counter() >= deadline:
                    raise TimeoutError
                # Ignore every structured, signed, tool-related or metadata-bearing message.
                if (
                    set(message) != {"role", "content"}
                    or message["role"] not in rule.placement
                    or not isinstance(text := message["content"], str)
                    or rule.minDepth is not None
                    and depth < rule.minDepth
                ):
                    continue
                changed, n = _rewrite(text, rule, deadline, None, None)
                if n:
                    edits.append(
                        (len(result) - depth - 1, {**message, "content": changed}, n)
                    )
        except TimeoutError:
            notes.append(f"Prompt regex timed out: {rule.id}")
            continue
        for index, message, n in edits:
            result[index] = message
            total += n
    return result, total


def apply_display_regex(
    text: str, rules: list[PromptRegexRule], *, role: str, depth: int, bindings: Mapping[str, str]
) -> tuple[str, int]:
    return _display_regex(text, rules, role, depth, bindings, None)


def project_display_chapters(
    chapters: list[str], rules: list[PromptRegexRule], bindings: Mapping[str, str]
) -> list[str]:
    return [apply_display_regex(text, rules, role='assistant', depth=len(chapters) - 1 - idx, bindings=bindings)[0]
            for idx, text in enumerate(chapters)]


def _display_regex(
    text: str, rules: list[PromptRegexRule], role: str, depth: int,
    bindings: Mapping[str, str], fragments: list[_Fragment] | None,
) -> tuple[str, int]:
    total = 0
    for rule in rules:
        if (not rule.enabled or not rule.markdownOnly or role not in rule.placement
                or rule.minDepth is not None and depth < rule.minDepth
                or rule.maxDepth is not None and depth > rule.maxDepth):
            continue
        try:
            text, matches = _rewrite(text, rule, perf_counter() + _REGEX_TIMEOUT, bindings, fragments)
        except TimeoutError:
            continue
        total += matches
    return text, total


def display_fragments(text: str, rules: list[PromptRegexRule], bindings: Mapping[str, str]) -> list[str]:
    """Return only what matched templates inserted, not surrounding assistant prose."""
    fragments: list[_Fragment] = []
    _display_regex(text, rules, 'assistant', 0, bindings, fragments)
    return [html for _, _, html in fragments]


def squash_messages(messages: list[dict], roles: tuple[str, ...]) -> list[dict]:
    result: list[dict] = []
    for row in messages:
        previous = result[-1] if result else None
        if (previous is not None and row.keys() == previous.keys() == {'role', 'content'}
                and row['role'] == previous['role'] and row['role'] in roles
                and isinstance(row['content'], str) and isinstance(previous['content'], str)):
            result[-1] = {**previous, 'content': f"{previous['content']}\n\n{row['content']}"}
        else:
            result.append(row)
    return result


def _plain_user(row: dict) -> bool:
    if row.keys() != {'role', 'content'} or row['role'] != 'user':
        return False
    # Studio sends a choice click as one text part. Preserve attachments and part metadata.
    match row['content']:
        case [{'type': 'text', 'text': str()} as part] if len(part) == 2:
            return True
    return isinstance(row['content'], str)


def _coalesce_trailing_user_messages(messages: list[dict], *, protected_prefix_len: int) -> list[dict]:
    """Give Codex one plain-text user suffix without changing the cacheable head."""
    start = len(messages)
    while start > protected_prefix_len and _plain_user(messages[start - 1]):
        start -= 1
    if len(messages) - start < 2:
        return messages
    content = '\n\n'.join(canonical_text(row['content']) for row in messages[start:])
    return [*messages[:start], {'role': 'user', 'content': content}]


def compile_rp_messages(
    messages,
    *,
    preset: SessionPreset | None,
    capabilities: ProviderCapabilities,
    runtime_protocol: str,
    prose_head: str,
    prose_tail: str | NovelTail,
    char_name: str,
    player_name: str,
    world_depth=(),
    macro_context: MacroContext | None,
    system_prompt_clean: bool = True,
    imported_system_restriction: str
    | None = "Dedicated RP isolation has not been verified.",
) -> CompiledRequest:
    split = next(
        (
            i
            for i, m in enumerate(messages)
            if m.get("role") not in ("system", "developer")
        ),
        len(messages),
    )
    prefix, history = messages[:split], messages[split:]
    notes = []
    matches = 0
    if preset and preset.runtimeOptions.applyPromptRegex:
        history, matches = _filtered(history, preset.regexRules, notes)
    chapter_text = ''
    if isinstance(prose_tail, NovelTail):
        chapter_text = _missing_chapters(prose_tail.recent, history)
        prose_tail = prose_tail.scene + chapter_text + prose_tail.context
    head, depth, tail = [], [], []
    placements: list[dict[str, str]] = []
    preset_assistants = []
    context = macro_context if macro_context is not None else MacroContext({
        'char': char_name, 'user': player_name,
        **history_values((m.get('role', ''), canonical_text(m.get('content'))) for m in messages),
    })
    variables: dict[str, str] = {}
    volatile_head = False
    # Imported authority needs a separate host decision, never a role label supplied by the file.
    builtin = get_builtin_preset(preset.presetId) if preset else None
    trusted = (
        {b.id: b.content for b in builtin.blocks if b.sourceRole == "system"}
        if builtin
        else {}
    )
    for block in (
        sorted((b for b in preset.blocks if b.enabled), key=lambda b: b.order)
        if preset
        else ()
    ):
        template = _CATGODML_MARKERS.sub('', block.content)
        text, volatile, variables, warnings = render_with_notes(template, context, block.order, variables)
        notes.extend(warning for warning in warnings if warning not in notes)
        volatile_head |= block.slot == 'head' and volatile
        text = text.strip()
        # Never copy rendered macros, history or private card data into diagnostics.
        placement = {'id': block.id, 'name': block.name, 'slot': block.slot, 'sourceRole': block.sourceRole,
                     'role': 'omitted', 'reason': '', 'preview': text if trusted.get(block.id) == text else ''}
        placements.append(placement)
        if not text:
            placement['reason'] = warnings[0] if warnings else 'Empty after rendering.'
            continue
        role = "user"
        imported = (
            not builtin
            and preset is not None
            and preset.runtimeOptions.allowSystemRole
            and imported_system_restriction is None
        )
        if (
            block.sourceRole == "system"
            and system_prompt_clean
            and (trusted.get(block.id) == text or imported)
            and (block.slot == "head" or capabilities.multiSystem)
        ):
            role = "system"
        elif block.sourceRole == "assistant":
            role = "assistant"
        elif block.sourceRole == "system":
            if not system_prompt_clean:
                reason = "The MCP prompt section has not been verified clean."
            elif builtin and trusted.get(block.id) != text:
                reason = 'Saved rule differs from the current built-in preset. Check for a preset update.'
            elif not builtin and imported_system_restriction:
                reason = imported_system_restriction
            elif block.slot != "head" and not capabilities.multiSystem:
                reason = (
                    "This provider places depth and tail system blocks as user context."
                )
            else:
                reason = "This block is not eligible for a system role."
            placement['reason'] = reason
            if reason not in notes:
                notes.append(reason)
        placement['role'] = role
        row = {"role": role, "content": text}
        if role == "assistant":
            preset_assistants.append((row, placement))
        if block.slot == "head":
            head.append(row)
        elif block.slot == "tail":
            tail.append(row)
        else:
            depth.append((block.depth, block.order, row))
    if volatile_head:
        notes.append('Volatile head macro evaluated; prompt prefix cache may refresh.')
    preset_depth = "\n\n".join(r["content"] for _, _, r in depth)
    depth.extend(
        (d, order, {"role": "user", "content": text})
        for d, order, text in world_depth
        if text
    )
    preset_system = "\n\n".join(r["content"] for r in head if r["role"] == "system")
    # Host protocols share the prefix, never preset permissions, macros or placement counts.
    system = "\n\n".join(filter(None, (preset_system, runtime_protocol)))
    protocol_role: Literal['system', 'user'] = 'user'
    if system:
        if (
            system_prompt_clean
            and prefix
            and prefix[0]["role"] == "system"
            and isinstance(prefix[0].get("content"), str)
        ):
            prefix = [
                {**prefix[0], "content": prefix[0]["content"] + "\n\n" + system},
                *prefix[1:],
            ]
            protocol_role = 'system'
        else:
            prefix = [*prefix, {"role": "user", "content": system}]
            if system_prompt_clean:
                subject = 'Head system blocks' if preset_system else 'Runtime protocol'
                reason = f'{subject} placed as user context: no mergeable first system message.'
            else:
                reason = 'Runtime protocol placed as user context: unverified MCP section.'
            notes.append(reason)
            for entry in placements:
                if entry['slot'] == 'head' and entry['role'] == 'system':
                    entry.update(role='user', reason=reason)
    prefix.extend(r for r in head if r["role"] != "system")
    if prose_head:
        prefix.append({"role": "user", "content": prose_head})
    codex = capabilities.tier == 'codex'
    if codex:
        prefix = squash_messages(prefix, ('user',))
    # Each tool result belongs to the assistant announcement immediately before the result batch.
    boundaries = list(range(len(history) + 1))
    for i, m in enumerate(history):
        if i and m.get("role") in ("tool", "function"):
            boundaries[i] = boundaries[i - 1]
    # Place the suffix before an unfinished tool round, never between a call and a future result.
    suffix = len(history)
    start = suffix - 1
    while start >= 0 and history[start].get("role") in ("tool", "function"):
        start -= 1
    if start >= 0 and history[start].get("role") == "assistant":
        pending = {
            call.get("id")
            for call in (history[start].get("tool_calls") or [])
            if isinstance(call, dict)
        }
        delivered = {m.get("tool_call_id") for m in history[start + 1 :]}
        if (
            pending - delivered
            or history[start].get("function_call")
            and start == len(history) - 1
        ):
            suffix = start
    last = history[-1] if history else {}
    # Codex needs a stable past transcript. Keep depth notes around the current input instead.
    current = boundaries[-2] if codex and suffix == len(history) and _plain_user(last) else suffix
    inserts = defaultdict(list)
    for d, _, row in sorted(depth, key=lambda x: (-x[0], x[1])):
        if codex:
            boundary = current if d else suffix
        else:
            boundary = min(suffix, boundaries[max(0, len(history) - d)])
        inserts[boundary].append(row)
    # An assistant depth note is context, not a prefill. Separate it only when no data follows it.
    end = inserts[suffix]
    if prose_tail:
        end.append({'role': 'user', 'content': prose_tail})
    elif end and end[-1]['role'] == 'assistant' and (not tail or tail[0]['role'] == 'assistant'):
        end.append({'role': 'user', 'content': '[End of depth context]'})
    end.extend(tail)
    compiled = list(prefix)
    # Depth offsets refer to original history. Insertions split, rather than participate in, squash runs.
    offset = 0
    for boundary in sorted({*inserts, len(history)}):
        span = history[offset:boundary]
        compiled.extend(squash_messages(span, ('user', 'assistant')) if preset and preset.runtimeOptions.squashMessages else span)
        compiled.extend(inserts[boundary])
        offset = boundary
    requested = bool(preset and preset.runtimeOptions.allowPrefill)
    can_prefill = (
        requested
        and capabilities.assistantPrefill
        and suffix == len(history)
        and last.get("role") not in ("tool", "function")
        and not last.get("tool_calls")
        and not last.get("function_call")
    )
    # Only a preset-authored trailing assistant row is a continuation; never change historical roles.
    trailing = next((entry for row, entry in preset_assistants if compiled and compiled[-1] is row), None)
    explicit_prefill = ""
    applied = False
    if trailing:
        if can_prefill:
            applied = True
        else:
            compiled[-1] = {**compiled[-1], "role": "user"}
            trailing.update(role='user', reason='Assistant prefill is disabled or unavailable for this request.')
    if preset and preset.prefill and can_prefill:
        template = _CATGODML_MARKERS.sub('', preset.prefill)
        text, _, _, warnings = render_with_notes(template, context, len(preset.blocks), variables)
        notes.extend(warning for warning in warnings if warning not in notes)
        if text.strip():
            explicit_prefill = text
            if trailing:
                compiled[-1] = {
                    "role": "assistant",
                    "content": compiled[-1]["content"] + "\n\n" + text,
                }
            else:
                compiled.append({"role": "assistant", "content": text})
            applied = True
    if requested and (trailing or (preset and preset.prefill)) and not can_prefill:
        notes.append("Assistant prefill omitted for this provider or tool turn.")
    if codex:
        compiled = _coalesce_trailing_user_messages(compiled, protected_prefix_len=len(prefix))
    return CompiledRequest(
        compiled,
        json.dumps(prefix, ensure_ascii=False, sort_keys=True),
        prefix,
        history,
        (protocol_role == 'system' and bool(preset_system))
        or any(r["role"] == "system" for _, _, r in depth)
        or any(r["role"] == "system" for r in tail),
        "\n\n".join(r["content"] for r in head),
        preset_depth,
        "\n\n".join(r["content"] for r in tail),
        applied,
        explicit_prefill,
        matches,
        notes,
        placements,
        protocol_role,
        chapter_text,
    )


def expanded_stop_strings(stops: list[str], context: MacroContext) -> list[str]:
    rendered = (render_macros(stop, context, i)[0] for i, stop in enumerate(stops))
    return list(dict.fromkeys(stop for stop in rendered if stop))


def sync_session_sampling(preset, capabilities, llm):
    """Return request-local overrides. Forks and other controllers retain their exact baselines."""
    values = (
        preset.sampling.model_dump(exclude_none=True, exclude_defaults=True)
        if preset and preset.runtimeOptions.applySampling
        else {}
    )
    if not values:
        return {}, {}, []
    kwargs, extra, applied, notes = {}, {}, {}, []
    transport = _transport(llm)
    stops = values.pop('stopStrings', [])
    if stops:
        key = {'chat_completions': 'stop', 'anthropic': 'stop_sequences'}.get(transport)
        if key is None:
            notes.append(f'Stop strings are not forwarded on the {transport} transport.')
        else:
            extra[key] = list(stops)
            applied['stopStrings'] = list(stops)
    for key, field in SAMPLING_KEYS.items():
        if field not in values:
            continue
        value = values[field]
        if capabilities.samplingParams and key in ("max_tokens", "temperature"):
            kwargs[key] = value
        elif transport == "chat_completions" and key in ("top_p", "frequency_penalty", "presence_penalty") or transport == "anthropic" and key in ("top_p", "top_k"):
            extra[key] = value
        else:
            notes.append(f"Sampling field not forwarded on the {transport} transport: {field}")
            continue
        applied[field] = value
    if extra:
        kwargs["extra_body"] = extra
    return kwargs, applied, notes
