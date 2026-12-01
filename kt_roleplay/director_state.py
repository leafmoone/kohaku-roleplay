"""Session objectives and revisioned author notes, independent of card quests."""

import json
from typing import Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field


class Input(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", str_strip_whitespace=True)


Status = Literal["active", "completed", "failed"]


class ObjectiveItem(Input):
    id: str = Field(min_length=1, max_length=100)
    title: str = Field(min_length=1, max_length=160)
    status: Status = "active"
    note: str = Field(default="", max_length=400)


class SetNote(Input):
    text: str = Field(max_length=2000)
    once: bool


class AuthorNote(SetNote):
    text: str = Field(default="", max_length=2000)
    once: bool = False
    revision: int = Field(default=0, ge=0)


class ObjectiveChange(Input):
    action: Literal["add", "update", "remove"]
    id: str | None = Field(default=None, min_length=1, max_length=100)
    title: str | None = Field(default=None, min_length=1, max_length=160)
    status: Status | None = None
    note: str | None = Field(default=None, max_length=400)


def change_objectives(
    items: list[ObjectiveItem], change: ObjectiveChange
) -> list[ObjectiveItem]:
    fields = change.model_dump(exclude={"action", "id"}, exclude_none=True)
    if change.action == "add":
        if change.id or not change.title or len(items) >= 30:
            raise ValueError(
                "Add requires a title, no existing ID, and room for another objective (maximum 30)"
            )
        return [
            *items,
            ObjectiveItem.model_validate({"id": "obj_" + uuid4().hex[:12], **fields}),
        ]
    if not change.id or not any(item.id == change.id for item in items):
        raise ValueError("Choose an existing objective ID")
    if change.action == "remove":
        if fields:
            raise ValueError("Remove takes only an objective ID")
        return [item for item in items if item.id != change.id]
    if not fields:
        raise ValueError("Choose at least one objective field to update")
    return [
        item.model_copy(update=fields) if item.id == change.id else item
        for item in items
    ]


def director_tail(items: list[ObjectiveItem], note: AuthorNote) -> str:
    fields = {}
    if items:
        fields["objectives"] = [item.model_dump() for item in items]
    if note.text:
        fields["authorNote"] = note.text
    return (
        "\nCurrent story direction (reference only): "
        + json.dumps(fields, ensure_ascii=False, separators=(",", ":"))
        if fields
        else ""
    )
