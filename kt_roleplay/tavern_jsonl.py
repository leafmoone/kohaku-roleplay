"""Translate SillyTavern text chats to and from KT's native branch journal."""

import json
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import PureWindowsPath
from uuid import uuid4

from kohakuterrarium.modules.ui_owner import OwnerArgumentError
from kohakuterrarium.session.conversation.continuation import (
    persist_branch_view,
    selected_branch_view,
)
from kohakuterrarium.session.history.replay import (
    replay_conversation,
    select_live_event_ids,
)
from kohakuterrarium.studio.node.attach.event_stream import StreamOutput

from .paths import library_dir
from .st_macros import canonical_text
from .tavern_turns import synthetic_input


def export_tavern_jsonl(events: list[dict], *, player_name: str, char_name: str) -> tuple[str, int]:
    date = datetime.now(UTC).isoformat()
    header = {'user_name': player_name, 'character_name': char_name, 'create_date': date, 'chat_metadata': {}}
    lines = [json.dumps(header, ensure_ascii=False)]
    sources = {e['event_id']: e for e in events if 'event_id' in e}
    speakers = {(e['turn_index'], e['branch_id']): e['name'] for e in events if e['type'] == 'roleplay_speaker'}
    for message in replay_conversation(events, include_metadata=True):
        role = message['role']
        text = canonical_text(message.get('content'))
        identity = message.get('metadata') or {}
        event = sources.get(identity.get('event_id'), {})
        wire = event.get('message', event)
        metadata = wire.get('metadata') or {}
        if role not in ('user', 'assistant') or not text.strip() or identity.get('compact_summary'):
            continue
        if metadata.get('kind') == 'tool_results' or (role == 'user' and synthetic_input(text, metadata)):
            continue
        speaker = speakers.get((event.get('turn_index'), event.get('branch_id')), char_name)
        name = metadata.get('name') or wire.get('name') or (player_name if role == 'user' else speaker)
        sent = metadata.get('send_date', wire.get('send_date'))
        if sent is None:
            sent = datetime.fromtimestamp(event['ts'], UTC).isoformat() if event.get('ts') is not None else date
        lines.append(json.dumps({'name': name, 'is_user': role == 'user', 'is_system': False,
                                 'send_date': sent, 'mes': text}, ensure_ascii=False))
    return '\n'.join(lines) + '\n', len(lines) - 1


@dataclass(frozen=True)
class ChatRow:
    user: bool
    text: str
    metadata: dict[str, str | int | float]


def parse_chat_rows(content: str) -> list[ChatRow]:
    result: list[ChatRow] = []
    first = True
    for number, line in enumerate(content.removeprefix('\ufeff').split('\n'), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as exc:
            raise OwnerArgumentError(f'Invalid chat JSON at line {number}: {exc.msg}') from exc
        if not isinstance(row, dict):
            raise OwnerArgumentError(f'Chat line {number} must be a JSON object')
        if first and 'mes' not in row and any(k in row for k in ('chat_metadata', 'character_name', 'user_name')):
            first = False
            continue
        first = False
        if row.get('is_system') is True:
            continue
        if type(row.get('is_user')) is not bool or not isinstance(row.get('mes'), str):
            raise OwnerArgumentError(f'Chat line {number} needs a boolean is_user and string mes')
        if not row['mes'].strip():
            continue
        metadata = {k: row[k] for k in ('name', 'send_date') if isinstance(row.get(k), str)}
        if type(row.get('send_date')) in (int, float):
            metadata['send_date'] = row['send_date']
        result.append(ChatRow(row['is_user'], row['mes'], metadata))
    if not result:
        raise OwnerArgumentError('The chat contains no player or character messages')
    return result


def export_file(binding, play) -> dict[str, object]:
    events = binding.session_store.get_events(binding.agent_name)
    selected = select_live_event_ids(events, branch_view=selected_branch_view(binding.host_agent))
    text, count = export_tavern_jsonl([e for e in events if e['event_id'] in selected],
                                      player_name=play.player.name, char_name=play.card.name)
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', play.card.name).strip(' .') or 'chat'
    if PureWindowsPath(name).is_reserved():
        name = '_' + name
    # The desktop shell drops blob downloads. Reserve the filename even across concurrent exports.
    directory = library_dir() / 'exports'
    directory.mkdir(parents=True, exist_ok=True)
    destination = directory / f'{name}.jsonl'
    suffix = 2
    while True:
        try:
            with destination.open('x', encoding='utf-8') as stream:
                stream.write(text)
            break
        except FileExistsError:
            destination = directory / f'{name}-{suffix}.jsonl'
            suffix += 1
    return {'filename': destination.name, 'content': text, 'messageCount': count, 'path': str(destination)}


async def import_messages(plugin, binding, messages: list[ChatRow]) -> None:
    agent, store, controller = binding.host_agent, binding.session_store, binding.controller
    if not agent or not controller or not store or not agent.is_running or agent.is_processing or agent.paused:
        raise OwnerArgumentError('Import requires an idle, running tavern')
    ticket = plugin.require_runtime()
    ns = binding.agent_name
    events = store.get_events(ns)
    live = select_live_event_ids(events, branch_view=selected_branch_view(agent))
    if any(e['type'] == 'user_message' and e['event_id'] in live
           and not synthetic_input(canonical_text(e.get('content')), e.get('metadata')) for e in events):
        raise OwnerArgumentError('Import requires a branch with no real player turns')
    if any(e['type'] == 'assistant_message' and not e.get('turn_index') for e in events):
        raise OwnerArgumentError('This legacy greeting cannot be replaced. Import into a new tavern instead')
    if plugin._opening_id:
        raise OwnerArgumentError('Wait for the opening to finish before importing')
    maxima: dict[int, int] = {}
    for e in events:
        if (turn := e.get('turn_index')) and (branch := e.get('branch_id')):
            maxima[turn] = max(maxima.get(turn, 0), branch)
    await agent.rewind_to(0)
    plugin.require_runtime(ticket)
    latest = plugin._record()
    if latest is None:
        raise OwnerArgumentError('The tavern closed while rewinding for import')
    plugin._clear_request_state()
    ticket = plugin.require_runtime()
    plugin._web_panel_scope = uuid4().hex
    opening_id = uuid4().hex if not messages[0].user else None
    turn = 0
    view: dict[int, int] = {}
    parents: list[tuple[int, int]] = []
    # Let KT record the imported conversation once, with the completed branch path.
    with controller.conversation.one_change():
        for i, row in enumerate(messages):
            if i == 0 or row.user:
                parents = list(view.items())
                turn += 1
                view[turn] = maxima.get(turn, 0) + 1
            branch = view[turn]
            lineage = {'turn_index': turn, 'branch_id': branch, 'parent_branch_path': parents}
            if row.user:
                meta = {**row.metadata, 'roleplayImportedUser': True}
                store.append_event(ns, 'user_message', {'content': row.text, 'metadata': meta}, **lineage)
                controller.conversation.append('user', row.text, metadata=meta)
            else:
                _, start = store.append_event(ns, 'assistant_round_start', {}, **lineage)
                meta = {**row.metadata, 'roleplayOpeningId': opening_id} if i == 0 else row.metadata
                msg = controller.conversation.append('assistant', row.text, metadata=meta)
                store.append_event(ns, 'assistant_message', {'round_start_event_id': start,
                                   'message': {**msg.to_dict(), 'metadata': meta}}, **lineage)
        agent._turn_index, agent._branch_id, agent._parent_branch_path = turn, view[turn], parents
    persist_branch_view(store, ns, view)
    plugin._save({**latest, 'openingSent': True, 'openingId': opening_id, 'greetingIndex': 0,
                  'greeting': messages[0].text if opening_id else ''})
    await agent._session_output.drain()
    plugin.require_runtime(ticket)
    notify_idle(agent)


def notify_idle(agent) -> None:
    for output in agent.output_router._secondary_outputs:
        if isinstance(output, StreamOutput):
            output._put({'type': 'idle'})
