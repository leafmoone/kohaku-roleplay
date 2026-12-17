"""Journal a candidate only after every operation succeeds."""

from collections.abc import Iterator
from copy import deepcopy
from datetime import UTC, datetime

from pydantic import JsonValue

from .mvu import (
    MvuDataError,
    MvuInit,
    UndoValue,
    check_path,
    check_value,
    is_described_value,
)
from .mvu_patch import change_node, json_equal, node_at


def attempt(source: str, error: str) -> dict:
    return {
        "source": source,
        "at": datetime.now(UTC).isoformat(),
        "ok": not error,
        "error": error,
    }


def differences(old, new, path):
    if json_equal(old, new):
        return
    if isinstance(old, dict) and isinstance(new, dict):
        for k in old:
            if k not in new:
                yield {"op": "remove", "path": [*path, k], "before": old[k]}
            else:
                yield from differences(old[k], new[k], [*path, k])
        for k in new:
            if k not in old:
                yield {"op": "add", "path": [*path, k], "after": new[k]}
    elif is_described_value(old) and is_described_value(new) and old[1] == new[1]:
        yield {"op": "replace", "path": [*path, "0"], "before": old[0], "after": new[0]}
    else:
        yield {"op": "replace", "path": path, "before": old, "after": new}


def _undo(old: JsonValue, new: JsonValue, path: list[str]) -> Iterator[UndoValue]:
    # The public diff ignores key order and numerically equal representation changes.
    if isinstance(old, dict) and isinstance(new, dict):
        if [k for k in old if k in new] != [k for k in new if k in old]:
            yield UndoValue(path=path, before=old)
            return
        for index, (key, value) in enumerate(old.items()):
            if key not in new:
                yield UndoValue(path=[*path, key], before=value, index=index)
            else:
                yield from _undo(value, new[key], [*path, key])
        for key in new:
            if key not in old:
                yield UndoValue(path=[*path, key])
    elif isinstance(old, list) and isinstance(new, list) and len(old) == len(new):
        for i, (a, b) in enumerate(zip(old, new, strict=True)):
            yield from _undo(a, b, [*path, str(i)])
    elif type(old) is not type(new) or old != new or (isinstance(old, float) and str(old) != str(new)):
        yield UndoValue(path=path, before=old)


def rollback(mvu: MvuInit) -> MvuInit:
    previous = mvu.history[-1]
    if isinstance(previous, dict):
        return journal(mvu, previous, 'rollback')
    values = deepcopy(mvu.values)
    removed: dict[tuple[str, ...], dict[int, tuple[str, JsonValue]]] = {}
    for step in previous:
        path = step['path']
        if 'index' in step:
            check_path(path)
            slots = removed.setdefault(tuple(path[:-1]), {})
            if 'before' not in step or step['index'] in slots:
                raise MvuDataError('Invalid MVU deletion record')
            check_value(step['before'])
            slots[step['index']] = (path[-1], step['before'])
            continue
        # Restore exact prior values, not the schema defaults for new writes.
        op = 'replace' if 'before' in step else 'remove'
        change_node(values, op, path, step.get('before'), None, schema={})
    # After undoing additions, merge all deletions in one pass per parent.
    for parent_path, slots in removed.items():
        parent = node_at(values, list(parent_path))
        if not isinstance(parent, dict) or min(slots) < 0 or max(slots) >= len(parent) + len(slots):
            raise MvuDataError('Invalid MVU history position')
        remaining = iter(parent.items())
        restored = dict(slots[i] if i in slots else next(remaining) for i in range(len(parent) + len(slots)))
        if len(restored) != len(parent) + len(slots):
            raise MvuDataError('Duplicate key in MVU history')
        parent.clear()
        parent.update(restored)
    return journal(mvu, values, 'rollback')


def journal(mvu: MvuInit, values, source: str) -> MvuInit:
    result = attempt(source, "")
    changes = list(differences(mvu.values, values, []))
    if not changes and source != "rollback":
        return mvu.model_copy(update={"last_attempt": result})
    revision = mvu.revision + 1
    if source == 'rollback':
        history = mvu.history[:-1]
    else:
        undo = list(_undo(mvu.values, values, []))
        history = [*mvu.history, mvu.values if not undo[0]['path'] else undo]
    return mvu.model_copy(
        update={
            "values": values,
            "revision": revision,
            "history": history,
            "last_attempt": result,
            "last_diff": {
                "revision": revision,
                "at": result["at"],
                "source": source,
                "changes": changes,
            },
        }
    )
