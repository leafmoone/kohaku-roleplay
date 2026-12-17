"""Select and combine the director's worldbook entries."""

from asyncio import to_thread
from collections.abc import Callable

from .cards import CardFields
from .cast import NovelSettings, WorldbookSnapshot
from .lore import LoreContext, active_entries, merge_entries
from .lore_regex import MatchBudget
from .lore_templates import render_templates
from .lore_timing import LoreTiming
from .projections import Player, depth_lore, render_tavern_text
from .telemetry import LoreTrace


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
    if trace is not None:
        trace.total = sum(len(row.book.entries) for row in books)
        trace.failures = failures
    regex_budget = MatchBudget()

    def render(value: str) -> str:
        return render_tavern_text(value, voice, player)

    def select():
        batches = [active_entries(
            row.book, history, regex_budget=regex_budget, lore_context=ctx, render_dynamic=None,
            rendered_templates=rendered, source=row.name,
            timing=timing_by_book.get(row.id) if timing_by_book else None,
        ) for row in books]
        return merge_entries(batches, render, cost, frozenset())

    selected, details, duplicates = await to_thread(select)
    if trace is not None:
        trace.entries = details
        trace.duplicates = duplicates
        trace.regex_timeouts = regex_budget.timeouts
    depths = depth_lore(selected)
    ordered = [entry for entry in selected if entry.position != 'at_depth']
    if depth_entries is None:
        ordered = [*depths, *ordered]
    else:
        depth_entries.extend((e.depth, e.insertion_order, render(e.content)) for e in depths)
    return [render(entry.content) for entry in ordered]
