"""Expose typed MVU updates through a native KT tool, never script execution."""

from typing import Protocol

from kohakuterrarium.modules.tool.base import ToolResult
from pydantic import BaseModel, ConfigDict, Field

from .mvu import MvuChange
from .mvu_legacy import MAX_UPDATE_CHARS
from .tool_base import DirectTool


class MvuChanges(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    changes: list[MvuChange] = Field(min_length=1, max_length=32)


class MvuHost(Protocol):
    async def apply_mvu_changes(self, changes: list[MvuChange]) -> bool: ...
    async def apply_mvu_legacy(self, update: str) -> bool: ...


def _mvu_result(changed: bool, saved: str) -> ToolResult:
    status = 'changed' if changed else 'unchanged'
    output = saved if changed else 'The update was accepted, but no MVU variable values changed.'
    return ToolResult(
        output=f'{output} Continue the story without repeating the update.',
        metadata={'session_metadata': {'kt_roleplay.mvu_outcome': status}},
    )


class UpdateMvu(DirectTool):
    tool_id = "rp_update_mvu"
    tool_description = (
        "Update initialized variables in this tavern session. Provide the key path as a list. "
        "Use set to replace a value with the same type, or add to adjust a number. Never include "
        "private variable values or commentary about this update in the story."
    )

    def __init__(self, host: MvuHost):
        super().__init__()
        self.host = host

    def get_parameters_schema(self) -> dict:
        return MvuChanges.model_json_schema()

    async def _execute(self, args: dict, **kwargs: object) -> ToolResult:
        changed = await self.host.apply_mvu_changes(MvuChanges.model_validate(args).changes)
        return _mvu_result(changed, 'Updated session variables.')


class MvuLegacyArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    update: str = Field(min_length=1, max_length=MAX_UPDATE_CHARS)


class ApplyMvuUpdate(UpdateMvu):
    tool_id = "rp_apply_mvu_update"
    tool_description = (
        "Apply one literal <UpdateVariable> block for a card that expects MagVarUpdate format. "
        "Use literal _.set, _.add, _.assign, _.insert, _.remove, _.unset or data-only <JSONPatch>. "
        "Do not duplicate the same updates with rp_update_mvu or print the block in the story."
    )

    def get_parameters_schema(self) -> dict:
        return MvuLegacyArgs.model_json_schema()

    async def _execute(self, args: dict, **kwargs: object) -> ToolResult:
        changed = await self.host.apply_mvu_legacy(MvuLegacyArgs.model_validate(args).update)
        return _mvu_result(changed, 'Applied the literal update to this session.')
