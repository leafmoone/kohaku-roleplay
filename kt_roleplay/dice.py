"""Host-generated dice, bounded parsing, and replayable session receipts."""

import re
from datetime import UTC, datetime
from secrets import SystemRandom
from typing import Literal
from uuid import uuid4

from pydantic import Field

from .director_state import Input

_MODE = Literal["normal", "advantage", "disadvantage"]
_DELIVERY = Literal["recorded", "busy", "submitting", "sent", "queued", "unknown"]
_PATTERN = re.compile(r"([0-9]{1,2})?[dD]([0-9]{1,4})([+-][0-9]{1,5})?")
_RANDOM = SystemRandom()


class DiceArgs(Input):
    expression: str = Field(min_length=2, max_length=24)
    mode: _MODE = "normal"
    dc: int | None = None
    reason: str = Field(default="", max_length=400)


class PlayerRoll(DiceArgs):
    sendToChat: bool = False
    requestId: str | None = Field(default=None, min_length=1, max_length=128)


class DiceReceipt(DiceArgs):
    rollId: str
    at: str
    actor: str
    groups: list[list[int]]
    chosenIndex: int
    kept: list[int]
    modifier: int
    total: int
    passed: bool | None
    critical: Literal["success", "failure"] | None


class SavedRoll(DiceReceipt):
    replay_key: str | None = None
    delivery: _DELIVERY = "recorded"
    requested_chat: bool = False

    def public(self) -> dict:
        return self.model_dump(exclude={"replay_key", "delivery", "requested_chat"})


def parse_expression(expression: str) -> tuple[int, int, int]:
    match = _PATTERN.fullmatch(expression)
    if not match:
        raise ValueError("Expected NdS with an optional signed modifier, such as 2d6-1")
    count, sides, modifier = int(match[1] or 1), int(match[2]), int(match[3] or 0)
    if not (1 <= count <= 50 and 2 <= sides <= 1000 and -10000 <= modifier <= 10000):
        raise ValueError(
            "Dice range: 1–50 dice, 2–1000 sides, modifier -10000 to 10000"
        )
    return count, sides, modifier


def roll_group(count: int, sides: int) -> list[int]:
    return [_RANDOM.randint(1, sides) for _ in range(count)]


def roll(args: DiceArgs, actor: str, replay_key: str | None, send: bool) -> SavedRoll:
    count, sides, modifier = parse_expression(args.expression)
    groups = [
        roll_group(count, sides)
        for _ in range(1 if args.mode == "normal" else 2)
    ]
    totals = [sum(group) + modifier for group in groups]
    index = totals.index(min(totals) if args.mode == "disadvantage" else max(totals))
    kept = groups[index]
    critical = None
    if count == 1 and sides == 20:
        critical = "success" if kept[0] == 20 else "failure" if kept[0] == 1 else None
    return SavedRoll(
        expression=f"{count}d{sides}" + (f"{modifier:+}" if modifier else ""),
        mode=args.mode,
        dc=args.dc,
        reason=args.reason,
        actor=actor,
        rollId="roll_" + uuid4().hex,
        at=datetime.now(UTC).isoformat(),
        groups=groups,
        chosenIndex=index,
        kept=kept,
        modifier=modifier,
        total=totals[index],
        passed=totals[index] >= args.dc if args.dc is not None else None,
        critical=critical,
        replay_key=replay_key,
        requested_chat=send,
    )
