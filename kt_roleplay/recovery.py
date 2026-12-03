"""Manually resume only unfinished work in an existing story scene."""

from kohakuterrarium.core.channel import AgentChannel
from kohakuterrarium.core.events import TriggerEvent
from kohakuterrarium.terrarium.tools.context import resolve_group_context

from .novel import SceneError
from .scene_tools import (
    collect_reports,
    ensure_actor_running,
    ensure_creature_running,
    prepare_cue,
    send_story_message,
)


async def resume_scene(plugin, number: int) -> None:
    binding = plugin.binding
    if binding is None or plugin.mode != "novel" or binding.host_agent is None:
        raise SceneError("Recovery requires a loaded novel director")
    root = binding.host_agent
    if root.is_processing or root.paused:
        raise SceneError("The director must be idle and unpaused before resuming a scene")
    context = root.executor._build_tool_context()
    group = resolve_group_context(context)
    current = plugin.story()
    if current.pending is None or current.pending.number != number:
        raise SceneError("This is not the current pending scene; refresh the session")
    store = binding.session_store
    was_running = root.is_running
    origin = plugin.require_runtime() if was_running else None
    await ensure_creature_running(group, group.caller, "Director")
    live = plugin.binding
    # Waking a stopped director replaces its dormant context once, within the same graph.
    if (live is None or live.host_agent is not root or live.session_store is not store or not root.is_running
            or (was_running and live is not binding)):
        raise SceneError('The director or pending scene changed during recovery; refresh the session')
    ticket = plugin.require_runtime(origin)
    plugin.watch_reports(context)
    scene_id = (current.pending.number, current.pending.attempt)
    def current_story():
        plugin.require_runtime(ticket)
        latest = plugin.story()
        if latest.pending is None or (latest.pending.number, latest.pending.attempt) != scene_id:
            raise SceneError('The scene changed during recovery; refresh the session')
        return latest

    current = current_story()
    story = collect_reports(context, current)
    if story is not current:
        plugin.save_story(story)
    if story.pending is None:
        raise SceneError("The scene has already completed")
    cues = story.pending.cues
    missing = [actor for actor in cues if actor not in story.pending.reports]
    if not missing:
        await root.inject_event(TriggerEvent(type="roleplay_resume", content=f"Resume pending scene {number}. Use the existing reports to adjudicate; do not start a new scene."))
        plugin.require_runtime(ticket)
        return
    deliveries = {}

    def still_needed(actor):
        pending = current_story().pending
        return actor in pending.cues and actor not in pending.reports and pending.cues[actor] == cues[actor]

    for actor in missing:
        if not still_needed(actor):
            continue
        target = await ensure_actor_running(group, actor)
        if not still_needed(actor):
            continue
        channel = context.environment.shared_channels.get(actor)
        # The KT trigger subscribes as <creature>_<channel> on its first wait.
        if not target.agent.is_processing and (
            not isinstance(channel, AgentChannel) or channel.subscribe(f"{target.name}_{actor}").empty
        ):
            cue = prepare_cue(context, group, story, actor)
            npc = target.agent.plugins.get_plugin('roleplay')
            deliveries[actor] = (cue, npc, npc.binding)
    if not deliveries:
        raise SceneError("The pending recipients are already processing; no cues were sent")
    for actor, (cue, npc, recipient) in deliveries.items():
        if not still_needed(actor):
            continue
        if (recipient is None or npc.binding is not recipient or recipient.session_store is not store
                or not npc._runtime_active or not recipient.host_agent.is_running):
            raise SceneError('The pending scene or its recipient changed during recovery; refresh the session')
        # The director's ledger (including authenticated channel history) wins over
        # a stale local acknowledgement after restart; otherwise the report tool stays hidden.
        if recipient.get_state("reportedScene") == number:
            recipient.set_state("reportedScene", None)
        await send_story_message(context, actor, cue)
        plugin.require_runtime(ticket)
