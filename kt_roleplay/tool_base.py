"""Fixed metadata for direct roleplay tools, using KT's read-only property contract."""

from dataclasses import replace
from typing import ClassVar

from kohakuterrarium.llm.base import ToolSchema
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


def antigravity_tool(tool: ToolSchema) -> ToolSchema:
    """Project RP's Pydantic schemas into KT 2.2.2's wire subset, not the execution validator."""
    definitions = tool.parameters.get('$defs', {})

    def project(schema: dict) -> dict:
        if '$ref' in schema:
            name = schema['$ref'].removeprefix('#/$defs/')
            schema = {**definitions[name], **schema}
        result = {}
        for key, value in schema.items():
            if key in {'$defs', '$ref', 'discriminator', 'minLength', 'maxLength', 'pattern', 'propertyNames', 'maxProperties'}:
                continue
            if key == 'properties':
                result[key] = {name: project(child) for name, child in value.items()}
            elif key in {'items', 'additionalProperties'} and isinstance(value, dict):
                result[key] = project(value)
            elif key in {'oneOf', 'anyOf'}:
                result['anyOf'] = [project(child) for child in value]
            elif key == 'const':
                result['enum'] = [value]
            elif key == 'exclusiveMinimum' and schema.get('type') == 'integer':
                result['minimum'] = value + 1
            else:
                result[key] = value
        return result

    return replace(tool, parameters=project(tool.parameters))
