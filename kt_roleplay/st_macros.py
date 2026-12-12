"""Single-pass SillyTavern macro expansion for author templates."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import datetime
from functools import cached_property
from random import choice

from pydantic import JsonValue

from .card_state import Value
from .dice import parse_expression, roll_group


@dataclass(frozen=True)
class MacroContext:
    values: Mapping[str, str]
    live: Mapping[str, JsonValue] = field(default_factory=dict)
    declared: Mapping[str, JsonValue | Value] = field(default_factory=dict)

    @cached_property
    def now(self) -> datetime:
        return datetime.now().astimezone()


def canonical_text(content: object) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(p['text'] for p in content if isinstance(p, dict)
                       and p.get('type') == 'text' and isinstance(p.get('text'), str))
    return ''


def history_values(rows: Iterable[tuple[str, str]]) -> dict[str, str]:
    values = {}
    for role, text in rows:
        if text and role in ('user', 'assistant'):
            values['lastmessage'] = text
            values['lastusermessage' if role == 'user' else 'lastcharmessage'] = text
    return values


@dataclass(frozen=True)
class _Macro:
    name: str
    args: list[list[str | _Macro]]
    start: int
    end: int


_TOKEN = re.compile(r'\{\{|\}\}|::|:')


def _parse(text: str) -> list[str | _Macro]:
    out: list[str | _Macro] = []
    stack: list[tuple[int, list[list[str | _Macro]]]] = []
    end = 0
    for token in _TOKEN.finditer(text):
        target = stack[-1][1][-1] if stack else out
        target.append(text[end:token.start()])
        end = token.end()
        match token[0]:
            case '{{':
                stack.append((token.start(), [[]]))
            case '}}' if stack:
                start, fields = stack.pop()
                header = ''.join(p if isinstance(p, str) else text[p.start:p.end] for p in fields[0]).strip()
                name = '//' if header.startswith('//') else header.casefold()
                args = fields[1:]
                leading = fields[0][0] if fields[0] else ''
                if name not in MACROS and name != 'setvar' and isinstance(leading, str) and (m := re.match(r'\s*(getvar|setvar|roll|random|pick)\s+', leading, re.IGNORECASE)):
                    name = m[1].casefold()
                    args = [[leading[m.end():], *fields[0][1:]], *args]
                (stack[-1][1][-1] if stack else out).append(_Macro(name, args, start, end))
            case '::' if stack:
                stack[-1][1].append([])
            case ':' if stack and len(stack[-1][1]) == 1 and ''.join(
                p for p in target if isinstance(p, str)
            ).strip().casefold() == 'roll':
                stack[-1][1].append([])
            case _:
                target.append(token[0])
    out.append(text[stack[0][0] if stack else end:])
    return out


def _variable(context: MacroContext, args: list[str], index: int) -> str:
    if not args:
        return ''
    key = args[0]
    if key in context.live:
        value = context.live[key]
    elif key == 'stat_data' or key.startswith('stat_data.'):
        value = context.live.get('stat_data', dict(context.live))
        for part in key.split('.')[1:]:
            if isinstance(value, dict) and part in value:
                value = value[part]
            elif isinstance(value, list) and part.isascii() and part.isdecimal() and len(part) <= 9 and int(part) < len(value):
                value = value[int(part)]
            else:
                value = context.declared.get(key)
                break
    else:
        value = context.declared.get(key)
    if value is None:
        return ''
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def _roll(context: MacroContext, args: list[str], index: int) -> str | None:
    if len(args) != 1:
        return None
    try:
        count, sides, modifier = parse_expression(args[0])
    except ValueError:
        return None
    return str(sum(roll_group(count, sides)) + modifier)


_Resolve = Callable[[MacroContext, list[str], int], str | None]
_FIELDS = ('char', 'user', 'persona', 'scenario', 'description', 'personality',
           'lastmessage', 'lastusermessage', 'lastcharmessage')


def _field(name: str) -> _Resolve:
    return lambda context, args, index: context.values.get(name, '')


def _clock(fmt: str) -> _Resolve:
    return lambda context, args, index: context.now.strftime(fmt)


MACROS: dict[str, _Resolve] = {
    **{name: _field(name) for name in _FIELDS},
    'getvar': _variable,
    'get_message_variable': _variable,
    'random': lambda c, args, i: choice(args) if args else '',
    'pick': lambda c, args, i: args[i % len(args)] if args else '',
    'roll': _roll,
    'time': _clock('%H:%M'), 'date': _clock('%B %d, %Y'), 'weekday': _clock('%A'),
    'isotime': _clock('%H:%M:%S'), 'isodate': _clock('%Y-%m-%d'),
}
_VOLATILE = {'get_message_variable', 'getvar', 'random', 'roll', 'time', 'date', 'weekday', 'isotime', 'isodate', *_FIELDS[-3:]}
_SPECIAL = {'//', 'trim'}


_LORE_VARIABLE = re.compile(r'\{\{\s*(?:get_message_variable|getvar)::([^{}]+?)\s*\}\}', re.IGNORECASE)


def reads_lore_variable(text: str) -> bool:
    return _LORE_VARIABLE.search(text) is not None


def render_lore_variables(text: str, context: MacroContext) -> tuple[str, bool]:
    injected = False

    def substitute(match: re.Match[str]) -> str:
        nonlocal injected
        key = match[1].strip()
        injected |= key == 'stat_data'
        return _variable(context, [key], 0)

    return_text = _LORE_VARIABLE.sub(substitute, text)
    return return_text, injected


def _known(part: _Macro) -> bool:
    pending = [part]
    while pending:
        node = pending.pop()
        if node.name in _SPECIAL:
            continue
        if node.name not in MACROS and node.name != 'setvar':
            return False
        pending.extend(p for arg in node.args for p in arg if isinstance(p, _Macro))
    return True


def has_unknown_macros(text: str) -> bool:
    return any(isinstance(p, _Macro) and not _known(p) for p in _parse(text))


def clean_macros(text: str, strip_unknown: bool) -> str:
    return ''.join(p if isinstance(p, str) else text[p.start:p.end] for p in _parse(text)
                   if isinstance(p, str) or (p.name != '//' and (not strip_unknown or _known(p))))


def render_macros(text: str, context: MacroContext, index: int) -> tuple[str, bool]:
    return render_template(text, context, index, {})[:2]


def render_template(text: str, context: MacroContext, index: int, variables: Mapping[str, str]) -> tuple[str, bool, dict[str, str]]:
    """Propagate authored setvar values only within this request, never into persisted MVU state."""
    local = dict(variables)
    volatile = False

    def join(parts: list[str | _Macro], replacements: dict[int, str]) -> str:
        out: list[str] = []
        trim = False
        for part in parts:
            if isinstance(part, str):
                out.append(part.lstrip('\r\n') if trim else part)
                if part.strip('\r\n'):
                    trim = False
            elif part.name == 'trim':
                while out and not out[-1].strip('\r\n'):
                    out.pop()
                if out:
                    out[-1] = out[-1].rstrip('\r\n')
                trim = True
            elif part.name != '//':
                trim = False
                out.append(replacements[part.start] if part.start in replacements else text[part.start:part.end])
        return ''.join(out)

    parts = _parse(text)
    pending = [(part, False) for part in reversed(parts) if isinstance(part, _Macro)]
    replacements: dict[int, str] = {}
    while pending:
        part, expanded = pending.pop()
        resolve = MACROS.get(part.name)
        if resolve is None and part.name != 'setvar':
            continue
        if expanded:
            args = [join(arg, replacements).strip() for arg in part.args]
            if part.name == 'setvar':
                if len(args) == 1:
                    args = args[0].split(maxsplit=1)
                if len(args) == 2 and args[0]:
                    local[args[0]] = args[1]
                    replacements[part.start] = ''
            elif resolve:
                value = local[args[0]] if part.name == 'getvar' and args and args[0] in local else resolve(context, args, index)
                if value is not None:
                    replacements[part.start] = value
                    volatile |= part.name in _VOLATILE
        else:
            pending.append((part, True))
            pending.extend((child, False) for arg in reversed(part.args)
                           for child in reversed(arg) if isinstance(child, _Macro))
    return join(parts, replacements), volatile, local
