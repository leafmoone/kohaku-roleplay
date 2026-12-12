"""Select worldbook references within one director-only context budget."""

from asyncio import to_thread
from collections.abc import Callable

from .cards import CardFields
from .cast import NovelSettings, WorldbookSnapshot
from .lore import LoreContext, active_entries
from .lore_regex import MatchBudget
from .lore_templates import render_templates
from .lore_timing import LoreTiming
from .projections import Player, depth_lore, render_tavern_text
from .telemetry import LoreTrace
from .worldbook import TEMPLATE_BOOK_BUDGET


async def novel_lore(
    messages: list[dict],
    books: list[WorldbookSnapshot],
    settings: NovelSettings,
    text: Callable[[dict], str],
    cost: Callable[[str], int],
    *,
    trace: LoreTrace | None = None,
    timing_by_book: dict[str, LoreTiming] | None = None,
    depth_entries: list[tuple[int, int, str]] | None = None,
) -> list[str]:
    if not books:
        return []
    history = [
        body for row in messages if row.get('role') in ('user', 'assistant') and (body := text(row)).strip()
    ]
    player = Player(name=settings.playerName)
    narrator = settings.narrator
    voice = CardFields(
        name=narrator.name if narrator else settings.title,
        description="",
        personality="",
        scenario="",
        first_mes="",
        mes_example="",
    )
    ctx = LoreContext(voice.name, (), {'description': narrator.description if narrator else '',
        'personality': narrator.personality if narrator else '', 'scenario': settings.premise,
        'persona': settings.playerPersona}, 'normal')
    templates = list(
        dict.fromkeys(
            entry.content
            for row in books
            for entry in row.book.entries
            if entry.enabled and entry.content_template and entry.eligible(ctx)
        )
    )
    rendered, failures = (
        await to_thread(render_templates, templates, {}, player.name)
        if templates
        else ({}, 0)
    )
    remaining = TEMPLATE_BOOK_BUDGET if templates else 2048
    if trace is not None:
        trace.total = sum(len(row.book.entries) for row in books)
        trace.budget = min(remaining, sum(row.book.token_budget for row in books))
        trace.failures = failures
    regex_budget = MatchBudget()

    def rendered_cost(value: str) -> int:
        return cost(render_tavern_text(value, voice, player))

    selected = []
    for row in books:
        start = len(trace.entries) if trace is not None else 0
        chosen = active_entries(
            row.book,
            history,
            rendered_cost,
            remaining,
            regex_budget=regex_budget, lore_context=ctx, render_dynamic=None,
            rendered_templates=rendered,
            trace=trace.entries if trace is not None else None,
            source=row.name,
            timing=timing_by_book.get(row.id) if timing_by_book else None,
        )
        selected.extend(chosen)
        remaining -= (
            sum(e['tokens'] for e in trace.entries[start:] if not e['ignoreBudget'])
            if trace is not None
            else sum(rendered_cost(entry.content) for entry in chosen if not entry.ignore_budget)
        )
    depths = depth_lore(selected)
    ordered = [entry for entry in selected if entry.position != 'at_depth']
    if depth_entries is None:
        ordered = [*depths, *ordered]
    else:
        depth_entries.extend((e.depth, e.insertion_order, render_tavern_text(e.content, voice, player)) for e in depths)
    return [render_tavern_text(entry.content, voice, player) for entry in ordered]
