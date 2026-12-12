"""Owner RPC, static tool surface and bounded public projection for story memory."""

import json

from kohakuterrarium.modules.tool.base import ToolResult

from .memory_archive import archive_row
from .memory_fork import finish_novel, finish_tavern, novel_ticket
from .memory_tables import (
    InitTemplates,
    ManualBatch,
    Revision,
    SchemaChange,
    Settings,
    ToolBatch,
    apply_ops,
    default_memory_templates,
    updated,
    with_schema,
)
from .mvu_session import _fork_supported
from .novel import Story
from .novel_revision import active_revision, variant_id
from .play_controls import _save_controls, controls
from .tool_base import DirectTool

ACTIONS = frozenset(
    {
        "get_memory_tables",
        "init_default_memory_tables",
        "save_memory_table_schema",
        "mutate_memory_rows",
        "set_memory_table_settings",
        "retry_memory_fork",
        "archive_memory_row",
    }
)


def memory_view(host, mem, *, full=False):
    base = {
        "revision": mem.revision,
        "autoMode": mem.auto_mode,
        'autoMemoryInterval': mem.auto_memory_interval,
        "forkSupported": _fork_supported(host),
        "lastAttempt": mem.last_attempt,
    }
    if full:
        return {**base, "tables": [t.model_dump() for t in mem.tables], "lastDiff": mem.last_diff}
    return {
        **base,
        "tableCount": len(mem.tables),
        "enabledTableCount": sum(t.enabled for t in mem.tables),
        "totalRows": sum(len(t.rows) for t in mem.tables),
        "activeRows": sum(not r.archived for t in mem.tables if t.enabled for r in t.rows),
    }


def owner_result(host):
    return {
        "state": host.ui_state(),
        "memoryTables": memory_view(host, controls(host).memory_tables, full=True),
    }


class UpdateMemoryTable(DirectTool):
    tool_id = "rp_update_memory_table"
    tool_description = "Incrementally maintain active story memory rows using stable table, column and row IDs from the current memory reference. Operations in one call are atomic."
    is_concurrency_safe = False

    def __init__(self, host):
        super().__init__()
        self.host = host

    def get_parameters_schema(self):
        return ToolBatch.model_json_schema()

    async def _execute(self, args, **kwargs):
        host = self.host
        host.require_runtime()
        batch = ToolBatch.model_validate(args)
        original = controls(host)
        binding = host.binding
        db = binding.session_store
        epoch = host._prompt_epoch
        clock = host._script_turn_index()
        version = variant_id(binding) if isinstance(original, Story) else None
        async with host._scripts.lock:
            if (
                not host._runtime_active
                or host.binding is not binding
                or binding.session_store is not db
                or host._prompt_epoch is not epoch
                or host._script_turn_index() != clock
            ):
                raise ValueError("The story turn changed before the memory tool could run")
            state = controls(host)
            if state.memory_tables.revision != original.memory_tables.revision:
                raise ValueError("Memory changed before the tool could run; reload the active rows")
            if isinstance(state, Story):
                if (
                    not isinstance(original, Story)
                    or state.completed != original.completed
                    or variant_id(binding) != version
                    or self.tool_id not in host._novel_phase_tools()
                ):
                    raise ValueError("Wait for a director writing turn")
                turn = state.completed + 1
            else:
                turn = host._script_turn_index()
            if turn is None:
                raise ValueError("The current logical turn is unavailable")
            store = apply_ops(state.memory_tables, batch.ops, "tool", turn)
            extra = {}
            if (
                isinstance(state, Story)
                and state.pending is None
                and not active_revision(host.binding)
                and host.binding.get_state("memoryBeforeScene") is None
            ):
                extra["memoryBeforeScene"] = state.memory_tables.model_dump()
            _save_controls(host, {'memory_tables': store}, False, extra, False)
        host.ui_emit('state', host.ui_state())
        return ToolResult(
            output=json.dumps(
                {
                    "revision": store.revision,
                    "changes": store.last_diff["changes"] if store.last_diff else [],
                },
                ensure_ascii=False,
            )
        )


async def call_memory(host, action, args):
    state = controls(host)
    if action == "get_memory_tables":
        if args:
            raise ValueError("Reading the memory tables takes no arguments")
        return memory_view(host, state.memory_tables, full=True)
    if action == "archive_memory_row":
        return await archive_row(host, args, owner_result)
    _fork_supported(host)
    binding = host.binding
    db = binding.session_store
    epoch = host._prompt_epoch
    ticket = controller = message = version = None
    async with host._scripts.lock:
        if host.binding is not binding or binding.session_store is not db or host._prompt_epoch is not epoch:
            raise ValueError("The session changed; reopen the memory tables")
        state = controls(host)
        mem = state.memory_tables
        if type(args.get("expectedRevision")) is not int or args["expectedRevision"] != mem.revision:
            raise ValueError("The memory revision changed; reload the tables")
        if action == "retry_memory_fork":
            Revision.model_validate(args)
            if binding.host_agent.is_processing:
                raise ValueError("Wait for the completed turn before retrying")
            version = variant_id(binding) if host.mode == "novel" else None
            if host.mode == "novel":
                ticket = novel_ticket(host)
            else:
                controller = binding.controller
                message = controller.conversation.get_last_assistant_message() if controller else None
                if message is None:
                    raise ValueError("No completed reply to retry")
        else:
            if action == "init_default_memory_tables":
                init = InitTemplates.model_validate(args)
                if mem.tables:
                    raise ValueError("Default templates require an empty memory store")
                new = updated(
                    mem, "manual", [{"op": "init_templates"}], tables=default_memory_templates(init.locale)
                )
            elif action == "save_memory_table_schema":
                change = SchemaChange.model_validate(args)
                tables, key = with_schema(mem, change)
                new = updated(mem, "manual", [{"op": change.op, "tableId": key}], tables=tables)
            elif action == "set_memory_table_settings":
                settings = Settings.model_validate(args)
                interval = settings.autoMemoryInterval
                new = updated(mem, 'manual', [{'op': 'settings'}], auto_mode=settings.autoMode or mem.auto_mode,
                              auto_memory_interval=mem.auto_memory_interval if interval is None else interval)
            elif action == "mutate_memory_rows":
                new = apply_ops(mem, ManualBatch.model_validate(args).ops, "manual")
            else:
                raise ValueError("Unknown memory action")
            _save_controls(host, {'memory_tables': new}, True, None, True)
    if action != 'retry_memory_fork':
        result = owner_result(host)
        host.ui_emit('state', result['state'])
        return result
    if ticket is not None:
        await finish_novel(host, ticket, retry=True)
    elif controller is not None and message is not None:
        await finish_tavern(
            host,
            controller,
            message,
            message.get_text_content(),
            retry=True,
            expected=args["expectedRevision"],
        )
    if (
        host.binding is not binding
        or binding.session_store is not db
        or host._prompt_epoch is not epoch
        or (host.mode == "novel" and variant_id(binding) != version)
    ):
        raise ValueError("The session changed during retry; reopen the memory tables")
    return owner_result(host)
