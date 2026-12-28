"""Apply ordered JSON Patch operations to an isolated, data-only MVU tree."""

import json
import re
from copy import deepcopy

from pydantic import JsonValue

from .mvu import (
    MvuDataError,
    MvuObserver,
    SideSchema,
    _json_mapping,
    _kind,
    _overlay,
    _schema_path,
    add_numbers,
    array_index,
    check_path,
    check_value,
    existing_key,
    object_target,
    operation_error,
    scalar_target,
    validate_updated_values,
)


def json_equal(left: JsonValue, right: JsonValue) -> bool:
    if _kind(left) is not _kind(right):
        return False
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(
            json_equal(v, right[k]) for k, v in left.items()
        )
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(
            json_equal(a, b) for a, b in zip(left, right)
        )
    return left == right


def node_at(tree, path):
    for part in path:
        tree = tree[existing_key(tree, part)]
    return tree


def _ensure_parent(tree, path: list[str]):
    for part in path:
        if isinstance(tree, dict):
            tree = tree.setdefault(part, {})
        else:
            tree = tree[existing_key(tree, part)]
    return tree


def change_node(tree, op, path, value, observe, create=False, *, schema: SideSchema):
    """Mutate only the caller's isolated candidate; deliver structural changes to listeners.

    ``create`` lets a ``replace`` establish a missing key, which is how an
    opening block seeds an otherwise empty variable tree.
    """
    check_path(path)
    check_value(value)
    resolve_parent = _ensure_parent if create and op in ('add', 'replace') else node_at
    parent = resolve_parent(tree, path[:-1])
    token = path[-1]
    if isinstance(parent, list):
        index = array_index(token, len(parent), inserting=op == "add")
        if op in ("add", "remove"):
            old = deepcopy(parent) if observe else None
            if op == "add":
                parent.insert(index, deepcopy(value))
            else:
                parent.pop(index)
            return observe(tree, path[:-1], old, parent) if observe else tree
        key = index
    elif isinstance(parent, dict):
        key = token
        meta = schema.get(_schema_path(path[:-1]), {})
        if op in ('add', 'replace'):
            if key not in parent and meta.get('extensible') is False:
                raise MvuDataError('MVU object is not extensible')
            template = meta.get('template')
            if isinstance(value, dict) and isinstance(template, dict):
                value = _overlay(template, value)
                check_value(value)
        if op != "add" and key not in parent and not (create and op == "replace"):
            raise MvuDataError("Unknown MVU variable path")
    else:
        raise MvuDataError("MVU path parent is not a collection")
    old = parent.get(key) if isinstance(parent, dict) else parent[key]
    if op == "test":
        if not json_equal(old, value):
            raise MvuDataError("MVU test does not match current value")
        return tree
    if op == "remove":
        del parent[key]
    elif op in ("replace", "add"):
        if value is not None and not isinstance(value, dict) and object_target(schema, path):
            reason = f'Expected an object for {_schema_path(path)}'
            if isinstance(value, str):
                reason += ", not string '{}' (use {} instead)" if value == '{}' else ', not a string (use an object literal)'
            raise MvuDataError(reason)
        parent[key] = deepcopy(value)
    else:
        raise MvuDataError("Unsupported MVU operation")
    return observe(tree, path, old, value) if observe else tree


def is_patch_command(command: object) -> bool:
    if not isinstance(command, dict) or command.get('op') not in ('test', 'add', 'replace', 'remove', 'delta', 'insert'):
        return False
    keys = {'op', 'path'} if command['op'] == 'remove' else {'op', 'path', 'value'}
    return command.keys() == keys and isinstance(command['path'], str) and command['path'].startswith('/')


def apply_json_patch(
    values: dict[str, JsonValue],
    text: str,
    *,
    observe: MvuObserver | None = None,
    create: bool = False,
    schema: SideSchema,
) -> dict[str, JsonValue]:
    try:
        commands = json.loads(text, object_pairs_hook=_json_mapping)
    except (ValueError, RecursionError) as exc:
        raise MvuDataError("Invalid MVU JSON Patch array") from exc
    if not isinstance(commands, list) or not commands:
        raise MvuDataError("Expected a nonempty MVU JSON Patch array")
    tree = deepcopy(values)
    for number, command in enumerate(commands, 1):
        if not isinstance(command, dict):
            raise MvuDataError("Expected an MVU JSON Patch operation")
        if not is_patch_command(command) or re.search(r'~(?![01])', command['path']):
            raise MvuDataError(f'Invalid MVU JSON Patch operation or JSON Pointer at #{number}')
        op, ptr = command['op'], command['path']
        path = [part.replace('~1', '/').replace('~0', '~') for part in ptr[1:].split('/')]
        try:
            value = command.get('value')
            operation = 'add' if op == 'insert' else op
            if op == 'delta':
                path, current = scalar_target(schema, path, node_at(tree, path), value)
                if type(current) not in (int, float) or type(value) not in (int, float):
                    raise MvuDataError('MVU delta requires a numeric target and a numeric value')
                value = add_numbers(current, value)
                operation = 'replace'
            tree = change_node(tree, operation, path, value, observe, create=create, schema=schema)
        except MvuDataError as exc:
            raise operation_error(exc, tree, number, op, path) from exc
    return validate_updated_values(tree)
