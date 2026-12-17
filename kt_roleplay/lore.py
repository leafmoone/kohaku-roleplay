"""Select enabled world-info entries for a roleplay request."""

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from random import random
from typing import Literal, NamedTuple, TypedDict

from pydantic import BaseModel, ConfigDict, Field

from .lore_regex import MatchBudget, is_regex_key
from .lore_timing import LoreTiming
from .st_macros import reads_lore_variable

DEFAULT_SCAN_DEPTH = 4
SecondaryLogic = Literal["and_any", "not_all", "not_any", "and_all"]
LorePosition = Literal["before_char", "after_char", "before_notes", "after_notes", "at_depth", "before_em", "after_em", "outlet"]


@dataclass(frozen=True)
class LoreContext:
    name: str
    tags: Sequence[str]
    fields: Mapping[str, str]
    trigger: str


class CharacterFilter(BaseModel):
    model_config = ConfigDict(strict=True)
    isExclude: bool = False
    names: list[str] = Field(default_factory=list)
    tags: list[str] = Field(default_factory=list)


class LoreEntry(BaseModel):
    model_config = ConfigDict(strict=True)
    keys: list[str]
    content: str
    content_template: bool = False
    enabled: bool
    insertion_order: int
    name: str = ""
    comment: str = ""
    secondary_keys: list[str] = Field(default_factory=list)
    selective: bool = False
    secondary_logic: SecondaryLogic = "and_any"
    constant: bool = False
    case_sensitive: bool = False
    match_whole_words: bool = False
    scan_depth: int | None = Field(default=None, ge=0)
    priority: int = 0
    position: LorePosition = 'after_char'
    character_filter: CharacterFilter = Field(default_factory=CharacterFilter)
    triggers: list[str] = Field(default_factory=list)
    match_fields: list[str] = Field(default_factory=list)
    depth: int = Field(default=4, ge=0)
    exclude_recursion: bool = False
    prevent_recursion: bool = False
    delay_until_recursion: bool = False
    probability: float = Field(default=100, ge=0, le=100, allow_inf_nan=False)
    group: str = ""
    group_override: bool = False
    group_weight: int = Field(default=100, ge=1, le=10_000)
    group_scoring: bool | None = None
    delay_messages: int = Field(default=0, ge=0)
    sticky_messages: int = Field(default=0, ge=0)
    cooldown_messages: int = Field(default=0, ge=0)
    outlet_name: str = Field(default="", max_length=120, pattern=r"^[^{}\r\n]*$")

    def eligible(self, ctx: LoreContext) -> bool:
        if self.triggers and ctx.trigger not in self.triggers:
            return False
        scope = self.character_filter
        if not scope.names and not scope.tags:
            return True
        matched = ctx.name in scope.names or not set(scope.tags).isdisjoint(ctx.tags)
        return matched != scope.isExclude

    def scan_input(self, text: str, ctx: LoreContext) -> str:
        return '\n'.join([text, *(ctx.fields[k] for k in self.match_fields if ctx.fields.get(k))]) if self.match_fields else text

    def matches(self, text: str) -> bool:
        try:
            return self.match_score(text) is not None
        except TimeoutError:
            return False

    def match_score(self, text: str, regex_budget: MatchBudget | None = None, *,
                    matched_keys: list[str] | None = None) -> int | None:
        if not self.enabled:
            return None
        if self.constant:
            return 0
        haystack = text if self.case_sensitive else text.casefold()

        def found(key: str) -> bool:
            if not key:
                return False
            if is_regex_key(key):
                return (regex_budget if regex_budget is not None else MatchBudget()).found(key, text)
            key = key if self.case_sensitive else key.casefold()
            if self.match_whole_words and len(key.split()) == 1:
                return re.search(r"(?<!\w)" + re.escape(key) + r"(?!\w)", haystack) is not None
            return key in haystack

        def match_key(key: str) -> bool:
            hit = found(key)
            if hit and matched_keys is not None and len(matched_keys) < 5 and key not in matched_keys:
                matched_keys.append(key)
            return hit

        primary = sum(match_key(key) for key in self.keys)
        if not primary:
            return None
        secondary = [match_key(key) for key in self.secondary_keys if key] if self.selective else []
        if not secondary:
            return primary
        match self.secondary_logic:
            case "and_all":
                return primary + len(secondary) if all(secondary) else None
            case "not_all":
                return primary if not all(secondary) else None
            case "not_any":
                return primary if not any(secondary) else None
            case "and_any":
                return primary + 1 if any(secondary) else None


def is_always_constant_entry(entry: LoreEntry) -> bool:
    """Classify entries after checking their character and outlet eligibility."""
    return (entry.enabled and entry.constant and not entry.content_template and not entry.delay_messages
            and not entry.delay_until_recursion and not entry.cooldown_messages and not entry.sticky_messages
            and not entry.triggers and entry.probability == 100 and not entry.group
            and not reads_lore_variable(entry.content))


class LoreDiagnostics(TypedDict):
    totalEntries: int
    supportedEntries: int
    issues: list[dict[str, str | int]]


class LoreBook(BaseModel):
    model_config = ConfigDict(strict=True)
    entries: list[LoreEntry]
    scan_depth: int = Field(default=DEFAULT_SCAN_DEPTH, ge=0)
    recursive_scanning: bool = False
    group_scoring: bool = False
    issues: dict[str, int] = Field(default_factory=dict)

    def diagnostics(self) -> LoreDiagnostics:
        supported = len(self.entries)
        return {
            "totalEntries": supported + sum(self.issues.values()),
            "supportedEntries": supported,
            "issues": [{"code": key, "count": count} for key, count in sorted(self.issues.items())],
        }


def _weighted_winner(group: list[tuple[int, LoreEntry]]) -> int:
    if len(group) == 1:
        return group[0][0]
    roll = random() * sum(e.group_weight for _, e in group)
    for index, entry in group:
        roll -= entry.group_weight
        if roll < 0:
            return index
    return group[-1][0]


# Base scans staged for template rendering are reused by the selector, including misses.
BaseMatches = dict[int, tuple[int | None, list[str]]]


class LoreHit(NamedTuple):
    entry: LoreEntry
    detail: dict[str, object]


def merge_entries(batches: Sequence[list[LoreHit]], render: Callable[[str], str], cost: Callable[[str], int],
                  head_ids: frozenset[int]) -> tuple[list[LoreEntry], list[dict], int]:
    """Keep all occurrences in the winning book, preferring a stable head over a transient match."""
    owners: dict[tuple[str, int | None, str, str], tuple[bool, int]] = {}
    rows = []
    for source, hits in enumerate(batches):
        for entry, detail in hits:
            depth = entry.depth if entry.position == 'at_depth' else None
            outlet = entry.outlet_name if entry.position == 'outlet' else ''
            key = entry.position, depth, outlet, render(entry.content)
            priority = (id(entry) not in head_ids, source)
            owners[key] = min(priority, owners.get(key, priority))
            rows.append((source, key, entry, detail))
    entries, details = [], []
    for source, key, entry, detail in rows:
        if owners[key][1] == source:
            entries.append(entry)
            details.append({**detail, 'tokens': cost(key[-1]), 'layer': 'head' if id(entry) in head_ids else 'tail'})
    return entries, details, len(rows) - len(entries)


def active_entries(book: LoreBook, history: Sequence[str], *,
                   chat_messages: int | None = None, regex_budget: MatchBudget | None = None,
                   outlets: frozenset[str] = frozenset(), timing: LoreTiming | None = None,
                   rendered_templates: Mapping[str, str] | None = None,
                   source: str = 'lore', head_ids: frozenset[int] = frozenset(),
                   base_matches: BaseMatches | None = None, lore_context: LoreContext | None = None,
                   render_dynamic: Callable[[LoreEntry], LoreEntry] | None) -> list[LoreHit]:
    ctx = lore_context or LoreContext('', (), {}, 'normal')
    if regex_budget is None:
        regex_budget = MatchBudget()

    message_count = len(history) if chat_messages is None else chat_messages
    scan_text = {}
    recursive_text = []
    chosen: list[LoreHit] = []
    selected = set()
    blocked = set()
    accepted_groups = set()
    rendered = rendered_templates or {}
    # Keep snapshot indexes stable for timers, even when conditional content is absent.
    ready = ((index, entry.model_copy(update={'content': rendered[entry.content]}) if entry.content_template else entry)
             for index, entry in enumerate(book.entries) if entry.eligible(ctx) and (not entry.content_template or entry.content in rendered))
    ordered = sorted(ready, key=lambda row: -row[1].priority)
    memberships = {index: set(entry.group.split(',')) if entry.group else set() for index, entry in ordered}
    effects = {index: timing.status(index, entry.sticky_messages, entry.cooldown_messages)
               for index, entry in enumerate(book.entries)
               if timing is not None and entry.enabled and (entry.sticky_messages or entry.cooldown_messages)}
    recursive = False
    while True:
        context = "\n".join(recursive_text)
        visible_by_depth: dict[int, str] = {}
        added = []
        candidates = []
        groups = {}
        scores = {}
        matched: dict[int,list[str]] = {}
        for index, entry in ordered:
            if (index in selected or index in blocked or memberships[index] & accepted_groups
                    or entry.delay_messages > message_count
                    or (entry.position == "outlet" and entry.outlet_name not in outlets)):
                continue
            effect = effects.get(index)
            if effect == "cooldown":
                continue
            if effect == "active":
                scores[index] = 0
                candidates.append((index, entry))
                for name in sorted(memberships[index]):
                    groups.setdefault(name, []).append((index, entry))
                continue
            if (recursive and entry.exclude_recursion) or (not recursive and entry.delay_until_recursion):
                continue
            depth = book.scan_depth if entry.scan_depth is None else entry.scan_depth
            if depth not in scan_text:
                scan_text[depth] = "\n".join(history[-depth:]) if depth else ""
            if depth not in visible_by_depth:
                visible_by_depth[depth] = scan_text[depth] + ('\n' + context if context else '')
            visible = visible_by_depth[depth]
            try:
                keys: list[str] | None
                if not recursive and base_matches is not None and index in base_matches:
                    score, keys = base_matches[index]
                else:
                    keys = []
                    score = entry.match_score(entry.scan_input(visible, ctx), regex_budget, matched_keys=keys)
                if keys:
                    matched[index] = keys
            except TimeoutError:
                blocked.add(index)
                continue
            if score is None:
                continue
            scores[index] = score
            candidates.append((index, entry))
            for name in sorted(memberships[index]):
                groups.setdefault(name, []).append((index, entry))
        excluded = set()
        for items in groups.values():
            # Scoring applies to entries opting in (or inheriting it from the book).
            high = max(scores[index] for index, _ in items)
            excluded.update(index for index, entry in items if effects.get(index) != "active"
                            and (book.group_scoring if entry.group_scoring is None else entry.group_scoring) and scores[index] < high)
        winners = set()
        reserved = set()
        for index, _ in candidates:
            if effects.get(index) == "active" and not memberships[index] & reserved:
                winners.add(index)
                reserved.update(memberships[index])
        # Resolve all explicit priorities before an ordinary draw can claim a shared group.
        overrides = sorted((row for row in candidates if row[0] not in excluded and row[1].group and row[1].group_override),
                           key=lambda row: (-row[1].insertion_order, row[0]))
        for index, _ in overrides:
            if not memberships[index] & reserved:
                winners.add(index)
                reserved.update(memberships[index])
        for name, items in groups.items():
            if name in reserved:
                continue
            eligible = [row for row in items if row[0] not in excluded and not memberships[row[0]] & reserved]
            if eligible:
                winner = _weighted_winner(eligible)
                winners.add(winner)
                reserved.update(memberships[winner])
        for index, entry in candidates:
            if entry.group and index not in winners:
                blocked.add(index)
                continue
            # Match ST's group selection before trigger chance; never re-roll a failed entry in recursion.
            if (
                effects.get(index) != "active"
                and entry.probability < 100
                and (entry.probability == 0 or random() * 100 >= entry.probability)
            ):
                blocked.add(index)
                continue
            if render_dynamic is not None and id(entry) not in head_ids:
                entry = render_dynamic(entry)
            selected.add(index)
            accepted_groups.update(memberships[index])
            if timing is not None:
                timing.activate(index, entry.sticky_messages, entry.cooldown_messages)
            if not entry.prevent_recursion and entry.content:
                added.append(entry.content)
            age = timing.count - timing.next.get(str(index), timing.count) if timing else 0
            sticky = effects.get(index) == 'active'
            trigger = 'sticky' if sticky else 'constant' if entry.constant else 'recursive' if recursive else 'keyword'
            chosen.append(LoreHit(entry, {
                'title': entry.name or entry.comment or ', '.join(entry.keys),
                'source': source,
                'trigger': trigger,
                'matchedKeys': matched.get(index, []) if trigger in ('keyword', 'recursive') else [],
                'stickyRemaining': max(0, entry.sticky_messages - age) if timing else 0,
                'cooldownRemaining': entry.cooldown_messages if timing else 0,
            }))
        if not book.recursive_scanning or not added:
            break
        recursive = True
        recursive_text.extend(added)
    return sorted(chosen, key=lambda hit: hit.entry.insertion_order)
