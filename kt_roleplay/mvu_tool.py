"""Expose typed MVU updates through a native KT tool, never script execution."""

from typing import Protocol

from kohakuterrarium.modules.tool.base import ToolResult
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .mvu import MvuChange, MvuDataError
from .mvu_legacy import parse_mvu_path
from .novel import SceneError
from .tool_base import DirectTool


class MvuChanges(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    changes: list[MvuChange] = Field(min_length=1)

    @field_validator('changes', mode='before')
    @classmethod
    def normalize(cls, changes: object) -> object:
        if not isinstance(changes, list):
            return changes
        result = []
        for item in changes:
            if isinstance(item, dict):
                item = {k: v for k, v in item.items() if k != 'reason'}
                if isinstance(path := item.get('path'), str):
                    if '/' in path and not path.startswith('/'):
                        if any(ch in path for ch in '.[]'):
                            raise ValueError('Ambiguous MVU path; use a path array or JSON Pointer')
                        path = '/' + path
                    item['path'] = parse_mvu_path(path)
            result.append(item)
        return result


class MvuHost(Protocol):
    async def apply_mvu_changes(self, changes: list[MvuChange]) -> bool: ...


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
        "Batch justified changes once. Use set for a value, add for a numeric delta, assign to insert "
        "a child at the full path (including its key), or remove a path without a value. Never include "
        "private variable values or commentary about this update in the story."
    )

    def __init__(self, host: MvuHost):
        super().__init__()
        self.host = host

    def get_parameters_schema(self) -> dict:
        return MvuChanges.model_json_schema()

    async def _execute(self, args: dict, **kwargs: object) -> ToolResult:
        try:
            changed = await self.host.apply_mvu_changes(MvuChanges.model_validate(args).changes)
        except (MvuDataError, SceneError) as exc:
            error = exc if isinstance(exc, MvuDataError) else exc.__cause__
            if not isinstance(error, MvuDataError):
                raise
            return ToolResult(error=error.repair_detail or str(error))
        return _mvu_result(changed, 'Updated session variables.')
