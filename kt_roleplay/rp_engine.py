"""Compile disposable story requests without editing the conversation or provider profiles."""

import json
import re
from collections import defaultdict
from dataclasses import dataclass
from time import perf_counter
from typing import Literal
from urllib.parse import urlsplit

from kohakuterrarium.llm.anthropic.provider import model_accepts_sampling
from pydantic import Field

from .presets import (
    SAMPLING_KEYS,
    Model,
    SessionPreset,
    _substitute_macros,
    compile_rule,
    get_builtin_preset,
)
from .projections import render_tavern_text


class ProviderCapabilities(Model):
    tier: Literal["full", "anthropic", "antigravity", "codex"]
    multiSystem: bool
    depthInjection: bool = True
    assistantPrefill: bool
    samplingParams: bool
    notes: list[str] = Field(default_factory=list)


def _custom_chat_endpoint(llm) -> bool:
    # OpenAI exposes base_url directly; LiteLLM may keep the configured URL in adapter kwargs.
    address = getattr(llm, "base_url", None)
    options = getattr(llm, "_extra_kwargs", None)
    if not address and isinstance(options, dict):
        address = options.get("api_base") or options.get("base_url")
    if not address:
        return False
    try:
        url = urlsplit(str(address).strip())
        host = (url.hostname or "").rstrip(".").lower()
        return (
            url.scheme in ("http", "https")
            and bool(host)
            and not any(c.isspace() for c in host)
            and host != "api.openai.com"
        )
    except ValueError:
        return False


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


def detect_provider_capabilities(llm, model_name: str) -> ProviderCapabilities:
    transport = _transport(llm)
    model = (model_name or "").lower()
    ext = getattr(llm, "extra_body", {}) or {}
    thinking = bool(
        re.search(
            r"(?:^|/)(?:o[134](?:-|$)|deepseek-(?:reasoner|r1\b))|-thinking", model
        )
        or ext.get("enable_thinking") is True
        or isinstance(ext.get("chat_template_kwargs"), dict)
        and ext["chat_template_kwargs"].get("enable_thinking") is True
        or re.search(r"(?:^|/)gpt-5", model)
        and "chat" not in model
        and ext.get("reasoning_effort") != "none"
        or isinstance(ext.get("thinking"), dict)
        and ext["thinking"].get("type") in ("adaptive", "enabled")
    )
    tier: Literal["full", "anthropic", "antigravity", "codex"] = "full"
    if transport == "antigravity":
        tier = "antigravity"
    elif transport == "codex":
        tier = "codex"
    elif transport == "anthropic":
        tier = "anthropic"
    known = transport != "unknown"
    sampling = (
        known
        and tier in ("full", "anthropic")
        and not thinking
        and (transport != "anthropic" or model_accepts_sampling(model))
    )
    # Custom chat endpoints may implement continuation. Standard OpenAI chat does not.
    custom_prefill = (
        transport in ("chat_completions", "litellm")
        and not thinking
        and _custom_chat_endpoint(llm)
    )
    prefill = custom_prefill or (
        tier == "anthropic"
        and not thinking
        and bool(
            re.search(
                r"claude-(?:3(?:-|$)|(?:sonnet|opus)-4(?:-0|-1|-5)?(?:-20\d{6}|$))",
                model,
            )
        )
    )
    notes = []
    multi_system = transport in ("chat_completions", "litellm") and not thinking
    if not multi_system:
        notes.append("Role-separated story notes are placed as user context.")
    if not sampling:
        notes.append(
            "Sampling overrides are not supported by this provider/model configuration."
        )
    if custom_prefill:
        notes.append(
            "Opt-in assistant prefill sends a trailing assistant message; continuation depends on the endpoint."
        )
    if not prefill:
        notes.append(
            "Assistant continuation is not advertised for this provider/model."
        )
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


def render_prose_tavern_head(card, player, notes, lore):
    def render(text):
        return render_tavern_text(text, card, player)

    return _sections(
        [
            ("Character", f"{card.name}\n{render(card.description)}"),
            ("Personality", render(card.personality)),
            ("Scenario", render(card.scenario)),
            ("Dialogue Examples", _examples(render(card.mes_example))),
            ("Player", f"{player.name}\n{player.description}"),
            *_lore_sections(lore),
            ("Session Notes", notes),
        ]
    )


def render_prose_tavern_tail(lore, state):
    return _sections([*_lore_sections(lore), ("Current State", "\n\n".join(state))])


def render_prose_novel_head(settings, cast, direction):
    items = [
        ("Story", settings.title),
        ("Premise", settings.premise),
        ("Story Direction", direction),
        ("Character Sheets", settings.sheetHint),
    ]
    if settings.playerMode != "director":
        items.append(("Player", f"{settings.playerName}\n{settings.playerPersona}"))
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


_JS_REFERENCE = re.compile(r"\$(?:\$|&|[1-9][0-9]?|0[1-9]|<[^<>]{1,80}>)")


def _rewrite(text, rule, deadline):
    pattern = compile_rule(rule.pattern)
    parts = []
    pos = matches = written = 0
    tokens = list(_JS_REFERENCE.finditer(rule.replacement))

    def append(value):
        nonlocal written
        written += len(value)
        if written > 262144 or perf_counter() >= deadline:
            raise TimeoutError
        parts.append(value)

    for match in pattern.finditer(
        text, timeout=max(0.000001, deadline - perf_counter())
    ):
        append(text[pos : match.start()])
        last = 0
        for ref in tokens:
            append(rule.replacement[last : ref.start()])
            key = ref[0][1:]
            if key == "$":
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
            last = ref.end()
        append(rule.replacement[last:])
        matches += 1
        pos = match.end()
        if rule.pattern.startswith("/") and "g" not in rule.pattern.rpartition("/")[2]:
            break
    if not matches:
        return text, 0
    append(text[pos:])
    return "".join(parts), matches


def _filtered(history, rules, notes):
    end = perf_counter() + 0.030
    result = history.copy()
    total = 0
    for rule in rules:
        if not rule.enabled:
            continue
        if perf_counter() >= end:
            notes.append("Prompt regex budget exhausted.")
            break
        deadline = min(end, perf_counter() + 0.005)
        edits = []
        try:
            for depth, message in enumerate(reversed(result)):
                if perf_counter() >= deadline:
                    raise TimeoutError
                # Ignore every structured, signed, tool-related or metadata-bearing message.
                if (
                    set(message) != {"role", "content"}
                    or message["role"] not in rule.placement
                    or not isinstance(text := message["content"], str)
                    or len(text) > 262144
                    or rule.minDepth is not None
                    and depth < rule.minDepth
                    or rule.maxDepth is not None
                    and depth > rule.maxDepth
                ):
                    continue
                changed, n = _rewrite(text, rule, deadline)
                if n:
                    edits.append(
                        (len(result) - depth - 1, {**message, "content": changed}, n)
                    )
        except TimeoutError:
            notes.append(f"Prompt regex budget exceeded: {rule.id}")
            continue
        for index, message, n in edits:
            result[index] = message
            total += n
    return result, total


def compile_rp_messages(
    messages,
    *,
    preset: SessionPreset | None,
    capabilities: ProviderCapabilities,
    prose_head: str,
    prose_tail: str,
    char_name: str,
    player_name: str,
    world_depth=(),
    system_prompt_clean: bool = True,
    imported_system_restriction: str
    | None = "Dedicated tavern isolation has not been verified.",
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
    head, depth, tail = [], [], []
    preset_assistants = []
    bindings = {"{{char}}": char_name, "{{user}}": player_name}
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
        text = _substitute_macros(block.content, bindings).strip()
        if not text:
            continue
        role = "user"
        imported = (
            not builtin
            and preset is not None
            and preset.runtimeOptions.allowSystemRole
            and imported_system_restriction is None
            and not {
                "script_dependency",
                "tool_hijack",
                "template_syntax",
            }.intersection(block.issues)
        )
        if (
            block.sourceRole == "system"
            and system_prompt_clean
            and (trusted.get(block.id) == text or imported)
            and (block.slot == "head" or capabilities.multiSystem)
        ):
            role = "system"
            if imported and text != block.content:
                # The owner authorized the preset, not arbitrary text supplied later by a card or player name.
                text = _substitute_macros(
                    block.content,
                    {"{{char}}": "the character", "{{user}}": "the player"},
                ).strip()
        elif block.sourceRole == "assistant":
            role = "assistant"
        elif block.sourceRole == "system":
            if not system_prompt_clean:
                reason = "The MCP prompt section has not been verified clean."
            elif not builtin and imported_system_restriction:
                reason = imported_system_restriction
            elif block.slot != "head" and not capabilities.multiSystem:
                reason = (
                    "This provider places depth and tail system blocks as user context."
                )
            else:
                reason = "This block is not eligible for a system role."
            if reason not in notes:
                notes.append(reason)
        row = {"role": role, "content": text}
        if role == "assistant":
            preset_assistants.append(row)
        if block.slot == "head":
            head.append(row)
        elif block.slot == "tail":
            tail.append(row)
        else:
            depth.append((block.depth, block.order, row))
    preset_depth = "\n\n".join(r["content"] for _, _, r in depth)
    depth.extend(
        (d, order, {"role": "user", "content": text})
        for d, order, text in world_depth
        if text
    )
    system = "\n\n".join(r["content"] for r in head if r["role"] == "system")
    merged_system = False
    if system:
        if (
            prefix
            and prefix[0]["role"] == "system"
            and isinstance(prefix[0].get("content"), str)
        ):
            prefix = [
                {**prefix[0], "content": prefix[0]["content"] + "\n\n" + system},
                *prefix[1:],
            ]
            merged_system = True
        else:
            prefix = [*prefix, {"role": "user", "content": system}]
            notes.append(
                "Head system blocks placed as user context: no mergeable first system message."
            )
    prefix.extend(r for r in head if r["role"] != "system")
    if prose_head:
        prefix.append({"role": "user", "content": prose_head})
    # Each tool result belongs to the assistant announcement immediately before the result batch.
    boundaries = list(range(len(history) + 1))
    for i, m in enumerate(history):
        if i and m.get("role") in ("tool", "function"):
            boundaries[i] = boundaries[i - 1]
    inserts = defaultdict(list)
    for d, order, row in sorted(depth, key=lambda x: (-x[0], x[1])):
        inserts[boundaries[max(0, len(history) - d)]].append(row)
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
            if suffix != len(history):
                inserts[suffix].extend(inserts.pop(len(history), []))
    suffix_rows = (
        [{"role": "user", "content": prose_tail}] if prose_tail else []
    ) + tail
    inserts[suffix].extend(suffix_rows)
    compiled = list(prefix)
    for i, row in enumerate(history):
        compiled.extend(inserts[i])
        compiled.append(row)
    compiled.extend(inserts[len(history)])
    last = history[-1] if history else {}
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
    trailing = bool(compiled and any(compiled[-1] is row for row in preset_assistants))
    explicit_prefill = ""
    applied = False
    if trailing:
        if can_prefill:
            applied = True
        else:
            compiled[-1] = {**compiled[-1], "role": "user"}
    if preset and preset.prefill and can_prefill:
        text = explicit_prefill = _substitute_macros(preset.prefill, bindings)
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
    return CompiledRequest(
        compiled,
        json.dumps(prefix, ensure_ascii=False, sort_keys=True),
        prefix,
        history,
        merged_system
        or any(r["role"] == "system" for _, _, r in depth)
        or any(r["role"] == "system" for r in tail),
        "\n\n".join(r["content"] for r in head),
        preset_depth,
        "\n\n".join(r["content"] for r in tail),
        applied,
        explicit_prefill,
        matches,
        notes,
    )


def sync_session_sampling(preset, capabilities, llm):
    """Return request-local overrides. Forks and other controllers retain their exact baselines."""
    values = (
        preset.sampling.model_dump(exclude_none=True)
        if preset and preset.runtimeOptions.applySampling
        else {}
    )
    if not values:
        return {}, {}, []
    if not capabilities.samplingParams:
        return {}, {}, ["Sampling overrides omitted for this provider/model."]
    kwargs, extra, applied, notes = {}, {}, {}, []
    transport = _transport(llm)
    for key, field in SAMPLING_KEYS.items():
        if field not in values:
            continue
        value = values[field]
        if transport in ("responses_ws", "litellm") and key not in (
            "temperature",
            "max_tokens",
        ):
            notes.append(f"Sampling field not forwarded on this transport: {field}")
            continue
        if capabilities.tier == "anthropic" and (
            key not in ("temperature", "max_tokens", "top_p", "top_k")
            or key == "temperature"
            and value > 1
            or key == "top_p"
            and "temperature" in applied
        ):
            notes.append(f"Unsupported sampling field: {field}")
            continue
        if (
            key in ("top_k", "repetition_penalty")
            and getattr(llm, "base_url", "").rstrip("/") == "https://api.openai.com/v1"
        ):
            notes.append(f"Unsupported sampling field: {field}")
            continue
        if (
            key in ("max_tokens", "temperature")
            or key == "top_p"
            and capabilities.tier != "anthropic"
        ):
            kwargs[key] = value
        else:
            extra[key] = value
        applied[field] = value
    if extra:
        kwargs["extra_body"] = extra
    return kwargs, applied, notes
