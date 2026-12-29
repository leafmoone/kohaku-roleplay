"""Parse literal MVU commands as data. Never evaluate a card or model expression."""

import json
import re
from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass
from math import isfinite

from pydantic import JsonValue

from .mvu import (
    MvuChange,
    MvuDataError,
    MvuObserver,
    SideSchema,
    _json_mapping,
    apply_changes,
    check_path,
    check_value,
    operation_error,
    scalar_target,
    validate_updated_values,
)
from .mvu_patch import (
    apply_json_patch,
    change_node,
    is_patch_command,
    json_equal,
    node_at,
)

_BLOCK = re.compile(r"<UpdateVariable>\s*(.*?)\s*</UpdateVariable>\s*\Z", re.DOTALL | re.IGNORECASE)
_UPDATE_TAG = re.compile(r'</?UpdateVariable>', re.IGNORECASE)
_ANALYSIS = re.compile(r"\A\s*<Analysis>.*?</Analysis>\s*", re.DOTALL)
_PATCH = re.compile(r"<JSONPatch>\s*(.*?)\s*</JSONPatch>\s*\Z", re.DOTALL)
_PATH_SEGMENT = re.compile(r"([^.[\]]+)((?:\[(?:0|[1-9][0-9]*)\])*)")
_COMMAND = re.compile(r"_\.(set|add|assign|insert|remove|unset)\s*\(")
_PATCH_FENCE = re.compile(r"```(?:json)?[ \t]*\r?\n(.*?)\r?\n[ \t]*```", re.IGNORECASE | re.DOTALL)
_SPACE = re.compile(r"\s+|//[^\r\n\u2028\u2029]*")
_REASON = re.compile(r"[ \t]*//([^\r\n\u2028\u2029]*)")
_NUMBER = re.compile(r"-?(?:(?:0|[1-9][0-9]*)(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?(?![\w$.])")
_ESCAPES = {"'": "'", '"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t", "v": "\v"}
_MAX_DEPTH = 64
_JSON = json.JSONDecoder(object_pairs_hook=_json_mapping)
_FENCE = re.compile(r" {0,3}(`{3,}|~{3,})(.*)$")


def _response(text: str) -> tuple[tuple[int, int] | None, bool]:
    """Recognize a single update, optionally wrapped in its own XML/text fence."""
    if not _UPDATE_TAG.search(text):
        return None, False
    fence = ''
    wrapper = start = found = None
    end = 0
    for raw in text.splitlines(keepends=True):
        offset, end = end, end + len(raw)
        line = raw.rstrip('\r\n')
        mark = _FENCE.fullmatch(line)
        if fence and mark and mark[1].startswith(fence) and not mark[2].strip():
            if wrapper is not None and found and found[0] == wrapper:
                found = wrapper, end
            fence, wrapper = '', None
            continue
        if start is None and mark and not fence:
            fence = mark[1]
            wrapper = offset if mark[2].strip().lower() in ('xml', 'txt', 'text') else None
            continue
        if start is None:
            if fence and wrapper is None:
                continue
            if wrapper is not None and line.strip() and not line.lstrip().lower().startswith('<updatevariable>'):
                wrapper = None
                continue
            if line.startswith(('    ', '\t')) or line.lstrip().startswith('>'):
                continue
        for tag in _UPDATE_TAG.finditer(line):
            if start is None and line[:tag.start()].count('`') % 2:
                continue
            if tag[0].startswith('</'):
                if start is None:
                    raise MvuDataError('Unmatched MVU closing tag')
                trailing = line[tag.end():]
                if strip_ui_markers(trailing).strip():
                    raise MvuDataError('Unexpected text after MVU update')
                found = start, end if not trailing.strip() else offset + tag.end()
                start = None
            else:
                if start is not None or found is not None:
                    raise MvuDataError('Expected one complete top-level MVU update')
                start = wrapper if wrapper is not None else offset + tag.start()
    if start is not None:
        return (start, len(text)), True
    return found, False


def truncated_span(text: str) -> tuple[int, int] | None:
    span, truncated = _response(text)
    return span if truncated else None


def response_span(text: str) -> tuple[int, int] | None:
    span, truncated = _response(text)
    if truncated:
        raise MvuDataError('Unclosed MVU update block')
    return span


def response_block(text: str) -> str | None:
    span = response_span(text)
    if not span:
        return None
    block = text[span[0]:span[1]]
    return block[block.index('<'):block.rindex('>') + 1]


# Self-closing UI markers (e.g. <StatusPlaceHolderImpl/>) that cards leave after an
# MVU block; they trigger a status widget and must not reach the chat as literal text.
_UI_MARKER_TAIL = re.compile(
    r"(?:<(?!(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)(?=\s*/>))[\w-]+\s*/>\s*"
    r"|<(?P<marker>[\w-]*placeholder[\w-]*)\s*>\s*</(?P=marker)>\s*"
    r"|(?:^|\n)[ \t]*<[\w-]*placeholder[\w-]*\s*>\s*)+\Z",
    re.IGNORECASE,
)


def strip_ui_markers(text: str) -> str:
    """Drop trailing self-closing and empty placeholder markers, not ordinary HTML."""
    match = _UI_MARKER_TAIL.search(text)
    return text[:match.start()].rstrip() if match else text


# An opening block may be followed by a trailing UI marker (e.g. <StatusPlaceHolderImpl/>);
# tolerate it so the block still seeds the variables and the marker never reaches the chat.
_OPENING_BLOCK = re.compile(r"(<UpdateVariable>.*?</UpdateVariable>)((?:\s*<[\w-]+\s*/>)*)\s*\Z", re.DOTALL)


def split_opening(text: str) -> tuple[str, str | None]:
    # Legacy greetings may put the marker directly after prose on the same line.
    start = text.find("<UpdateVariable>")
    if start < 0:
        return text, None
    match = _OPENING_BLOCK.match(text[start:])
    if not match:
        return text, None
    return text[:start].rstrip() + strip_ui_markers(match[2]), match[1]


@dataclass(frozen=True)
class LiteralUpdate:
    op: str
    path: list[str]
    args: list[JsonValue]
    command: dict


def _error(text: str, pos: int, reason: str) -> MvuDataError:
    line, start = 1, 0
    for newline in re.finditer(r"\r\n?|[\n\u2028\u2029]", text[:pos]):
        line += 1
        start = newline.end()
    return MvuDataError(f"{reason} at line {line}, column {pos - start + 1}")


def _skip(text: str, pos: int) -> int:
    while pos < len(text):
        if match := _SPACE.match(text, pos):
            pos = match.end()
        elif text.startswith('/*', pos):
            end = text.find('*/', pos + 2)
            if end < 0:
                raise _error(text, pos, 'Unclosed MVU block comment')
            pos = end + 2
        else:
            break
    return pos


def _hex_escape(text: str, pos: int, size: int) -> int:
    digits = text[pos:pos + size]
    if len(digits) != size or not re.fullmatch('[0-9a-fA-F]+', digits):
        raise _error(text, pos, 'Invalid MVU hexadecimal escape')
    return int(digits, 16)


def _string(text: str, pos: int) -> tuple[str, int]:
    quote = text[pos]
    parts: list[str] = []
    pos += 1
    while pos < len(text):
        char = text[pos]
        if char == quote:
            return ''.join(parts), pos + 1
        if char < ' ' or '\ud800' <= char <= '\udfff':
            raise _error(text, pos, 'Invalid MVU string character')
        pos += 1
        if char != '\\':
            parts.append(char)
            continue
        escape = text[pos:pos + 1]
        if escape in _ESCAPES:
            parts.append(_ESCAPES[escape])
            pos += 1
            continue
        if escape not in ('x', 'u'):
            raise _error(text, pos, 'Invalid MVU string escape')
        size = 2 if escape == 'x' else 4
        code = _hex_escape(text, pos + 1, size)
        pos += size + 1
        if 0xD800 <= code <= 0xDBFF and text.startswith('\\u', pos):
            low = _hex_escape(text, pos + 2, 4)
            if 0xDC00 <= low <= 0xDFFF:
                code = 0x10000 + ((code - 0xD800) << 10) + low - 0xDC00
                pos += 6
        if 0xD800 <= code <= 0xDFFF:
            raise _error(text, pos - 6, 'Unpaired MVU surrogate')
        parts.append(chr(code))
    raise _error(text, pos, 'Unclosed MVU string')


def _object_key(text: str, pos: int) -> tuple[str, int]:
    if pos < len(text) and text[pos] in "'\"":
        return _string(text, pos)
    if pos == len(text) or not (text[pos].isidentifier() or text[pos] == '$'):
        raise _error(text, pos, 'Expected an MVU object key')
    start = pos
    pos += 1
    while pos < len(text) and (text[pos] in '$\u200c\u200d' or ('_' + text[pos]).isidentifier()):
        pos += 1
    return text[start:pos], pos


def _literal(text: str, pos: int) -> tuple[JsonValue, int]:
    def parse(index: int, depth: int) -> tuple[JsonValue, int]:
        char = text[index:index + 1]
        if char in ("'", '"'):
            return _string(text, index)
        if char in ('{', '['):
            if depth >= _MAX_DEPTH:
                raise _error(text, index, 'MVU literal nesting exceeds 64 levels')
            close = '}' if char == '{' else ']'
            pairs: list[tuple[str, JsonValue]] = []
            items: list[JsonValue] = []
            cursor = _skip(text, index + 1)
            while not text.startswith(close, cursor):
                if char == '{':
                    key, cursor = _object_key(text, cursor)
                    cursor = _skip(text, cursor)
                    if not text.startswith(':', cursor):
                        raise _error(text, cursor, "Expected ':' after MVU object key")
                    value, cursor = parse(_skip(text, cursor + 1), depth + 1)
                    pairs.append((key, value))
                else:
                    value, cursor = parse(cursor, depth + 1)
                    items.append(value)
                cursor = _skip(text, cursor)
                if text.startswith(close, cursor):
                    break
                if not text.startswith(',', cursor):
                    raise _error(text, cursor, f"Expected ',' or '{close}' in MVU literal")
                cursor = _skip(text, cursor + 1)
            if char == '[':
                return items, cursor + 1
            try:
                return _json_mapping(pairs), cursor + 1
            except MvuDataError as exc:
                raise _error(text, index, 'Duplicate MVU object key') from exc
        for word, constant in (('true', True), ('false', False), ('null', None)):
            if text.startswith(word, index):
                return constant, index + len(word)
        if match := _NUMBER.match(text, index):
            token = match[0]
            try:
                number = float(token) if any(c in token for c in '.eE') else int(token)
            except ValueError as exc:
                raise _error(text, index, 'Invalid MVU decimal number') from exc
            if isinstance(number, float) and not isfinite(number):
                raise _error(text, index, 'MVU numbers must be finite')
            return number, match.end()
        raise _error(text, index, 'Expected an MVU data literal')

    return parse(pos, 0)


def _path(path: str) -> list[str]:
    if path == "":
        return []
    parts = []
    for part in path.split("."):
        match = _PATH_SEGMENT.fullmatch(part)
        if not match:
            raise MvuDataError("Invalid MVU literal path")
        parts.append(match[1])
        parts.extend(re.findall(r"\[([0-9]+)\]", match[2]))
    check_path(parts)
    return parts


def parse_mvu_path(raw: object) -> list[str]:
    if isinstance(raw, list) and all(isinstance(segment, str) for segment in raw):
        path = list(raw)
    elif isinstance(raw, str) and raw.startswith('/'):
        if re.search(r'~(?![01])', raw):
            raise MvuDataError('Invalid MVU JSON Pointer escape')
        path = [part.replace('~1', '/').replace('~0', '~') for part in raw[1:].split('/')]
    elif isinstance(raw, str):
        path = _path(raw)
    else:
        raise MvuDataError('Expected an MVU path array, dotted name, or JSON Pointer')
    check_path(path)
    return path


def _json_updates(body: str) -> list[LiteralUpdate]:
    try:
        rows = _JSON.decode(body)
    except (ValueError, RecursionError) as exc:
        raise MvuDataError('Invalid MVU JSON operation array') from exc
    if not isinstance(rows, list):
        raise MvuDataError('Expected an MVU JSON operation array')
    result = []
    for row in rows:
        if not isinstance(row, dict) or (op := row.get('op')) not in ('set', 'replace', 'add', 'insert', 'remove'):
            raise MvuDataError('Unknown MVU JSON operation')
        path = parse_mvu_path(row.get('path'))
        if op != 'remove' and 'value' not in row:
            raise MvuDataError(f'MVU {op} requires a value')
        values = [] if op == 'remove' else [row['value']]
        for value in values:
            check_value(value)
        command = {'type': op, 'full_match': json.dumps(row, ensure_ascii=False),
                   'args': [json.dumps(arg, ensure_ascii=False) for arg in [row['path'], *values]], 'reason': ''}
        result.append(LiteralUpdate(op, path, values, command))
    return result


def read_update(body: str) -> list[LiteralUpdate]:
    pos = _skip(body, 0)
    if body.startswith('[', pos):
        return _json_updates(body)
    result = []
    while pos < len(body):
        match = _COMMAND.match(body, pos)
        if not match:
            raise _error(body, pos, 'Expected a literal MVU command')
        start, pos, op = pos, _skip(body, match.end()), match[1]
        args: list[JsonValue] = []
        tokens: list[str] = []
        while not body.startswith(')', pos):
            if len(args) == 3:
                raise _error(body, pos, 'Too many MVU command arguments')
            value, end = _literal(body, pos)
            args.append(value)
            tokens.append(body[pos:end])
            pos = _skip(body, end)
            if not body.startswith(',', pos):
                break
            pos = _skip(body, pos + 1)
        if not body.startswith(')', pos) or not args or not isinstance(args[0], str):
            raise _error(body, pos, 'Invalid MVU literal command')
        try:
            path = _path(args[0])
            args = args[1:]
            for value in args:
                check_value(value)
        except MvuDataError as exc:
            raise _error(body, start, str(exc)) from exc
        counts = {
            "set": (1, 2),
            "add": (1,),
            "assign": (1, 2),
            "insert": (1, 2),
            "remove": (0, 1),
            "unset": (0, 1),
        }
        if len(args) not in counts[op]:
            raise _error(body, pos, 'Invalid MVU command argument count')
        pos += 1
        if body[pos : pos + 1] == ";":
            pos += 1
        comment = _REASON.match(body, pos)
        command = {
            "type": op,
            "full_match": body[start:pos].strip(),
            "args": tokens,
            "reason": comment[1].strip() if comment else "",
        }
        result.append(LiteralUpdate(op, path, args, command))
        pos = _skip(body, comment.end() if comment else pos)
    if not result:
        raise _error(body, pos, 'MVU update block is empty')
    return result


def _apply(tree, item, observe, schema):
    op, path, args = item.op, item.path, item.args
    if op == 'replace':
        return change_node(tree, 'replace', path, args[0], observe, schema=schema)
    if op in ("unset", "remove") and not args:
        return change_node(tree, "remove", path, None, observe, schema=schema)
    if op == "set":
        check_path(path)
        parent = node_at(tree, path[:-1])
        if isinstance(parent, dict) and path[-1] not in parent:
            if len(args) == 2:
                raise MvuDataError("Expected MVU value is absent")
            return change_node(tree, "add", path, args[-1], observe, schema=schema)
    current = node_at(tree, path)
    if op == 'set':
        path, current = scalar_target(schema, path, current, args[-1])
        if len(args) == 2 and not json_equal(current, args[0]):
            raise MvuDataError("MVU update has a stale expected value")
        return change_node(tree, "replace", path, args[-1], observe, schema=schema)
    if op == "add":
        change = MvuChange(op='add', path=path, value=args[0])
        return apply_changes(tree, [change], observe=observe, schema=schema)
    if not isinstance(current, (list, dict)):
        raise MvuDataError("Expected an MVU array or object")
    if op in ("assign", "insert") and len(args) == 1:
        if isinstance(current, list):
            return change_node(tree, "add", [*path, "-"], args[0], observe, schema=schema)
        if not isinstance(args[0], dict):
            raise MvuDataError("Object merge requires an object")
        for key, value in args[0].items():
            tree = change_node(tree, "add", [*path, key], value, observe, schema=schema)
        return tree
    key = args[0]
    if isinstance(current, dict):
        if not isinstance(key, str):
            raise MvuDataError("An object key must be a string")
    elif type(key) is int:
        if key < 0:
            raise MvuDataError("An array index cannot be negative")
        key = str(key)
    elif op in ("unset", "remove"):
        index = next((i for i, v in enumerate(current) if json_equal(v, key)), None)
        if index is None:
            raise MvuDataError("Array element not found")
        key = str(index)
    else:
        raise MvuDataError("Array position must be an integer")
    if op in ("unset", "remove"):
        return change_node(tree, "remove", [*path, key], None, observe, schema=schema)
    return change_node(tree, "add", [*path, key], args[-1], observe, schema=schema)


CommandFilter = Callable[[dict, list[dict], str], tuple[dict, list[int]]]


def _is_bare_json_patch(body: str) -> bool:
    """Distinguish JSON Pointer patches from legacy MVU arrays with numeric add."""
    if not body.lstrip().startswith('['):
        return False
    try:
        rows = _JSON.decode(body)
    except (ValueError, RecursionError):
        # The legacy array parser reports malformed JSON to the caller.
        return False
    return isinstance(rows, list) and bool(rows) and all(is_patch_command(row) for row in rows)


def apply_literal_update(
    values: dict[str, JsonValue],
    text: str,
    *,
    observe: MvuObserver | None = None,
    command_filter: CommandFilter | None = None,
    create: bool = False,
    schema: SideSchema,
) -> dict[str, JsonValue]:
    if not (block := _BLOCK.fullmatch(text.strip())):
        raise MvuDataError("Expected one <UpdateVariable> block")
    body = _ANALYSIS.sub("", block[1], count=1).strip()
    patch = _PATCH.fullmatch(body)
    if patch or _is_bare_json_patch(body):
        if command_filter is not None:
            raise MvuDataError(
                "A command-parsed listener requires literal commands, not JSON Patch"
            )
        patch_text = patch[1] if patch else body
        if patch and (fence := _PATCH_FENCE.fullmatch(patch_text)):
            patch_text = fence[1]
        return apply_json_patch(values, patch_text, observe=observe, create=create, schema=schema)
    commands = read_update(body)
    tree = deepcopy(values)
    indices = range(len(commands))
    if command_filter is not None:
        tree, indices = command_filter(tree, [item.command for item in commands], text)
    for index in indices:
        item = commands[index]
        try:
            tree = _apply(tree, item, observe, schema)
        except MvuDataError as exc:
            path = item.path
            if item.op in ('assign', 'insert') and len(item.args) == 2 and isinstance(item.args[0], (str, int)):
                path = [*path, str(item.args[0])]
            raise operation_error(exc, tree, index + 1, item.op, path) from exc
    return validate_updated_values(tree)
