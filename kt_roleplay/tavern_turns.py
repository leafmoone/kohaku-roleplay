"""Read Tavern turns from KT's native branch journal."""

from dataclasses import dataclass

from kohakuterrarium.modules.plugin.base import PluginContext
from kohakuterrarium.session.history.replay import select_live_event_ids

from .st_macros import canonical_text

CONTINUE_INPUT = ('[OOC: Continue seamlessly from your previous reply without repeating what was already written '
                  'and without speaking or acting for the player.]')


def generation_trigger(binding: PluginContext) -> str:
    agent = binding.host_agent
    if getattr(agent, '_branch_id', 1) > 1:
        return 'swipe'
    history = binding.controller.conversation.get_messages() if binding.controller else ()
    player = next((m for m in reversed(history) if m.role == 'user' and not (m.metadata or {}).get('kind')), None)
    return 'continue' if player and player.get_text_content() == CONTINUE_INPUT else 'normal'


@dataclass(frozen=True)
class TavernTurn:
    index: int
    branch: int
    event_id: int
    player: str
    reply: str

    @property
    def is_player_turn(self) -> bool:
        return self.player != CONTINUE_INPUT


def has_completed_reply(message: dict) -> bool:
    return (message.get('role') == 'assistant' and bool(message.get('content'))
            and not message.get('tool_calls') and not message.get('function_call'))


def greeting_turn(events: list[dict], view: dict[int, int], opening_id: str | None) -> int | None:
    if not opening_id:
        return None
    live = select_live_event_ids(events, branch_view=view)
    opening = None
    for event in events:
        if event.get('event_id') not in live:
            continue
        if event['type'] == 'user_message' and canonical_text(event.get('content')) != CONTINUE_INPUT:
            return None
        if (event['type'] == 'assistant_message' and event.get('turn_index') and event.get('branch_id')
                and (event['message'].get('metadata') or {}).get('roleplayOpeningId') == opening_id):
            opening = event['turn_index']
    return opening


def completed_turns(events: list[dict], view: dict[int, int], pending: tuple[int, int, str] | None) -> list[TavernTurn]:
    live = select_live_event_ids(events, branch_view=view)
    players: dict[tuple[int, int], tuple[int, str]] = {}
    replies: dict[tuple[int, int], str] = {}
    for row in events:
        turn, branch = row.get('turn_index'), row.get('branch_id')
        event_id = row.get('event_id')
        if not isinstance(event_id, int) or event_id not in live or not isinstance(turn, int) or not isinstance(branch, int) or turn <= 0:
            continue
        key = (turn, branch)
        if row.get('type') == 'user_message':
            players.setdefault(key, (event_id, canonical_text(row.get('content'))))
        elif row.get('type') == 'assistant_message' and has_completed_reply(message := row.get('message') or {}):
            replies[key] = canonical_text(message['content'])
    if pending is not None:
        turn, branch, reply = pending
        replies[turn, branch] = reply
    return [TavernTurn(turn, branch, event_id, player, replies[turn, branch])
            for (turn, branch), (event_id, player) in sorted(players.items()) if (turn, branch) in replies]
