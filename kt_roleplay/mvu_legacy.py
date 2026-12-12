"""Parse literal MVU commands as data. Never evaluate a card or model expression."""

import json
import re
from ast import literal_eval
from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass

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
    scalar_target,
    validate_updated_values,
)
from .mvu_patch import apply_json_patch, change_node, json_equal, node_at

_BLOCK = re.compile(r"<UpdateVariable>\s*(.*?)\s*</UpdateVariable>\s*\Z", re.DOTALL)
_ANALYSIS = re.compile(r"\A\s*<Analysis>.*?</Analysis>\s*", re.DOTALL)
_PATCH = re.compile(r"<JSONPatch>\s*(.*?)\s*</JSONPatch>\s*\Z", re.DOTALL)
_PATH_SEGMENT = re.compile(r"([^.[\]]+)((?:\[(?:0|[1-9][0-9]*)\])*)")
_COMMAND = re.compile(r"_\.(set|add|assign|insert|remove|unset)\s*\(")
_SINGLE = re.compile(r"'(?:[^'\\\r\n]|\\['\\nrt])*'")
_JSON = json.JSONDecoder(object_pairs_hook=_json_mapping)
_LIMIT = 32
_FENCE = re.compile(r" {0,3}(`{3,}|~{3,})(.*)$")


def response_span(text: str) -> tuple[int, int] | None:
    """Locate a top-level block, not a quote, indented example or Markdown fence."""
    fence = ""
    start = None
    found = None
    end = 0
    for raw in text.splitlines(keepends=True):
        offset, end = end, end + len(raw)
        line = raw.rstrip("\r\n")
        if start is None:
            match = _FENCE.fullmatch(line)
            if fence:
                if (
                    match
                    and match[1][0] == fence[0]
                    and len(match[1]) >= len(fence)
                    and not match[2].strip()
                ):
                    fence = ""
                continue
            if match:
                fence = match[1]
                continue
            if not re.match(r" {0,3}</?UpdateVariable\b", line):
                continue
            if found is not None or not line.lstrip().startswith("<UpdateVariable>"):
                raise MvuDataError("Expected one complete top-level MVU update")
            start = offset
        if line.rstrip().endswith("</UpdateVariable>"):
            found = (start, end)
            start = None
    if start is not None:
        raise MvuDataError("Unclosed MVU update block")
    return found


def response_block(text: str) -> str | None:
    span = response_span(text)
    return text[span[0] : span[1]].strip() if span else None


# Self-closing UI markers (e.g. <StatusPlaceHolderImpl/>) that cards leave after an
# MVU block; they trigger a status widget and must not reach the chat as literal text.
_UI_MARKER_TAIL = re.compile(
    r"(?:<(?!(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)(?=\s*/>))[\w-]+\s*/>\s*)+\Z",
    re.IGNORECASE,
)


def strip_ui_markers(text: str) -> str:
    """Drop trailing self-closing UI markers from displayed text."""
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


def _literal(text, pos):
    if match := _SINGLE.match(text, pos):
        return literal_eval(match[0]), match.end()
    try:
        return _JSON.raw_decode(text, pos)
    except (ValueError, RecursionError) as exc:
        raise MvuDataError("MVU arguments must be literals") from exc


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
    if not isinstance(rows, list) or len(rows) > _LIMIT:
        raise MvuDataError('Expected a bounded MVU JSON operation array')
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
    if body.lstrip().startswith('['):
        return _json_updates(body)
    result = []
    pos = 0
    while pos < len(body):
        skip = re.compile(r"(?:\s|//[^\n]*(?:\n|$))*").match(body, pos)
        assert skip is not None
        pos = skip.end()
        if pos == len(body):
            break
        match = _COMMAND.match(body, pos)
        if not match or len(result) >= _LIMIT:
            raise MvuDataError("Expected a bounded list of literal MVU commands")
        start, pos, op = pos, match.end(), match[1]
        args, tokens = [], []
        while True:
            pos += len(body[pos:]) - len(body[pos:].lstrip())
            value, end = _literal(body, pos)
            args.append(value)
            tokens.append(body[pos:end])
            pos = end + len(body[end:]) - len(body[end:].lstrip())
            if len(args) > 3:
                raise MvuDataError("Too many MVU command arguments")
            if body[pos : pos + 1] != ",":
                break
            pos += 1
        if body[pos : pos + 1] != ")" or not isinstance(args[0], str):
            raise MvuDataError("Invalid MVU literal command")
        path = _path(args.pop(0))
        counts = {
            "set": (1, 2),
            "add": (1,),
            "assign": (1, 2),
            "insert": (1, 2),
            "remove": (0, 1),
            "unset": (0, 1),
        }
        if len(args) not in counts[op]:
            raise MvuDataError("Invalid MVU command argument count")
        for value in args:
            check_value(value)
        pos += 1
        if body[pos : pos + 1] == ";":
            pos += 1
        comment = re.compile(r"[ \t]*//([^\n]*)").match(body, pos)
        command = {
            "type": op,
            "full_match": body[start:pos].strip(),
            "args": tokens,
            "reason": comment[1].strip() if comment else "",
        }
        result.append(LiteralUpdate(op, path, args, command))
        if comment:
            pos = comment.end()
    if not result:
        raise MvuDataError("MVU update block is empty")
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


MAX_UPDATE_CHARS = 16_384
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
    if not isinstance(rows, list) or not rows:
        return False
    for row in rows:
        if not isinstance(row, dict) or (op := row.get('op')) not in ('test', 'add', 'replace', 'remove'):
            return False
        keys = {'op', 'path'} if op == 'remove' else {'op', 'path', 'value'}
        if row.keys() != keys or not isinstance(row.get('path'), str) or not row['path'].startswith('/'):
            return False
    return True


def apply_literal_update(
    values: dict[str, JsonValue],
    text: str,
    *,
    observe: MvuObserver | None = None,
    command_filter: CommandFilter | None = None,
    create: bool = False,
    schema: SideSchema,
) -> dict[str, JsonValue]:
    if len(text) > MAX_UPDATE_CHARS or not (block := _BLOCK.fullmatch(text.strip())):
        raise MvuDataError("Expected one bounded <UpdateVariable> block")
    body = _ANALYSIS.sub("", block[1], count=1).strip()
    patch = _PATCH.fullmatch(body)
    if patch or _is_bare_json_patch(body):
        if command_filter is not None:
            raise MvuDataError(
                "A command-parsed listener requires literal commands, not JSON Patch"
            )
        patch_text = patch[1] if patch else body
        return apply_json_patch(values, patch_text, _LIMIT, observe=observe, create=create, schema=schema)
    commands = read_update(body)
    tree = deepcopy(values)
    if command_filter is not None:
        tree, keep = command_filter(tree, [item.command for item in commands], text)
        commands = [commands[i] for i in keep]
    for item in commands:
        tree = _apply(tree, item, observe, schema)
    return validate_updated_values(tree)
