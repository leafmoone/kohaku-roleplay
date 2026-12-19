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
_LOCAL = re.compile(r'\.([^\W\d_](?:[\w-]*[^\W_])?)')
_ASSIGN = re.compile(r'\s*' + _LOCAL.pattern + r'\s*=(?!=)\s*')
_FALSE = {'', '0', 'false', 'off', 'no'}


def _condition(part: _Macro) -> _Macro | None:
    """Compile only authored operands. Never interpret a rendered value as a macro."""
    if len(part.args) != 1:
        return None
    pieces = [p.strip() if isinstance(p, str) else p for p in part.args[0]]
    invert = bool(pieces and isinstance(pieces[0], str) and pieces[0].startswith('!'))
    if invert:
        pieces[0] = str(pieces[0])[1:].lstrip()
    pieces = [p for p in pieces if p]
    if len(pieces) != 1:
        return None
    test = pieces[0]
    if isinstance(test, str):
        if _LOCAL.fullmatch(test) or test.casefold() in MACROS:
            test = _Macro(test if test.startswith('.') else test.casefold(), [], part.start, part.end)
        elif test.casefold() not in _FALSE | {'true', '1', 'on', 'yes'}:
            return None
    elif not _known(test):
        return None
    return _Macro('!if' if invert else 'if', [[test], []], part.start, part.end)


def _scopes(parts: list[str | _Macro]) -> list[str | _Macro] | None:
    """Pair sibling condition tags before cleanup so branches cannot become unconditional."""
    out: list[str | _Macro] = []
    stack: list[_Macro] = []
    for part in parts:
        if isinstance(part, _Macro) and part.name in ('if', 'else', '/if'):
            if part.name == 'if':
                branch = _condition(part)
                if branch is None:
                    break
                stack.append(branch)
                continue
            if not stack or part.args:
                break
            if part.name == 'else':
                if len(stack[-1].args) == 3:
                    break
                stack[-1].args.append([])
                continue
            branch = stack.pop()
            part = _Macro(branch.name, branch.args, branch.start, part.end)
        (stack[-1].args[-1] if stack else out).append(part)
    else:
        if not stack:
            return out
    return None


def _parse(text: str) -> list[str | _Macro]:
    out: list[str | _Macro] = []
    if '{{' not in text:
        return [text]
    invalid: list[str | _Macro] = [_Macro('invalid conditional', [], 0, len(text))]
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
                if _LOCAL.fullmatch(header):
                    name = header
                elif isinstance(leading, str) and (m := _ASSIGN.match(leading)) and not args:
                    name = 'setvar'
                    args = [[m[1]], [leading[m.end():], *fields[0][1:]]]
                elif name not in MACROS and name not in ('setvar', 'if') and isinstance(leading, str) and (
                    m := re.match(r'\s*(getvar|setvar|roll|random|pick|if)\s+', leading, re.IGNORECASE)
                ):
                    name = m[1].casefold()
                    args = [[leading[m.end():], *fields[0][1:]], *args]
                # A conditional may also be scoped inside an assignment or macro argument.
                for i, arg in enumerate(args):
                    if any(isinstance(p, _Macro) for p in arg):
                        scoped = _scopes(arg)
                        if scoped is None:
                            return invalid
                        args[i] = scoped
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
    # Preserve malformed source for full imports, but never run either branch.
    return _scopes(out) or invalid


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


def _is_branch(part: _Macro) -> bool:
    return part.name in ('if', '!if') and len(part.args) in (2, 3)


def _known(part: _Macro) -> bool:
    pending = [part]
    while pending:
        node = pending.pop()
        if node.name in _SPECIAL or (_LOCAL.fullmatch(node.name) and not node.args):
            continue
        if node.name not in MACROS and node.name != 'setvar' and not _is_branch(node):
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
    return render_with_notes(text, context, index, variables)[:3]


def render_with_notes(text: str, context: MacroContext, index: int, variables: Mapping[str, str]) -> tuple[str, bool, dict[str, str], list[str]]:
    """Share assignments only inside this request, never with persisted MVU state."""
    local = dict(variables)
    notes: list[str] = []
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
    # Stage 0 schedules arguments, -1 consumes them, 1/2 consumes the chosen branch.
    pending = [(part, 0) for part in reversed(parts) if isinstance(part, _Macro)]
    replacements: dict[int, str] = {}
    while pending:
        part, stage = pending.pop()
        if part.name == 'invalid conditional':
            notes.append('Invalid or unsupported conditional; block omitted.')
            replacements[part.start] = ''
            continue
        if not part.args and (match := _LOCAL.fullmatch(part.name)):
            key = match[1]
            if key not in local:
                notes.append(f'Undefined preset variable: .{key}')
            replacements[part.start] = local.get(key, '')
            continue
        if _is_branch(part):
            if stage > 0:
                replacements[part.start] = join(part.args[stage], replacements).strip()
                continue
            if stage == 0:
                pending.append((part, -1))
                children = part.args[0]
            else:
                truth = join(part.args[0], replacements).strip().casefold() not in _FALSE
                selected = 1 if truth != (part.name == '!if') else 2
                if selected == len(part.args):
                    replacements[part.start] = ''
                    continue
                pending.append((part, selected))
                children = part.args[selected]
            pending.extend((child, 0) for child in reversed(children) if isinstance(child, _Macro))
            continue
        resolve = MACROS.get(part.name)
        if resolve is None and part.name != 'setvar':
            continue
        if stage:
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
            pending.append((part, -1))
            pending.extend((child, 0) for arg in reversed(part.args)
                           for child in reversed(arg) if isinstance(child, _Macro))
    return join(parts, replacements), volatile, local, notes
