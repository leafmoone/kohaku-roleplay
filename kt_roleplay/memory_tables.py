"""Bounded, schema-independent story memory and atomic row operations."""

import re
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from .mvu_history import attempt

Id = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
Cell = Annotated[str, Field(max_length=600)]
Mode = Literal["inline", "fork"]


class Strict(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


def _unique(values, field):
    if len(values) != len(set(values)):
        raise ValueError(f"Duplicate {field}")


class MemoryColumn(Strict):
    id: Id
    label: Label


class MemoryRow(Strict):
    id: Id
    cells: dict[Id, Cell] = Field(default_factory=dict, max_length=12)
    archived: bool = False


class MemoryTable(Strict):
    id: Id
    name: Label
    description: str = Field(default="", max_length=240)
    enabled: bool = True
    columns: list[MemoryColumn] = Field(min_length=1, max_length=12)
    rows: list[MemoryRow] = Field(default_factory=list, max_length=120)

    @model_validator(mode="after")
    def coherent(self):
        ids = [c.id for c in self.columns]
        _unique(ids, "column ID")
        _unique([c.label for c in self.columns], "column label")
        _unique([r.id for r in self.rows], "row ID")
        if any(c.label in ids and c.label != c.id for c in self.columns):
            raise ValueError("Column label conflicts with another column ID")
        if any(r.cells.keys() - set(ids) for r in self.rows):
            raise ValueError("Row contains an unknown column")
        return self


class MemoryTableStore(Strict):
    revision: int = Field(default=0, ge=0)
    auto_mode: Mode = "inline"
    auto_memory_interval: int = Field(default=0, ge=0, le=100)
    tables: list[MemoryTable] = Field(default_factory=list, max_length=16)
    last_attempt: dict | None = None
    last_diff: dict | None = None
    settled_turn: int | None = None
    settled_event_id: int | None = None
    attempted_turn: int | None = None
    fork_turn: int | None = None
    fork_reply: str | None = None

    @model_validator(mode='before')
    @classmethod
    def legacy_interval(cls, data):
        if isinstance(data, dict) and data.get('auto_mode') == 'fork' and 'auto_memory_interval' not in data:
            return {**data, 'auto_memory_interval': 1}
        return data

    @model_validator(mode="after")
    def distinct(self):
        _unique([t.id for t in self.tables], "table ID")
        return self


class MemoryOp(Strict):
    op: Literal["add_row", "update_row", "delete_row"]
    tableId: Id
    rowId: Id | None = None
    cells: dict[str, Cell] | None = Field(default=None, max_length=12)


class OwnerOp(MemoryOp):
    archived: bool | None = None


class ToolBatch(Strict):
    ops: list[MemoryOp] = Field(min_length=1, max_length=32)


class Revision(Strict):
    expectedRevision: int = Field(ge=0)


class ManualBatch(Revision):
    ops: list[OwnerOp] = Field(min_length=1, max_length=32)


class InitTemplates(Revision):
    locale: Literal["zh-CN", "en"] = "en"


class Settings(Revision):
    autoMode: Mode | None = None
    autoMemoryInterval: int | None = Field(default=None, ge=0, le=100)

    @model_validator(mode='after')
    def has_setting(self):
        if self.autoMode is None and self.autoMemoryInterval is None:
            raise ValueError('Provide a memory mode or interval')
        return self


class ColumnInput(Strict):
    id: Id | None = None
    label: Label


class SchemaChange(Revision):
    op: Literal["create_table", "update_table", "delete_table"]
    tableId: Id | None = None
    name: Label | None = None
    description: str | None = Field(default=None, max_length=240)
    enabled: bool | None = None
    columns: list[ColumnInput] | None = Field(default=None, min_length=1, max_length=12)


def default_memory_templates(locale: str) -> list[MemoryTable]:
    rows = (
        ("scene", "Scene & Time", "时空与场景", "time location mood present", "时间 地点 氛围 在场人物"),
        (
            "characters",
            "Characters & Relations",
            "人物状态与关系",
            "name attitude status traits",
            "姓名 态度 状态 特征",
        ),
        (
            "events",
            "Events & Promises",
            "重要事件与约定",
            "summary actors status detail",
            "摘要 人物 状态 详情",
        ),
        ("items", "Items & Clues", "关键物品与线索", "name owner notes", "名称 持有人 备注"),
    )
    zh = locale.startswith("zh")
    return [
        MemoryTable(
            id="tbl_" + key,
            name=cn if zh else en,
            columns=[
                MemoryColumn(id=i, label=z if zh else i.title())
                for i, z in zip(ids.split(), labels.split(), strict=True)
            ],
        )
        for key, en, cn, ids, labels in rows
    ]


def _id(prefix):
    return f"{prefix}_{uuid4().hex[:16]}"


def table_at(store, table_id) -> MemoryTable:
    for table in store.tables:
        if table.id == table_id:
            return table
    raise ValueError("Unknown memory table ID")


def row_at(table, row_id) -> MemoryRow:
    for row in table.rows:
        if row.id == row_id:
            return row
    raise ValueError("Unknown memory row ID")


def with_schema(store, change: SchemaChange):
    existing = None if change.op == "create_table" else table_at(store, change.tableId)
    if change.op == "delete_table":
        if change.model_fields_set - {"op", "expectedRevision", "tableId"}:
            raise ValueError("Delete takes only a table ID")
        return [t for t in store.tables if t.id != change.tableId], change.tableId
    fields = change.model_dump(include={"name", "description", "enabled"}, exclude_none=True)
    if change.columns is not None:
        fields["columns"] = [MemoryColumn(id=c.id or _id("col"), label=c.label) for c in change.columns]
    if existing is None:
        if len(store.tables) >= 16:
            raise ValueError("At most 16 memory tables are allowed")
        table = MemoryTable.model_validate({"id": change.tableId or _id("tbl"), **fields})
        _unique([t.id for t in store.tables] + [table.id], "table ID")
        return [*store.tables, table], table.id
    if not fields:
        raise ValueError("Choose a table property to update")
    if "columns" in fields:
        ids = {c.id for c in fields["columns"]}
        fields["rows"] = [
            r.model_copy(update={"cells": {k: v for k, v in r.cells.items() if k in ids}})
            for r in existing.rows
        ]
    table = MemoryTable.model_validate({**existing.model_dump(), **fields})
    return [table if t.id == table.id else t for t in store.tables], table.id


def updated(store, source, changes, *, turn=None, **fields):
    receipt = attempt(source, "")
    revision = store.revision + 1
    if turn is not None:
        fields.update(settled_turn=turn, attempted_turn=turn, settled_event_id=None)
    return store.model_copy(
        update={
            **fields,
            "revision": revision,
            "last_attempt": receipt,
            "last_diff": {"source": source, "at": receipt["at"], "revision": revision, "changes": changes},
        }
    )


def apply_ops(store: MemoryTableStore, ops: list, source: str, turn: int | None = None) -> MemoryTableStore:
    tables = {t.id: t for t in store.tables}
    diff = []
    for op in ops:
        table = tables.get(op.tableId)
        if table is None or (source != "manual" and not table.enabled):
            raise ValueError("Unknown or disabled memory table")
        aliases = {key: c.id for c in table.columns for key in (c.id, c.label)}
        cells = {}
        for key, value in (op.cells or {}).items():
            if key not in aliases or aliases[key] in cells:
                raise ValueError("Unknown or duplicate column in row operation")
            cells[aliases[key]] = value
        archive = op.archived if isinstance(op, OwnerOp) else None
        rows = list(table.rows)
        old = None
        if op.op == "add_row":
            if len(rows) >= 120:
                raise ValueError("At most 120 rows per table")
            row = MemoryRow(id=op.rowId or _id("row"), cells=cells, archived=bool(archive))
            if any(r.id == row.id for r in rows):
                raise ValueError("Duplicate row ID")
            rows.append(row)
        else:
            old = row_at(table, op.rowId)
            idx = rows.index(old)
            if old.archived and source != "manual":
                raise ValueError("Archived rows are read-only for the model")
            if op.op == "delete_row":
                if op.cells is not None or archive is not None:
                    raise ValueError("Delete takes only the table and row IDs")
                row = old
                rows.pop(idx)
            else:
                row = old.model_copy(
                    update={
                        "cells": {**old.cells, **cells},
                        "archived": old.archived if archive is None else archive,
                    }
                )
                rows[idx] = row
        if op.op != "update_row" or old != row:
            diff.append({"op": op.op, "tableId": table.id, "rowId": row.id})
        tables[table.id] = table.model_copy(update={"rows": rows})
    return updated(store, source, diff, tables=list(tables.values()), turn=turn)


def owner_overlay(
    target: MemoryTableStore, before: MemoryTableStore, after: MemoryTableStore
) -> MemoryTableStore:
    """Reapply only the owner's change to a restore point, never copy speculative tool rows."""
    if target == before:
        return after

    def keyed(mem):
        return {
            t.id: {**t.model_dump(exclude={"rows"}), "rows": {r.id: r.model_dump() for r in t.rows}}
            for t in mem.tables
        }

    absent = object()

    def merge(dst, old, new):
        if old == new:
            return dst
        if new is absent:
            return absent
        if old is absent:
            if dst is not absent and dst != new:
                raise ValueError("Memory ID conflicts with the saved scene variant")
            return new
        if dst is absent:
            raise ValueError("This edited memory belongs only to the tentative scene")
        if isinstance(new, dict) and isinstance(old, dict) and isinstance(dst, dict):
            out = dict(dst)
            for key in dict.fromkeys([*old, *new]):
                value = merge(dst.get(key, absent), old.get(key, absent), new.get(key, absent))
                if value is absent:
                    out.pop(key, None)
                else:
                    out[key] = value
            return out
        return new

    tables = []
    merged = merge(keyed(target), keyed(before), keyed(after))
    assert isinstance(merged, dict)
    for table in merged.values():
        ids = {c["id"] for c in table["columns"]}
        rows = [
            {**r, "cells": {k: v for k, v in r["cells"].items() if k in ids}} for r in table["rows"].values()
        ]
        tables.append(MemoryTable.model_validate({**table, "rows": rows}))
    if len(tables) > 16:
        raise ValueError("The saved variant cannot hold another memory table")
    return target.model_copy(
        update={
            "tables": tables,
            "revision": max(after.revision, target.revision + 1),
            "auto_mode": after.auto_mode if before.auto_mode != after.auto_mode else target.auto_mode,
            'auto_memory_interval': (after.auto_memory_interval if before.auto_memory_interval != after.auto_memory_interval
                                     else target.auto_memory_interval),
            "last_attempt": after.last_attempt,
            "last_diff": after.last_diff,
        }
    )


def memory_tables_tail(store: MemoryTableStore, max_chars: int = 4800) -> str:
    if max_chars <= 0 or not any(t.enabled for t in store.tables):
        return ""

    def clean(s):
        return re.sub(r"[\t\r\n]+", " ", s)

    def lines():
        yield "\nStory memory (TSV reference). " + (
            "Use rp_update_memory_table for incremental changes."
            if store.auto_mode == "inline"
            else "Write the story; memory is settled independently."
        )
        for t in store.tables:
            if not t.enabled:
                continue
            yield (
                "\n"
                + clean(t.id)
                + "\t"
                + clean(t.name)
                + ("\t" + clean(t.description) if t.description else "")
            )
            yield "\nrowId\t" + "\t".join(clean(c.id) + ":" + clean(c.label) for c in t.columns)
            for r in t.rows:
                if not r.archived:
                    yield (
                        "\n" + clean(r.id) + "\t" + "\t".join(clean(r.cells.get(c.id, "")) for c in t.columns)
                    )

    parts = []
    used = 0
    mark = "\n[truncated]"
    for line in lines():
        if used + len(line) > max_chars:
            while parts and used + len(mark) > max_chars:
                used -= len(parts.pop())
            return "".join(parts) + mark[-max_chars:]
        parts.append(line)
        used += len(line)
    return "".join(parts)
