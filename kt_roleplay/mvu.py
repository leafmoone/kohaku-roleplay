"""Read MVU initial variables as data and apply a restricted set of typed changes."""

import json
from collections import Counter
from collections.abc import Callable, Iterator
from copy import deepcopy
from difflib import get_close_matches
from itertools import islice
from math import isfinite
from typing import Literal, NotRequired, Self, TypeGuard

import yaml
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    TypeAdapter,
    model_validator,
)
from typing_extensions import TypedDict
from yaml.events import AliasEvent
from yaml.nodes import MappingNode


class MvuDataError(ValueError):
    """A data-only MVU operation or initializer is invalid."""

    repair_detail: str | None = None


SideSchema = dict[str, dict[str, JsonValue]]
_META_KEYS = {'extensible', 'template', 'strictTemplate', 'strictSet'}


def _schema_path(parts: list[str]) -> str:
    return ''.join('/' + part.replace('~', '~0').replace('/', '~1') for part in parts)


def variable_paths(tree: JsonValue) -> Iterator[str]:
    """Enumerate existing JSON pointers, including object and array targets."""
    if isinstance(tree, (dict, list)):
        for key, value in (tree.items() if isinstance(tree, dict) else enumerate(tree)):
            pointer = _schema_path([str(key)])
            yield pointer
            for suffix in variable_paths(value):
                yield pointer + suffix


def operation_error(exc: MvuDataError, tree: JsonValue, number: int, op: str, path: list[str]) -> MvuDataError:
    """Keep sibling names out of the public receipt; only the repair request needs them."""
    pointer = _schema_path(path) or '/'
    parent = tree
    segment = ''
    for index, segment in enumerate(path):
        if index == len(path) - 1:
            break
        try:
            if isinstance(parent, list):
                parent = parent[array_index(segment, len(parent))]
            elif isinstance(parent, dict) and segment in parent:
                parent = parent[segment]
            else:
                break
        except MvuDataError:
            break
    if isinstance(parent, dict):
        names = json.dumps(list(islice(parent, 20)), ensure_ascii=False)
        context = f'parent object, available keys: {names}' + (' …' if len(parent) > 20 else '')
    elif isinstance(parent, list):
        context = f'parent array, length: {len(parent)}'
    else:
        context = f'parent type: {type(parent).__name__}'
    message = str(exc)
    error = MvuDataError(message if pointer in message else f'{message}: {pointer}')
    if (isinstance(parent, dict) and segment not in parent) or 'unknown' in message.lower():
        nearby = get_close_matches(pointer, variable_paths(tree), n=3, cutoff=0.35)
        if nearby:
            context += '; closest existing paths: ' + json.dumps(nearby, ensure_ascii=False)
    error.repair_detail = f'#{number} {op} {pointer}: {message}; failed segment {segment!r}; {context}'
    return error


def object_target(schema: SideSchema, path: list[str]) -> bool:
    target = schema.get(_schema_path(path), {})
    return isinstance(target.get('template'), dict) or 'extensible' in target


def _extract_meta(value: JsonValue, path: list[str], schema: SideSchema) -> JsonValue:
    if isinstance(value, list):
        return [_extract_meta(child, [*path, str(i)], schema) for i, child in enumerate(value)]
    if not isinstance(value, dict):
        return value
    meta = value.get('$meta')
    if isinstance(meta, dict):
        schema[_schema_path(path)] = {k: v for k, v in meta.items() if k in _META_KEYS}
    return {k: _extract_meta(v, [*path, k], schema) for k, v in value.items() if k != '$meta'}


class UndoValue(TypedDict):
    path: list[str]
    before: NotRequired[JsonValue]
    index: NotRequired[int]


class MvuInit(BaseModel):
    model_config = ConfigDict(strict=True)
    values: dict[str, JsonValue] = Field(default_factory=dict)
    meta_schema: SideSchema = Field(default_factory=dict)
    issues: dict[str, int] = Field(default_factory=dict)
    revision: int = Field(default=0, ge=0)
    history: list[dict[str, JsonValue] | list[UndoValue]] = Field(default_factory=list)
    last_diff: dict | None = None
    last_attempt: dict | None = None
    settled_turn: int | None = None
    attempted_turn: int | None = None
    fork_turn: int | None = None

    @model_validator(mode='after')
    def separate_metadata(self) -> Self:
        # A stored schema identifies modern saves; old snapshots may still contain inline metadata.
        if 'meta_schema' not in self.model_fields_set:
            clean = _extract_meta(self.values, [], self.meta_schema)
            assert isinstance(clean, dict)
            self.values = clean
            for index, old in enumerate(self.history):
                if isinstance(old, dict):
                    snapshot = _extract_meta(old, [], {})
                    assert isinstance(snapshot, dict)
                    self.history[index] = snapshot
            if self.last_diff:
                self.last_diff = {**self.last_diff, 'changes': [
                    {k: _extract_meta(v, [], {}) if k in ('before', 'after') else v for k, v in row.items()}
                    for row in self.last_diff.get('changes', []) if '$meta' not in row.get('path', [])]}
        return self


class _DataLoader(yaml.SafeLoader):
    def construct_mapping(self, node: MappingNode, deep: bool = False) -> dict:
        result = {}
        for key_node, value_node in node.value:
            key = self.construct_object(key_node, deep=deep)
            if not isinstance(key, str) or key in result:
                raise MvuDataError("MVU initial data needs unique string keys")
            result[key] = self.construct_object(value_node, deep=deep)
        return result


def _json_mapping(pairs: list[tuple[str, JsonValue]]) -> dict[str, JsonValue]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise MvuDataError("MVU initial data needs unique string keys")
    return result


def _yaml_data(text: str) -> object:
    for event in yaml.parse(text):
        if isinstance(event, AliasEvent) or getattr(event, "anchor", None) or getattr(event, "tag", None):
            raise MvuDataError("MVU initializer uses non-data YAML syntax")
    return yaml.load(text, Loader=_DataLoader)


def _data(text: str) -> dict[str, JsonValue]:
    if "<%" in text:
        raise MvuDataError("MVU initializer requires static JSON or YAML")
    try:
        raw = json.loads(text, object_pairs_hook=_json_mapping)
    except json.JSONDecodeError:
        raw = _yaml_data(text)
    if not isinstance(raw, dict):
        raise MvuDataError("MVU initializer needs an object")
    values = TypeAdapter(dict[str, JsonValue]).validate_python(raw, strict=True)
    _check_tree(values, allow_meta=True)
    return validate_updated_values(values)


def _overlay(base: dict[str, JsonValue], more: dict[str, JsonValue]) -> dict[str, JsonValue]:
    merged = dict(base)
    for key, value in more.items():
        previous = merged.get(key)
        merged[key] = _overlay(previous, value) if isinstance(previous, dict) and isinstance(value, dict) else value
    return merged


def is_initializer(*labels: object) -> bool:
    return any(isinstance(label, str) and "[initvar]" in label.casefold() for label in labels)


def inspect_initializers(book: dict[str, object] | None) -> MvuInit | None:
    entries = book.get("entries", []) if book else []
    if isinstance(entries, dict):
        entries = list(entries.values())
    if not isinstance(entries, list):
        return None
    values: dict[str, JsonValue] = {}
    issues: Counter[str] = Counter()
    detected = False
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        if not is_initializer(entry.get("comment"), entry.get("name")):
            continue
        # MVU initializers are identified by their marker, not by lore activation.
        detected = True
        content = entry.get("content")
        try:
            if not isinstance(content, str):
                raise MvuDataError("MVU initializer has no text")
            merged = _overlay(values, _data(content))
        except (ValueError, yaml.YAMLError, RecursionError):
            issues["invalid_initializer"] += 1
            continue
        values = merged
    return MvuInit(values=values, issues=dict(issues)) if detected else None


class MvuChange(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    path: list[str] = Field(min_length=1)
    op: Literal['set', 'add', 'assign', 'remove']
    value: JsonValue = None

    @model_validator(mode='after')
    def require_operand(self) -> Self:
        if self.op != 'remove' and 'value' not in self.model_fields_set:
            raise ValueError('MVU set, add and assign require a value')
        return self


def _leaves(node: dict[str, JsonValue], prefix: tuple[str, ...] = ()):
    for key, value in node.items():
        if key == '$meta':
            continue
        path = (*prefix, key)
        if isinstance(value, dict):
            yield from _leaves(value, path)
        else:
            yield {"id": json.dumps(path, ensure_ascii=False), "label": " / ".join(path)}, value


def public_options(values: dict[str, JsonValue]) -> list[dict[str, str]]:
    return [option for option, _ in _leaves(values)]


def public_values(values: dict[str, JsonValue], selections: list[str]) -> list[dict[str, JsonValue]]:
    chosen = set(selections)
    return [{**option, "value": value} for option, value in _leaves(values) if option["id"] in chosen]


def public_tree(values: dict[str, JsonValue], selections: list[str]) -> dict[str, JsonValue]:
    tree = {}
    for row in public_values(values, selections):
        identity = row['id']
        assert isinstance(identity, str)
        *prefix, key = json.loads(identity)
        parent = tree
        for part in prefix:
            parent = parent.setdefault(part, {})
        parent[key] = row['value']
    return tree


def is_described_value(value: JsonValue) -> TypeGuard[list[JsonValue]]:
    return (isinstance(value, list) and len(value) == 2 and isinstance(value[1], str)
            and not isinstance(value[0], (dict, list)))


def scalar_target(schema: SideSchema, path: list[str], current: JsonValue,
                  operand: JsonValue) -> tuple[list[str], JsonValue]:
    meta = schema.get(_schema_path(path[:-1]), {})
    if (is_described_value(current) and not isinstance(operand, (list, dict))
            and meta.get('strictSet', schema.get('', {}).get('strictSet')) is not True):
        return [*path, '0'], current[0]
    return path, current


def _kind(value: JsonValue) -> type:
    return float if type(value) in (int, float) else type(value)


MvuObserver = Callable[[dict[str, JsonValue], list[str], JsonValue, JsonValue], dict[str, JsonValue]]


def apply_changes(values: dict[str, JsonValue], changes: list[MvuChange], *, schema: SideSchema, observe: MvuObserver | None = None) -> dict[str, JsonValue]:
    """Apply a typed batch to an isolated candidate; never partially commit a failed operation."""
    from .mvu_patch import change_node, node_at

    tree = deepcopy(values)
    for number, change in enumerate(changes, 1):
        path, value = change.path, change.value
        try:
            check_path(path)
            parent = node_at(tree, path[:-1])
            if change.op == 'remove':
                tree = change_node(tree, 'remove', path, None, observe, schema=schema)
                continue
            if change.op == 'assign' or (change.op == 'set' and isinstance(parent, dict) and path[-1] not in parent):
                tree = change_node(tree, 'add', path, value, observe, schema=schema)
                continue
            current = node_at(tree, path)
            path, current = scalar_target(schema, path, current, value)
            if _kind(current) != _kind(value) and not (change.op == 'set' and object_target(schema, path)):
                raise MvuDataError('Unknown or incompatible MVU variable')
            if change.op == 'add' and isinstance(current, (int,float)) and isinstance(value, (int,float)) and not isinstance(value,bool):
                value = add_numbers(current, value)
            elif change.op != 'set':
                raise MvuDataError('Unsupported typed MVU update')
            tree = change_node(tree, 'replace', path, value, observe, schema=schema)
        except MvuDataError as exc:
            raise operation_error(exc, tree, number, change.op, change.path) from exc
    return validate_updated_values(tree)


def array_index(token: str, length: int, *, inserting: bool = False) -> int:
    if inserting and token == "-":
        return length
    if (not token or len(token) > len(str(length)) or (len(token) > 1 and token[0] == "0")
            or not token.isascii() or not token.isdecimal()):
        raise MvuDataError("Invalid MVU array index")
    index = int(token)
    if index >= length + int(inserting):
        raise MvuDataError("MVU array index out of bounds")
    return index


def add_numbers(current, delta):
    try:
        value = current + delta
    except OverflowError as exc:
        raise MvuDataError('MVU addition exceeds the finite number range') from exc
    check_value(value)
    return value


_RESERVED = frozenset({'__proto__', 'constructor', 'prototype', '$internal', '$meta'})


def check_path(parts: list[str]) -> None:
    if not parts or any(not isinstance(key, str) or key in _RESERVED for key in parts):
        raise MvuDataError('Invalid or reserved MVU path')


def check_value(value: JsonValue) -> None:
    _check_tree(value, allow_meta=False)


def _check_tree(value: JsonValue, *, allow_meta: bool) -> None:
    if isinstance(value, dict):
        for key, child in value.items():
            if not (allow_meta and key == '$meta'):
                check_path([key])
            _check_tree(child, allow_meta=allow_meta)
    elif isinstance(value, list):
        for child in value:
            _check_tree(child, allow_meta=allow_meta)
    elif isinstance(value, float) and not isfinite(value):
        raise MvuDataError('MVU numbers must be finite')


def existing_key(parent: JsonValue, token: str) -> str | int:
    if isinstance(parent, list):
        return array_index(token, len(parent))
    if isinstance(parent, dict) and token in parent:
        return token
    raise MvuDataError("Unknown MVU variable path")


def validate_updated_values(values: dict[str, JsonValue]) -> dict[str, JsonValue]:
    json.dumps(values, ensure_ascii=False, allow_nan=False).encode("utf-8")
    return values
