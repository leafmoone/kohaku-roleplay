"""Verify dedicated RP privileges against the running KT creature, not its recipe."""

import asyncio
import logging
import re
from collections.abc import Iterable
from copy import copy

logger = logging.getLogger(__name__)

PURE_MODES = frozenset({"tavern", "novel", "npc"})
SAFE_RP_BUILTIN_TOOLS = frozenset({"ask", "info", "scratchpad", "search_history"})
SAFE_RP_UI_TOOLS = frozenset({"canvas"})
SAFE_RP_TOOLS = SAFE_RP_BUILTIN_TOOLS | SAFE_RP_UI_TOOLS
SAFE_NPC_TOOLS = frozenset({"scratchpad", "search_history"})
ALLOWED_PURE_RP_PLUGINS = frozenset(
    {
        "roleplay",
        "ui.apps",
        "ui.declarative",
        "compact.auto",
        "cost_tracker",
        "event_logger",
        "otel_metrics",
        "circuit_breaker",
    }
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
        "swanlab",
        "computer_use",
        "browser",
        "computer",
        "persistent",
    }
)


def _builtin_tool_entries(names: Iterable[str]) -> list[dict[str, str]]:
    return [{"name": name, "type": "builtin"} for name in sorted(names)]


def dedicated_config() -> dict:
    return {
        "tools": _builtin_tool_entries(SAFE_RP_BUILTIN_TOOLS),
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


def dedicated_npc_config() -> dict:
    return {
        **dedicated_config(),
        "tools": _builtin_tool_entries(SAFE_NPC_TOOLS),
    }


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
    if tool is None or agent.executor.get_tool(name) is not tool:
        return False
    module_name = type(tool).__module__
    module_root = module_name.partition(".")[0]
    owner, installed = getattr(agent, "_plugin_tools", {}).get(name, (None, None))
    if name in SAFE_RP_BUILTIN_TOOLS and owner is None:
        return module_name.startswith("kohakuterrarium.builtins.")
    if installed is not tool:
        return False
    if name in SAFE_RP_UI_TOOLS and owner == "ui.apps":
        return module_name.startswith("kohakuterrarium.builtins.")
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
        # KT registers its skill dispatcher even when the creature requests no skills.
        if agent.registry.get_tool("skill") is not None and agent.is_tool_enabled("skill"):
            agent.set_tool_enabled("skill", False)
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
    visibility = controller.tool_visibility()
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
    )
    if degradations is not None and not isolated:
        if live_mcp_prompt:
            degradations.append("The MCP prompt section has not been verified clean.")
        if has_mcp or has_mcp_tools:
            degradations.append(
                "An instance MCP connection or MCP tool remains; imported system roles are disabled."
            )
        if foreign:
            degradations.append("The visible tool inventory includes non-RP host tools.")
        if subagents:
            degradations.append("Sub-agents remain registered on this creature.")
        if not degradations:
            degradations.append("Dedicated RP isolation was not verified.")
    return {
        "isolated": isolated,
        "mode": mode,
        "activePlugins": active,
        "disabledPlugins": sorted(disabled),
        "hostToolsCount": len(foreign),
    }
