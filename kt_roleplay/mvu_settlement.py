"""Compute an MVU update and its script receipts without committing a session."""

from asyncio import to_thread

from .card_scripts import CardScript
from .mvu import MvuChange, MvuInit, apply_changes
from .mvu_history import journal
from .mvu_legacy import apply_literal_update
from .script_session import SessionScripts, settled_mvu_scripts
from .script_tool import run_mvu_update


async def settle_mvu_candidate(mvu: MvuInit, state: SessionScripts, update: str | list[MvuChange],
                               scripts: list[CardScript], source: str, *,
                               create: bool = False) -> tuple[MvuInit, SessionScripts]:
    skipped: list[str] = []
    if scripts:
        wire = update if isinstance(update, str) else [change.model_dump(exclude_unset=True) for change in update]
        values, notices, added, skipped = await to_thread(run_mvu_update, scripts, mvu.values, wire, state.appended_buttons, mvu.meta_schema, create)
        state = settled_mvu_scripts(state, notices, added)
    elif isinstance(update, str):
        values = apply_literal_update(mvu.values, update, create=create, schema=mvu.meta_schema)
    else:
        values = apply_changes(mvu.values, update, schema=mvu.meta_schema)
    settled = journal(mvu, values, source)
    if skipped:
        settled = settled.model_copy(update={'last_attempt': {**(settled.last_attempt or {}), 'skippedListeners': skipped}})
    return settled, state
