"""Read MVU initial variables as data and apply a restricted set of typed changes."""

import json
from collections import Counter
from collections.abc import Callable
from copy import deepcopy
from math import isfinite
from typing import Literal, TypeGuard

import yaml
from pydantic import BaseModel, ConfigDict, Field, JsonValue
from yaml.events import AliasEvent
from yaml.nodes import MappingNode


class MvuDataError(ValueError):
    """A data-only MVU operation or initializer is invalid."""


class MvuInit(BaseModel):
    model_config = ConfigDict(strict=True)
    values: dict[str, JsonValue] = Field(default_factory=dict)
    issues: dict[str, int] = Field(default_factory=dict)
    revision: int = Field(default=0, ge=0)
    history: list[dict[str, JsonValue]] = Field(default_factory=list, max_length=20)
    last_diff: dict | None = None
    last_attempt: dict | None = None
    settled_turn: int | None = None
    attempted_turn: int | None = None
    fork_turn: int | None = None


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
    for event in yaml.parse(text, Loader=_DataLoader):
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
    values = MvuInit.model_validate({"values": raw}).values
    check_value(values)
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
    op: Literal["set", "add"]
    value: JsonValue


def _leaves(node: dict[str, JsonValue], prefix: tuple[str, ...] = ()):
    for key, value in node.items():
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


def scalar_target(tree: dict[str, JsonValue], path: list[str], current: JsonValue,
                  operand: JsonValue) -> tuple[list[str], JsonValue]:
    meta = tree.get('$meta')
    if (is_described_value(current) and not isinstance(operand, (list, dict))
            and not (isinstance(meta, dict) and meta.get('strictSet') is True)):
        return [*path, '0'], current[0]
    return path, current


def _kind(value: JsonValue) -> type:
    return float if type(value) in (int, float) else type(value)


MvuObserver = Callable[[dict[str, JsonValue], list[str], JsonValue, JsonValue], dict[str, JsonValue]]


def apply_changes(values: dict[str, JsonValue], changes: list[MvuChange], *, observe: MvuObserver | None = None) -> dict[str, JsonValue]:
    """Typed writes preserve the existing slot's type; collection edits use the literal or owner interface."""
    from .mvu_patch import change_node, node_at

    tree = deepcopy(values)
    for change in changes:
        check_path(change.path)
        path = change.path
        current = node_at(tree, path)
        value = change.value
        if change.op == 'add':
            path, current = scalar_target(tree, path, current, value)
        if _kind(current) != _kind(value):
            raise MvuDataError('Unknown or incompatible MVU variable')
        if change.op == 'add' and isinstance(current, (int,float)) and isinstance(value, (int,float)) and not isinstance(value,bool):
            value = add_numbers(current, value)
        elif change.op != 'set' or isinstance(current,dict):
            raise MvuDataError('Unsupported typed MVU update')
        tree = change_node(tree,'replace',path,value,observe)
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


_RESERVED = frozenset({'__proto__', 'constructor', 'prototype', '$internal'})


def check_path(parts: list[str]) -> None:
    if not parts or any(not isinstance(key, str) or key in _RESERVED for key in parts):
        raise MvuDataError('Invalid or reserved MVU path')


def check_value(value: JsonValue) -> None:
    if isinstance(value, dict):
        for key, child in value.items():
            check_path([key])
            check_value(child)
    elif isinstance(value, list):
        for child in value:
            check_value(child)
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
