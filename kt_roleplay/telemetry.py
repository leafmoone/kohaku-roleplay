"""Last-request diagnostics; never persist prompt text or add it to model context."""

import json
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from kohakuterrarium.core.conversation.elide import estimate_message_tokens
from kohakuterrarium.llm.message import UserMessage

if TYPE_CHECKING:
    from .rp_engine import CompiledRequest


@dataclass
class LoreTrace:
    entries: list[dict] = field(default_factory=list)
    total: int = 0
    failures: int = 0
    duplicates: int = 0
    regex_timeouts: int = 0

    def view(self):
        return {
            "totalEntries": self.total,
            "activeCount": len(self.entries),
            "duplicateCount": self.duplicates,
            "usedTokens": sum(e["tokens"] for e in self.entries),
            "templateFailures": self.failures,
            "entries": self.entries,
        }


def summary(detail):
    if detail is None:
        return None
    return {
        "at": detail["at"],
        "totalTokens": detail["totalTokens"],
        "kvStatus": detail["kvCache"]["status"],
        "activeLoreCount": detail["lore"]["activeCount"],
    }


def legacy_lore_view(detail):
    if not detail or not detail["lore"]["totalEntries"]:
        return None
    lore = detail["lore"]
    return {
        **{
            k: lore[k]
            for k in ("totalEntries", "usedTokens", "templateFailures")
        },
        "activeTitles": [e["title"] for e in lore["entries"]],
    }


def mvu_summary(play):
    if play is None or play.mvu is None:
        return None
    mvu = play.mvu
    diff = mvu.last_diff or {}
    return {
        "revision": mvu.revision,
        "settleMode": play.mvu_settle_mode,
        "lastDiffCount": len(diff.get("changes", [])),
        "lastSource": (mvu.last_attempt or diff).get("source"),
        "lastAttempt": mvu.last_attempt,
    }


def _cost(s):
    return estimate_message_tokens(UserMessage(s)) if s else 0


def _message_cost(m, text):
    return _cost(text(m)) + (_cost(json.dumps(m['tool_calls'], ensure_ascii=False)) if m.get('tool_calls') else 0)


def system_usage(source: list[dict], compiled: 'CompiledRequest', protocol: str, names: list[str],
                 text: Callable[[dict], str]) -> dict[str, int | str | list[str]]:
    # Count the actual system rows, including any authorized depth/tail inserts. Attribute
    # join separators and rounding to the appended section, never to a missing preset.
    host = sum(_message_cost(row, text) for row in source if row.get('role') == 'system')
    total = sum(_message_cost(row, text) for row in compiled.messages if row.get('role') == 'system')
    runtime = 0
    if compiled.protocol_role == 'system':
        first = text(compiled.messages[0])
        runtime = _cost(first) - _cost(first.removesuffix('\n\n' + protocol))
    return {'totalTokens': total, 'hostTokens': host, 'presetTokens': total - host - runtime,
            'protocolTokens': runtime, 'protocolRole': compiled.protocol_role, 'protocols': names}


def append_tool_usage(detail, extra, text):
    delta = sum(_message_cost(m, text) for m in extra)
    breakdown = detail['breakdown']
    return {**detail, 'at': datetime.now(UTC).isoformat(), 'totalTokens': detail['totalTokens'] + delta,
            'kvCache': {**detail['kvCache'], 'status': 'stable'},
            'breakdown': {**breakdown, 'history': breakdown['history'] + delta}}


def snapshot(mode, head, previous, messages, lore, mvu, segments, text, *, preset_info=None, isolation=None, capabilities=None, compiled=None):
    history = sum(_message_cost(m, text) for m in messages)
    breakdown = {
        "staticHead": sum(_message_cost(m, text) for m in compiled.prefix) if compiled else _cost(head),
        "history": history,
        "presetTail": 0,
        "presetDepth": 0,
        **{key: _cost(value) for key, value in segments.items()},
    }
    return {
        "at": datetime.now(UTC).isoformat(),
        "mode": mode,
        "totalTokens": sum(_message_cost(m, text) for m in compiled.messages) if compiled else sum(breakdown.values()),
        "breakdown": breakdown,
        "kvCache": {
            "status": "first"
            if previous is None
            else "stable"
            if previous == head
            else "changed",
            "headLength": len(head),
        },
        "lore": lore.view(),
        "mvu": mvu,
        "preset": preset_info,
        'isolation': isolation,
        'providerCapabilities': capabilities,
    }
