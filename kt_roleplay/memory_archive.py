"""Archive one row without conflating a session snapshot with its shared library source."""

import json
from asyncio import to_thread
from hashlib import sha256
from sqlite3 import Error as DatabaseError
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import Field

from .cast import WorldbookSnapshot
from .errors import CardError
from .lore import LoreBook
from .memory_tables import Id, OwnerOp, Revision, apply_ops, row_at, table_at, updated
from .novel_revision import variant_id
from .paths import library_dir
from .play_controls import _write_controls, controls
from .worldbook import read_worldbook
from .worldbook_library import (
    MAX_WORLDBOOK_BYTES,
    WorldbookNotFound,
    archive_entry,
    write_archive_entry,
)


class Archive(Revision):
    requestId: str = Field(min_length=1, max_length=128)
    tableId: Id
    rowId: Id
    target: Literal["session_snapshot", "library_append", "library_new"] = "session_snapshot"
    entryName: str = Field(min_length=1, max_length=160)
    keys: list[Annotated[str, Field(min_length=1, max_length=160)]] = Field(max_length=64)
    content: str = Field(min_length=1, max_length=16000)
    constant: bool = False
    worldbookId: Id | None = None
    newWorldbookName: str | None = Field(default=None, min_length=1, max_length=120)
    markArchived: bool = True
    removeRow: bool = False
    bindToSession: bool = False


def _books(host, state):
    if host.mode == "tavern":
        payload = [state.worldbookRef, state.worldbook.model_dump() if state.worldbook else None]
    else:
        payload = [b.model_dump() for b in host.novel.worldbooks(host.binding)]
    return sha256(
        json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def _snapshot(host, state, entry):
    ref = {"id": "session-memory", "name": "Session Memory"}
    if host.mode == "tavern":
        old = state.worldbook
        if state.worldbookRef:
            ref = dict(state.worldbookRef)
    else:
        old = next((b.book for b in host.novel.worldbooks(host.binding) if b.id == ref["id"]), None)
    book = old or LoreBook(entries=[])
    idx = len(book.entries)
    if book.diagnostics()["totalEntries"] >= 4096:
        raise ValueError("The session worldbook is full")
    addition = read_worldbook({"entries": [entry]}).entries[0]
    book = book.model_copy(update={"entries": [*book.entries, addition]})
    if len(book.model_dump_json(exclude_defaults=True).encode()) > MAX_WORLDBOOK_BYTES:
        raise ValueError("The session worldbook exceeds 2 MiB")
    return ref, book, idx


def _finish(host, state, req, key, witness, result, book):
    mem = state.memory_tables
    if req.removeRow or req.markArchived:
        op = OwnerOp(
            op="delete_row" if req.removeRow else "update_row",
            tableId=req.tableId,
            rowId=req.rowId,
            archived=None if req.removeRow else True,
        )
        mem = apply_ops(mem, [op], "manual")
    else:
        mem = updated(mem, "manual", [{"op": "archive", "tableId": req.tableId, "rowId": req.rowId}])
    updates: dict = {"memory_tables": mem}
    extra: dict = {key: {**witness, "result": result}}
    if req.target == "session_snapshot" or req.bindToSession:
        ref = result["worldbookRef"]
        assert book is not None
        if host.mode == "tavern":
            updates.update(worldbook=book, worldbookRef=ref)
            if req.bindToSession and req.target != "session_snapshot":
                updates["lore_activation"] = {
                    k: v for k, v in state.lore_activation.items() if k != "worldbook"
                }
        else:
            books = host.novel.worldbooks(host.binding)
            new = WorldbookSnapshot(**ref, book=book)
            extra["novelWorldbooks"] = [
                b.model_dump()
                for b in (
                    [new if b.id == new.id else b for b in books]
                    if any(b.id == new.id for b in books)
                    else [*books, new]
                )
            ]
            if req.target != "session_snapshot":
                updates["lore_activation"] = {k: v for k, v in state.lore_activation.items() if k != new.id}
    _write_controls(host, updates, extra=extra)


def _scope(host):
    return variant_id(host.binding) if host.mode == "novel" else controls(host).cardId


async def archive_row(host, args, owner_result):
    req = Archive.model_validate(args)
    if (req.target == "library_append") != (req.worldbookId is not None) or (req.target == "library_new") != (
        req.newWorldbookName is not None
    ):
        raise ValueError("Specify only the worldbook ID or new book name for the chosen target")
    entry = archive_entry(req.entryName, req.keys, req.content, req.constant)
    binding = host.binding
    db = binding.session_store
    epoch = host._prompt_epoch
    key = "memory-archive:" + req.requestId

    def bound():
        return host.binding is binding and binding.session_store is db and host._prompt_epoch is epoch

    async with host._memory_archive_lock:
        async with host._scripts.lock:
            if not bound():
                raise ValueError("The session changed before archive")
            state = controls(host)
            scope = _scope(host)
            prior = binding.get_state(key)
            params = req.model_dump()
            if prior and prior["params"] != params:
                raise ValueError("This archive request ID has different parameters")
            if prior and "result" in prior:
                receipt = {**prior["result"], "alreadyArchived": True, "replayable": False}
                if prior["scope"] != scope:
                    return {
                        **receipt,
                        "state": None,
                        "memoryTables": None,
                        "warning": "Receipt belongs to a previous scene version; no new entry was written.",
                    }
                return {**receipt, **owner_result(host)}
            valid = state.memory_tables.revision == req.expectedRevision and (
                not prior or prior["scope"] == scope
            )
            if not prior or valid:
                if not valid:
                    raise ValueError("The memory revision changed; reload before archiving")
                row_at(table_at(state.memory_tables, req.tableId), req.rowId)
            old_books = _books(host, state) if req.bindToSession else None
            witness = prior or {"params": params, "scope": scope, "token": uuid4().hex, "binding": old_books}
            if prior and req.bindToSession and old_books != prior["binding"]:
                valid = False
            result = {
                "ok": True,
                "target": req.target,
                "libraryWritten": req.target != "session_snapshot",
                "sessionUpdated": True,
                "alreadyArchived": False,
                "replayable": False,
            }
            if req.target == "session_snapshot":
                ref, book, idx = _snapshot(host, state, entry)
                result.update(worldbookRef=ref, entryIndex=idx)
                _finish(host, state, req, key, witness, result, book)
                return {**result, **owner_result(host)}
            # Persist the operation ID before crossing databases; library writes deduplicate it in their own transaction.
            if not prior:
                binding.set_state(key, witness)
        try:
            ref, book, idx = await to_thread(
                write_archive_entry,
                library_dir(),
                req.worldbookId,
                req.newWorldbookName or "",
                entry,
                token=witness["token"],
                allow_insert=valid,
            )
        except (CardError, WorldbookNotFound):
            if prior is None and bound():
                binding.set_state(key, None)
            raise
        result.update(worldbookRef=ref, entryIndex=idx)
        async with host._scripts.lock:
            if not bound():
                return {
                    **result,
                    "sessionUpdated": False,
                    "warning": "Library written; originating session is no longer attached.",
                    "state": None,
                    "memoryTables": None,
                }
            try:
                state = controls(host)
                if (
                    not valid
                    or state.memory_tables.revision != req.expectedRevision
                    or _scope(host) != scope
                    or book is None
                    or (req.bindToSession and old_books != _books(host, state))
                ):
                    result.update(
                        sessionUpdated=False,
                        warning="Library entry was written, but the session changed; inspect the book before binding it.",
                    )
                    binding.set_state(key, {**witness, "result": result})
                else:
                    _finish(host, state, req, key, witness, result, book)
                return {**result, **owner_result(host)}
            except (OSError, DatabaseError, RuntimeError, ValueError) as exc:
                # A notification may fail after put_many; never mistake that for a failed library write.
                try:
                    committed = binding.get_state(key) if bound() else None
                except (OSError, DatabaseError, RuntimeError):
                    committed = None
                if committed and committed.get("result"):
                    result = {**committed["result"], "replayable": False}
                elif bound():
                    result.update(
                        sessionUpdated=False,
                        replayable=True,
                        warning=f"Library written; session update not confirmed ({type(exc).__name__}). Replay the same request ID.",
                    )
                else:
                    result.update(
                        sessionUpdated=False,
                        warning="Library written; originating session is no longer attached.",
                    )
                return {**result, "state": None, "memoryTables": None}
