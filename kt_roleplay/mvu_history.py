"""Journal a candidate only after every operation succeeds."""

from datetime import UTC, datetime

from .mvu import MvuInit, is_described_value
from .mvu_patch import json_equal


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


def journal(mvu: MvuInit, values, source: str) -> MvuInit:
    result = attempt(source, "")
    changes = list(differences(mvu.values, values, []))
    if not changes and source != "rollback":
        return mvu.model_copy(update={"last_attempt": result})
    revision = mvu.revision + 1
    history = (
        mvu.history[:-1] if source == "rollback" else [*mvu.history[-19:], mvu.values]
    )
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
