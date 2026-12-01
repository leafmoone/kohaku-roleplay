"""Fixed metadata for direct roleplay tools, using KT's read-only property contract."""

from typing import ClassVar

from kohakuterrarium.modules.tool.base import BaseTool, ExecutionMode


class DirectTool(BaseTool):
    tool_id: ClassVar[str]
    tool_description: ClassVar[str]

    @property
    def tool_name(self) -> str:
        return self.tool_id

    @property
    def description(self) -> str:
        return self.tool_description

    @property
    def execution_mode(self) -> ExecutionMode:
        return ExecutionMode.DIRECT
