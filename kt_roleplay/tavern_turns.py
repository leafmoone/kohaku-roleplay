"""Read Tavern turns from KT's native branch journal."""

from dataclasses import dataclass

from kohakuterrarium.modules.plugin.base import PluginContext
from kohakuterrarium.session.history.replay import select_live_event_ids

from .st_macros import canonical_text

CONTINUE_INPUT = ('[OOC: Continue seamlessly from your previous reply without repeating what was already written '
                  'and without speaking or acting for the player.]')


SPEAKER_SOURCE = 'roleplay:speaker:'
_SPEAKER_PREFIX = '[OOC: Room speaker — '
_SPEAKER_SUFFIX = ']'


def speaker_input(name: str, others: list[str], player: str, entry_context: str, is_first_entry: bool, note: str) -> str:
    present = ', '.join([*others, player])
    lines = [f'Focus this reply beat on {name} in the ongoing shared scene alongside {present}.',
             'Keep the others present and responsive; do not replace anyone or reset the scene.']
    if is_first_entry:
        lines.append(f'Weave in {name}’s arrival: {entry_context}' if entry_context else
                     f'Bridge {name}’s arrival naturally into the current location and conversation.')
    if note:
        lines.append(f'Direction for this beat: {note}')
    lines.append(f'Never speak or act for {player}.')
    return _SPEAKER_PREFIX + ' '.join(lines) + _SPEAKER_SUFFIX


def synthetic_input(text: str, metadata: dict | None) -> bool:
    if (metadata or {}).get('roleplayImportedUser'):
        return False
    return text == CONTINUE_INPUT or (text.startswith(_SPEAKER_PREFIX) and text.endswith(_SPEAKER_SUFFIX))


def generation_trigger(binding: PluginContext) -> str:
    turn = binding.host_agent.running_turn if binding.host_agent is not None else None
    if turn is not None and any(item.event.type == 'user_input' and (item.event.context or {}).get('rerun')
                                for item in turn.run):
        return 'swipe'
    history = binding.controller.conversation.get_messages() if binding.controller else ()
    player = next((m for m in reversed(history) if m.role == 'user' and not (m.metadata or {}).get('kind')), None)
    return 'continue' if player and synthetic_input(player.get_text_content(), player.metadata) else 'normal'


@dataclass(frozen=True)
class TavernTurn:
    index: int
    branch: int
    event_id: int
    player: str
    reply: str
    is_player_turn: bool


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
        if event['type'] == 'user_message' and not synthetic_input(canonical_text(event.get('content')), event.get('metadata')):
            return None
        if (event['type'] == 'assistant_message' and event.get('turn_index') and event.get('branch_id')
                and (event['message'].get('metadata') or {}).get('roleplayOpeningId') == opening_id):
            opening = event['turn_index']
    return opening


def completed_turns(events: list[dict], view: dict[int, int], pending: tuple[int, int, str] | None) -> list[TavernTurn]:
    live = select_live_event_ids(events, branch_view=view)
    players: dict[tuple[int, int], tuple[int, str, bool]] = {}
    replies: dict[tuple[int, int], str] = {}
    for row in events:
        turn, branch = row.get('turn_index'), row.get('branch_id')
        event_id = row.get('event_id')
        if not isinstance(event_id, int) or event_id not in live or not isinstance(turn, int) or not isinstance(branch, int) or turn <= 0:
            continue
        key = (turn, branch)
        if row.get('type') == 'user_message':
            text = canonical_text(row.get('content'))
            players.setdefault(key, (event_id, text, not synthetic_input(text, row.get('metadata'))))
        elif row.get('type') == 'assistant_message' and has_completed_reply(message := row.get('message') or {}):
            replies[key] = canonical_text(message['content'])
    if pending is not None:
        turn, branch, reply = pending
        replies[turn, branch] = reply
    return [TavernTurn(turn, branch, event_id, player, replies[turn, branch], is_player)
            for (turn, branch), (event_id, player, is_player) in sorted(players.items()) if (turn, branch) in replies]
