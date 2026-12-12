"""Player/agent controls backed by the bound tavern or novel director's state."""

import json
import logging
from contextvars import ContextVar

from kohakuterrarium.modules.tool.base import ToolResult
from kohakuterrarium.modules.ui_owner import OwnerArgumentError
from kohakuterrarium.terrarium.tools.context import resolve_group_context
from pydantic import TypeAdapter

from .dice import DiceArgs, PlayerRoll, SavedRoll, parse_expression, roll
from .director_state import AuthorNote, ObjectiveChange, SetNote, change_objectives
from .memory_tables import owner_overlay
from .novel import Story
from .novel_revision import LEDGER, RUN, active_revision, ledger_for
from .scene_tools import resolve_story_director
from .tavern_state import TavernSession
from .telemetry import mvu_summary
from .tool_base import DirectTool

ACTIONS = frozenset(
    {
        "get_dice_receipt",
        "roll_dice",
        "set_author_note",
        "upsert_objective",
        "delete_objective",
        "get_prompt_telemetry",
    }
)
_DICE_CALL: ContextVar[tuple[object, str] | None] = ContextVar(
    "rp_dice_call", default=None
)
_HISTORY = TypeAdapter(list[SavedRoll])


def remember_call(host, call, context):
    # Native KT sets this reserved argument, then removes it before invoking the tool.
    controller = context.controller if context is not None else None
    key = (
        call.args.get("_tool_call_id")
        if call.name == "rp_roll_dice" and getattr(controller, "_is_native_mode", False)
        else None
    )
    _DICE_CALL.set((host, key) if isinstance(key, str) and key else None)


def director_for(host):
    if host.mode != "npc":
        return host
    binding = host.binding
    if binding is None or binding.host_agent is None or binding.session_store is None:
        raise OwnerArgumentError("No active NPC session")
    group = resolve_group_context(
        binding.host_agent.executor._build_tool_context(), require_privileged=False
    )
    root = resolve_story_director(group).agent.plugins.get_plugin("roleplay")
    if (
        group.caller.agent is not binding.host_agent
        or group.caller.name != binding.agent_name
        or not root
        or not root.binding
        or root.binding.session_store is not binding.session_store
        or binding.agent_name not in root.story().cast
    ):
        raise OwnerArgumentError("This NPC does not belong to the current director")
    return root


def active_cue(host, root):
    scene = root.story().pending
    b = host.binding
    return bool(
        scene
        and b.agent_name in scene.cues
        and b.agent_name not in scene.reports
        and b.get_state("cueScene") == scene.number
        and b.get_state("cueAttempt") == scene.attempt
        and b.get_state("reportedScene") != scene.number
    )


def controls(host):
    if not host.binding or host.binding.session_store is None:
        raise OwnerArgumentError("Start a persistent story first")
    if host.mode == "tavern" and (raw := host._record()) is not None:
        return TavernSession.model_validate(raw)
    if host.mode == "novel" and host.binding.get_state("novelSettings") is not None:
        return host.story()
    raise OwnerArgumentError(
        "These controls require an active tavern or novel director"
    )


def _save_controls(host, updates, owner, extra, update_variant):
    previous = controls(host)
    state = previous.model_copy(update=updates)
    if host.mode == "tavern":
        binding = host.binding
        binding.session_store.state.put_many(
            [
                (binding._state_key("tavern"), state.model_dump()),
                *((binding._state_key(k), v) for k, v in (extra or {}).items()),
            ]
        )
    else:
        assert isinstance(state, Story)
        binding = host.binding
        rows = [
            (binding._state_key("novel"), state.model_dump()),
            *((binding._state_key(k), v) for k, v in (extra or {}).items()),
        ]
        ledger = ledger_for(binding)
        run = active_revision(binding)
        if run and owner:
            recorded = {
                {
                    "author_note": "owner_note",
                    "objectives": "owner_objectives",
                    "memory_tables": "owner_memory",
                }[key]: value
                for key, value in updates.items()
                if key in {"author_note", "objectives", "memory_tables"}
            }
            if "memory_tables" in updates and ledger:
                target = run.owner_memory or ledger.variants[ledger.activeIndex].story.memory_tables
                recorded["owner_memory"] = owner_overlay(target, previous.memory_tables, state.memory_tables)
            rows.append((binding._state_key(RUN), run.model_copy(update=recorded).model_dump()))
        if (
            ledger
            and update_variant
            and run is None
            and state.pending is None
            and state.completed == ledger.sceneNumber
        ):
            variants = list(ledger.variants)
            v = variants[ledger.activeIndex]
            version_updates = dict(updates)
            if owner and "memory_tables" in updates:
                version_updates["memory_tables"] = owner_overlay(
                    v.story.memory_tables, previous.memory_tables, state.memory_tables
                )
            variants[ledger.activeIndex] = v.model_copy(
                update={"story": v.story.model_copy(update=version_updates)}
            )
            rows.append(
                (
                    binding._state_key(LEDGER),
                    ledger.model_copy(update={"variants": variants}).model_dump(),
                )
            )
        binding.session_store.state.put_many(rows)


def _write_controls(host, updates, *, owner=True, extra=None, update_variant=True):
    _save_controls(host, updates, owner, extra, update_variant)
    view = host.ui_state()
    host.ui_emit("state", view)
    return view


def _history(root):
    if root.mode == "tavern":
        raw = root._record()
        if raw is None:
            raise OwnerArgumentError("No active tavern")
        return _HISTORY.validate_python(raw.get("dice_history", []))
    return _HISTORY.validate_python(root.binding.get_state("dice_history") or [])


def recent_dice(host):
    return [r.public() for r in reversed(_history(host)[-8:])]


def _store_roll(root, receipt):
    # No await between read and write. Reload the record rather than restoring a pre-send snapshot.
    rows = _history(root)
    idx = next((i for i, r in enumerate(rows) if r.rollId == receipt.rollId), None)
    if idx is None:
        rows.append(receipt)
    else:
        rows[idx] = receipt
    wire = [r.model_dump() for r in rows[-30:]]
    if root.mode == "tavern":
        writes = [
            (
                root.binding._state_key("tavern"),
                {**root._record(), "dice_history": wire},
            )
        ]
    else:
        writes = [(root.binding._state_key("dice_history"), wire)]
    if idx is None and receipt.replay_key:
        # Keep only the spent ID after the full receipt ages out; a delayed replay must not roll or send again.
        writes.append(
            (
                root.binding._state_key("dice-spent:" + receipt.replay_key),
                receipt.rollId,
            )
        )
    root.binding.session_store.state.put_many(writes)
    root.ui_emit("state", root.ui_state())


def _get_or_roll(root, args, actor, key, send, delivery):
    if key is not None:
        previous = next((r for r in _history(root) if r.replay_key == key), None)
        if previous:
            if (
                parse_expression(previous.expression)
                != parse_expression(args.expression)
                or previous.mode != args.mode
                or previous.dc != args.dc
                or previous.reason != args.reason
                or previous.requested_chat != send
            ):
                raise ValueError(
                    "The roll request ID already belongs to different parameters"
                )
            return previous, False
        if root.binding.get_state("dice-spent:" + key) is not None:
            raise OwnerArgumentError(
                "This request has already rolled; the receipt expired and was not rolled again"
            )
    receipt = roll(args, actor, key, send).model_copy(update={"delivery": delivery})
    _store_roll(root, receipt)
    return receipt, True


class RollDice(DirectTool):
    tool_id = "rp_roll_dice"
    tool_description = "Roll host-generated dice. To show a verified card, use a kt_roleplay.dice JSON fence containing only the returned rollId."

    def __init__(self, host):
        super().__init__()
        self.host = host

    def get_parameters_schema(self):
        return DiceArgs.model_json_schema()

    async def _execute(self, args: dict, **kwargs: object) -> ToolResult:
        host = self.host
        host.require_runtime()
        root = director_for(host)
        root.require_runtime()
        controls(root)
        if host.mode == "npc":
            if not active_cue(host, root):
                raise OwnerArgumentError(
                    "This NPC has no active cue for this scene attempt"
                )
        elif host.mode == "novel" and self.tool_id not in host._novel_phase_tools():
            raise OwnerArgumentError("Wait for a director writing turn")
        actor = host.binding.agent_name if host.mode == "npc" else "agent"
        ctx = _DICE_CALL.get()
        call_id = ctx[1] if ctx and ctx[0] is host else None
        key = (
            json.dumps(["tool", host.binding.agent_name, call_id]) if call_id else None
        )
        r, _ = _get_or_roll(
            root, DiceArgs.model_validate(args), actor, key, False, "recorded"
        )
        return ToolResult(
            output=json.dumps(
                {
                    "receipt": r.public(),
                    "display": "```kt_roleplay.dice\n"
                    + json.dumps({"rollId": r.rollId})
                    + "\n```",
                },
                ensure_ascii=False,
            )
        )


class UpdateObjective(DirectTool):
    tool_id = "rp_update_objective"
    tool_description = "Add a session objective, change its title/status/note by ID, or remove it. This does not change card-authored quests."

    def __init__(self, host):
        super().__init__()
        self.host = host

    def get_parameters_schema(self):
        return ObjectiveChange.model_json_schema()

    async def _execute(self, args: dict, **kwargs: object) -> ToolResult:
        host = self.host
        host.require_runtime()
        state = controls(host)
        if host.mode == "novel" and self.tool_id not in host._novel_phase_tools():
            raise OwnerArgumentError("Wait for a director writing turn")
        items = change_objectives(
            state.objectives, ObjectiveChange.model_validate(args)
        )
        _write_controls(host, {"objectives": items}, owner=False)
        return ToolResult(
            output=json.dumps(
                {"objectives": [i.model_dump() for i in items]}, ensure_ascii=False
            )
        )


class DeliveryUncertain(RuntimeError):
    pass


async def _send_action(agent, text):
    try:
        ran = await agent.inject_input(text, source="web")
    except Exception as exc:
        raise DeliveryUncertain(type(exc).__name__) from exc
    return "sent" if ran else "queued" if agent.is_running else "unknown"


async def call_control(host, action, args):
    root = director_for(host) if action == "get_dice_receipt" else host
    if action == "get_prompt_telemetry" and host.mode in ("tavern", "novel"):
        if args:
            raise OwnerArgumentError("Diagnostics take no arguments")
        detail = host._prompt_telemetry
        if detail is not None and host.mode == "tavern":
            detail = {**detail, "mvu": mvu_summary(controls(host))}
        return {"telemetry": detail}
    state = controls(root)
    if action == "get_dice_receipt":
        if set(args) != {"rollId"} or not isinstance(args["rollId"], str):
            raise OwnerArgumentError("Expected a rollId")
        r = next((r for r in _history(root) if r.rollId == args["rollId"]), None)
        return {"verified": r is not None, "receipt": r.public() if r else None}
    if action == "roll_dice":
        req = PlayerRoll.model_validate(args)
        agent = root.binding.host_agent
        binding = root.binding
        store = binding.session_store
        busy = req.sendToChat and (
            not root._runtime_active
            or not agent
            or not agent.is_running
            or agent.paused
            or agent.is_processing
            or (
                root.mode == "novel"
                and (root.story().pending or active_revision(binding))
            )
        )
        key = json.dumps(["player", req.requestId]) if req.requestId else None
        r, fresh = _get_or_roll(
            root,
            req,
            "player",
            key,
            req.sendToChat,
            "busy" if busy else "submitting" if req.sendToChat else "recorded",
        )
        if (
            not fresh
            and r.delivery == "submitting"
            and r.rollId not in root._dice_in_flight
        ):
            # A cancelled RPC or a process restart cannot prove whether the inbox accepted the action.
            return {"receipt": r.public(), "delivery": "unknown"}
        if fresh and r.delivery == "submitting":
            # The reservation is durable before this await. Unknown delivery is never retried implicitly.
            action_text = (
                f"[Dice Roll: {r.expression} | total={r.total} | rollId={r.rollId}]"
                + (" " + r.reason if r.reason else "")
            )
            root._dice_in_flight.add(r.rollId)
            try:
                delivery = await _send_action(agent, action_text)
            except DeliveryUncertain as exc:
                logging.getLogger(__name__).warning(
                    "Dice delivery not confirmed for %s (%s)",
                    r.rollId,
                    str(exc),
                )
                delivery = "unknown"
            finally:
                root._dice_in_flight.discard(r.rollId)
            if not root._runtime_active or root.binding is not binding or binding.session_store is not store:
                raise OwnerArgumentError(
                    "The session changed after dispatch; do not resend this roll"
                )
            r = r.model_copy(update={"delivery": delivery})
            if any(item.rollId == r.rollId for item in _history(root)):
                _store_roll(root, r)
        return {"receipt": r.public(), "delivery": r.delivery}
    if action == "set_author_note":
        note = SetNote.model_validate(args)
        return _write_controls(
            host,
            {
                "author_note": AuthorNote(
                    text=note.text,
                    once=note.once and bool(note.text),
                    revision=state.author_note.revision + 1,
                )
            },
        )
    if (
        action == "upsert_objective"
        and "title" in args
        and args["title"] is not None
        and "action" not in args
    ):
        change = ObjectiveChange.model_validate(
            {**args, "action": "update" if args.get("id") is not None else "add"}
        )
    elif action == "delete_objective" and set(args) == {"id"}:
        change = ObjectiveChange.model_validate({**args, "action": "remove"})
    else:
        raise OwnerArgumentError("Invalid objective action or arguments")
    return _write_controls(
        host, {"objectives": change_objectives(state.objectives, change)}
    )
