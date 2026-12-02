"""Verify dedicated RP privileges against the running KT creature, not its recipe."""

import asyncio
import logging
import re
from collections.abc import Iterable
from copy import copy
from functools import cache
from pathlib import Path

from kohakuterrarium.modules.plugin.base import BasePlugin

logger = logging.getLogger(__name__)

PURE_MODES = frozenset({"tavern", "novel", "npc"})
ALLOWED_PURE_RP_PLUGINS = frozenset(
    {
        "roleplay",
        "compact.auto",
        "cost_tracker",
        "event_logger",
        "otel_metrics",
        "circuit_breaker",
    }
)
_HOST_POLICIES = frozenset(
    {"injection_scanner", "permgate", "sandbox", "checkpoint", "budget"}
)
WORKSPACE_PLUGINS = frozenset(
    {
        "context_files",
        "family_guidance",
        "goal",
        "drive_runtime",
        "termination_goal",
        "pev_verifier",
        "fleet",
        "lsp_lens",
        "seamless_memory",
        "ui.apps",
        "ui.declarative",
        "swanlab",
        "computer_use",
    }
)


def dedicated_config() -> dict:
    return {
        "tools": [],
        "subagents": [],
        "mcp_servers": [],
        "skills": [],
        "include_hints_in_prompt": False,
        "include_tools_in_prompt": False,
        "disable_provider_tools": ["image_gen", "web_search"],
        "framework_hint_overrides": {
            f"framework.{key}": ""
            for key in ("execution_model", "call_syntax", "output_model")
        },
    }


@cache
def tavern_base_prompt() -> str:
    return (
        (
            Path(__file__).resolve().parent.parent
            / "creatures"
            / "rp_agent"
            / "system.md"
        )
        .read_text(encoding="utf-8")
        .strip()
    )


_MCP_SECTION = re.compile(
    r"^## Available MCP Tools[ \t]*\r?(?=\n|$).*?(?=^#{1,2}[ \t]|\Z)",
    re.MULTILINE | re.DOTALL,
)


def has_mcp_section(text) -> bool:
    return isinstance(text, str) and _MCP_SECTION.search(text) is not None


def without_mcp_section(messages: list[dict]) -> tuple[list[dict], bool]:
    if not messages or messages[0].get("role") != "system":
        return messages, False
    content = messages[0].get("content")
    if isinstance(content, str):
        clean, n = _MCP_SECTION.subn("", content)
    elif isinstance(content, list):
        clean, n = [], 0
        inside = False
        for part in content:
            if (
                not isinstance(part, dict)
                or part.get("type") != "text"
                or not isinstance(part.get("text"), str)
            ):
                clean.append(part)
                continue
            text = part["text"]
            if inside:
                following = re.search(r"^#{1,2}[ \t]", text, re.MULTILINE)
                text = text[following.start() :] if following else ""
                inside = following is None
            matches = list(_MCP_SECTION.finditer(text))
            if matches:
                inside = matches[-1].end() == len(text)
            n += len(matches)
            if text or not inside:
                clean.append({**part, "text": _MCP_SECTION.sub("", text)})
    else:
        return messages, False
    return (
        ([{**messages[0], "content": clean}, *messages[1:]], True)
        if n
        else (messages, False)
    )


def refresh_rp_prompt(agent) -> bool:
    try:
        agent.refresh_system_prompt()
        return not has_mcp_section(agent.get_system_prompt())
    except Exception as exc:  # noqa: BLE001 - host refresh failures degrade chat, not the process.
        logger.warning(
            "RP prompt refresh failed (%s); role grants remain disabled",
            type(exc).__name__,
        )
        return False


async def disconnect_instance_mcp(agent) -> bool:
    """Detach only this creature's transports; never change defaults or another agent's config."""
    manager = getattr(agent, "_mcp_manager", None)
    needs_refresh = bool(agent.config.mcp_servers) or has_mcp_section(
        agent.get_system_prompt()
    )
    if agent.config.mcp_servers:
        agent.config = copy(agent.config)
        agent.config.mcp_servers = []
    if manager is not None:
        try:
            servers = manager.list_servers()
            needs_refresh = needs_refresh or bool(servers)
        except (RuntimeError, ValueError, OSError, TypeError, AttributeError) as exc:
            logger.warning(
                "Cannot enumerate instance MCP connections (%s)", type(exc).__name__
            )
            servers = []
            needs_refresh = True
        for row in servers:
            try:
                await asyncio.wait_for(manager.disconnect(row["name"]), timeout=3.0)
            except Exception as exc:  # noqa: BLE001 - each transport defines its own close errors; never log connection details.
                logger.warning(
                    "Instance MCP disconnect failed (%s); retaining restricted tool visibility",
                    type(exc).__name__,
                )
    # KT appends MCP descriptions before on_agent_start, including on resume.
    return refresh_rp_prompt(agent) if needs_refresh else True


def owned_rp_tool(agent, name, pack_names=()):
    tool = agent.registry.get_tool(name)
    owner, installed = getattr(agent, "_plugin_tools", {}).get(name, (None, None))
    if (
        tool is None
        or installed is not tool
        or agent.executor.get_tool(name) is not tool
    ):
        return False
    module_root = type(tool).__module__.partition(".")[0]
    if owner == "roleplay":
        return name.startswith("rp_") and module_root == "kt_roleplay"
    if owner not in pack_names:
        return False
    plugin = agent.plugins.get_plugin(owner)
    return (
        plugin is not None
        and module_root == type(plugin).__module__.partition(".")[0]
        and name.startswith("rp_pack_" + owner.replace("-", "_") + "_")
        and name in getattr(plugin, "roleplay_tool_names", ())
    )


def enforce_pure_rp_isolation(
    agent,
    *,
    mode: str,
    extra_allowed: Iterable[str] = (),
    degradations: list[str] | None = None,
) -> dict:
    manager = agent.plugins
    if mode in PURE_MODES:
        for row in manager.list_plugins():
            if row["enabled"] and row["name"] in WORKSPACE_PLUGINS:
                # Respect operator locks. The manager also refreshes tools and the existing system message.
                try:
                    manager.disable(row["name"])
                except (ValueError, RuntimeError, OSError) as exc:
                    logger.warning(
                        "Cannot disable optional RP workspace plugin %s (%s)",
                        row["name"],
                        type(exc).__name__,
                    )
        skills = agent.skills
        discovered = skills.list_enabled() if skills else []
        for skill in discovered:
            skills.disable(skill.name)
        if discovered:
            agent.refresh_system_prompt()
    rows = manager.list_plugins()
    active = sorted(row["name"] for row in rows if row["enabled"])
    disabled = [
        row["name"]
        for row in rows
        if not row["enabled"] and row["name"] in WORKSPACE_PLUGINS
    ]
    controller = agent.controller
    visibility = controller._get_tool_visibility()
    visible = set(agent.registry.list_tools()) | set(agent.executor.list_tools())
    if visibility and visibility.allowed_tools is not None:
        visible.intersection_update(visibility.allowed_tools)
    pack_names = set(extra_allowed)
    foreign = {name for name in visible if not owned_rp_tool(agent, name, pack_names)}
    foreign.update(t.tool_name for t in controller._get_provider_native_tools())
    foreign.update(
        schema.name
        for schema in controller._get_native_tool_schemas()
        if schema.name not in visible
    )
    has_mcp_tools = any(
        type(agent.executor.get_tool(name)).__module__.startswith(
            "kohakuterrarium.mcp."
        )
        for name in visible
    )
    # Unknown policy plugins stay enabled. A request/execution hook of unknown provenance
    # prevents us from attesting isolation, even when it contributes no visible tool.
    unknown_hooks = any(
        callable(getattr(plugin, hook, None))
        and getattr(type(plugin), hook, None) is not getattr(BasePlugin, hook)
        for name in set(active) - ALLOWED_PURE_RP_PLUGINS - _HOST_POLICIES - pack_names
        for plugin in (manager.get_plugin(name),)
        for hook in ("pre_llm_call", "pre_tool_dispatch", "pre_tool_execute")
    )
    extra_body = getattr(agent.llm, "extra_body", None) or {}
    if extra_body.get("tools") or extra_body.get("web_search_options") is not None:
        foreign.add("provider-configured tools")
    subagents = set(agent.registry.list_subagents()) | set(
        agent.subagent_manager.list_subagents()
    )
    mcp_manager = getattr(agent, "_mcp_manager", None)
    has_mcp = bool(
        mcp_manager
        and (
            any(
                row.get("status") not in ("disconnected", "error")
                for row in mcp_manager.list_servers()
            )
            or getattr(mcp_manager, "_sessions", {})
            or getattr(mcp_manager, "_connections", {})
        )
    )
    restricted = bool(
        visibility
        and visibility.allowed_tools is not None
        and visibility.allowed_subagents == frozenset()
    )
    live_mcp_prompt = has_mcp_section(agent.get_system_prompt())
    isolated = bool(
        mode in PURE_MODES
        and "roleplay" in active
        and not WORKSPACE_PLUGINS.intersection(active)
        and controller._is_native_mode
        and restricted
        and not foreign
        and not subagents
        and not has_mcp
        and not has_mcp_tools
        and not live_mcp_prompt
        and not unknown_hooks
    )
    if degradations is not None and not isolated:
        if live_mcp_prompt:
            degradations.append("The MCP prompt section has not been verified clean.")
        if has_mcp or has_mcp_tools:
            degradations.append(
                "An instance MCP connection or MCP tool remains; imported system roles are disabled."
            )
        if foreign:
            degradations.append("The visible tool inventory includes non-RP tools.")
        if subagents:
            degradations.append("Sub-agents remain registered on this creature.")
        if unknown_hooks:
            degradations.append(
                "A third-party request or execution hook remains active."
            )
        if not degradations:
            degradations.append("Dedicated RP isolation was not verified.")
    return {
        "isolated": isolated,
        "mode": mode,
        "activePlugins": active,
        "disabledPlugins": sorted(disabled),
        "hostToolsCount": len(foreign),
    }
