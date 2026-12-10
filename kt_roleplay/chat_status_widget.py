"""Project a completed Tavern turn into a native chat widget, not story history."""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import Iterator
from html.parser import HTMLParser
from itertools import chain, islice
from typing import TYPE_CHECKING, Literal
from uuid import uuid4

from kohakuterrarium.builtins.tools.app.documents import AppDocumentStore, app_spec
from kohakuterrarium.builtins.tools.app.hosts import parse_allowed_hosts
from kohakuterrarium.errors import RendererUnavailable
from kohakuterrarium.modules.output.event import OutputEvent
from kohakuterrarium.modules.output.widgets.service import WidgetHandle
from kohakuterrarium.modules.plugin.base import PluginContext
from kohakuterrarium.modules.ui_owner import OwnerArgumentError
from pydantic import JsonValue

from .card_state import FieldUpdate, Value
from .legacy_web import selected_message_values
from .mvu import check_value, is_described_value
from .mvu_legacy import parse_mvu_path
from .mvu_session import call_mvu
from .rp_engine import display_fragments
from .tavern_state import TavernSession

if TYPE_CHECKING:
    from .runtime import RoleplayPlugin

_HOSTS = parse_allowed_hosts(['common', 'testingcf.jsdelivr.net', 'gcore.jsdelivr.net'])
_VISUAL = frozenset(('div', 'table', 'section', 'style', 'svg', 'canvas', 'header', 'main', 'article'))
_HOST_DOM = re.compile(r'\bdocument\s*\.\s*getElementsByTagName\s*\(|\b(?:parent|top)\s*\.\s*document\b|\.\s*observe\s*\(\s*(?:window\s*\.\s*)?document\b')
_BRIDGE = r'''<script>
(() => {
  const data = () => window.kt?.data ?? {};
  const getLastMessageId = () => data().turn ?? 0;
  const getVariables = () => ({stat_data: data().stat_data ?? {}, fields: data().fields ?? {}});
  const getChatMessages = () => [{
    message_id: getLastMessageId(), role: 'assistant', name: data().char,
    data: getVariables(), variables: getVariables()
  }];
  const eventOn = (event, callback) => {
    const message = ['message_received', 'message_updated'].includes(event);
    if (message || ['data', 'mag_variable_initialized', 'mag_variable_update_ended'].includes(event)) {
      let active = true;
      const notify = () => { if (active) callback(message ? getLastMessageId() : getVariables()); };
      window.kt?.on('data', notify);
      queueMicrotask(notify);
      return {stop: () => { active = false; }};
    }
    const listener = e => callback(e.detail);
    window.addEventListener(event, listener);
    return {stop: () => window.removeEventListener(event, listener)};
  };
  const setVariable = (path, value) => window.kt.send('tavern_setvar', {path, value});
  const triggerSlash = command => {
    const match = /^\/send\s+([\s\S]+)$/.exec(command);
    if (match) return window.kt.send('tavern_chat', {text: match[1]});
    const set = /^\/setvar\s+(?:key=)?(\S+)\s+([\s\S]+)$/.exec(command);
    if (set) {
      let value = set[2];
      try { value = JSON.parse(value); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      return setVariable(set[1], value);
    }
  };
  const api = {getVariables, getChatMessages, getLastMessageId, eventOn, triggerSlash, setVariable};
  Object.assign(window, api);
  Object.assign(window.TavernHelper ??= {}, api);
})();
</script>'''


class _Markup(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.visual = False
        self.unsupported = False
        self.in_script = False
        self.fold_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == 'details':
            self.fold_depth += 1
        self.visual |= tag in _VISUAL and not self.fold_depth
        self.unsupported |= tag == 'iframe' or any(
            value and _HOST_DOM.search(value) for key, value in attrs if key.startswith('on')
        )
        self.in_script = tag == 'script'

    def handle_endtag(self, tag: str) -> None:
        if tag == 'script':
            self.in_script = False
        elif tag == 'details' and self.fold_depth:
            self.fold_depth -= 1

    def handle_data(self, data: str) -> None:
        if self.in_script and _HOST_DOM.search(data):
            self.unsupported = True


def status_document(fragments: list[str]) -> str | None:
    parts: list[str] = []
    for fragment in fragments:
        parser = _Markup()
        try:
            parser.feed(fragment)
            parser.close()
        except (ValueError, AssertionError):
            continue  # Malformed declarations are not standalone documents.
        if parser.visual and not parser.unsupported:
            parts.append(fragment[fragment.index('<'):fragment.rindex('>') + 1])
    if not parts:
        return None
    return bridge_document('\n'.join(parts))


def bridge_document(html: str) -> str:
    if head := re.match(r'\s*(?:<!doctype\s+html[^>]*>\s*)?(?:<html\b[^>]*>\s*)?<head\b[^>]*>', html, re.IGNORECASE):
        return html[:head.end()] + _BRIDGE + html[head.end():]
    if root := re.match(r'\s*(?:<!doctype\s+html[^>]*>\s*)?<html\b[^>]*>', html, re.IGNORECASE):
        return html[:root.end()] + '<head>' + _BRIDGE + '</head>' + html[root.end():]
    return '<!doctype html><html><head><meta charset="utf-8">' + _BRIDGE + '</head><body>' + html + '</body></html>'


def _leaves(tree: dict[str, JsonValue], prefix: tuple[str, ...]) -> Iterator[tuple[str, JsonValue]]:
    for key, value in tree.items():
        path = (*prefix, key)
        if isinstance(value, dict):
            yield from _leaves(value, path)
        else:
            yield ' / '.join(path), value[0] if is_described_value(value) else value


def _brief(value: JsonValue | Value) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(',', ':'))
    return text if len(text) <= 120 else text[:119] + '…'


def _status_data(play: TavernSession, turn: int | None) -> dict:
    return {'stat_data': play.mvu.values if play.mvu else {}, 'char': play.card.name, 'user': play.player.name,
            'fields': {f.key: play.values.get(f.key, f.initial) for f in play.state_fields if f.visibility == 'public'},
            'turn': turn, 'diff': (play.mvu.last_diff or {}).get('changes', []) if play.mvu else []}


def app_data(play: TavernSession, turn: int | None, surface: Literal['chat', 'canvas']) -> dict:
    data = _status_data(play, turn)
    if surface == 'canvas' and (legacy := play.legacy_opening_web):
        data['stat_data'] = selected_message_values(data['stat_data'], play.mvu_public) if legacy.mvu_read_enabled else {}
        data['diff'] = []
    return data


def _task_done(task: asyncio.Task) -> None:
    if not task.cancelled() and (error := task.exception()) is not None:
        logging.getLogger(__name__).warning('Status widget action failed: %s', error)


async def _listen(plugin: RoleplayPlugin, binding: PluginContext, handle: WidgetHandle, spec: dict, surface: Literal['chat', 'canvas']) -> None:
    agent = binding.host_agent
    if agent is None:
        return
    async for msg in handle.messages({'tavern_chat', 'tavern_setvar'}):
        if not plugin._runtime_active or plugin.binding is not binding or handle.closed:
            return
        play = TavernSession.model_validate(plugin._record())
        if surface == 'chat' and (not play.enableChatStatusWidget or play.presentationStyle == 'prose'):
            continue
        if agent.is_processing or agent.paused or not agent.is_running:
            continue
        if msg.name == 'tavern_chat':
            text = msg.data.get('text')
            if isinstance(text, str) and text.strip() and (plugin._status_turn is None or plugin._status_turn.done()):
                plugin._status_turn = asyncio.create_task(agent.inject_input(text, source='web'))
                plugin._status_turn.add_done_callback(_task_done)
            continue
        try:
            if surface == 'canvas' and play.legacy_opening_web:
                raise OwnerArgumentError('This legacy opening is read-only through the native panel')
            path = parse_mvu_path(msg.data.get('path'))
            if 'value' not in msg.data:
                raise ValueError('setvar requires a value')
            value = msg.data['value']
            check_value(value)
            if len(path) == 1 and any(f.key == path[0] for f in play.state_fields):
                if not any(f.key == path[0] and f.visibility == 'public' for f in play.state_fields):
                    raise ValueError('The state field is not public')
                plugin.apply_card_changes([FieldUpdate(key=path[0], value=value)])
            elif play.mvu is not None:
                await call_mvu(plugin, 'edit_mvu_value', {'expectedRevision': play.mvu.revision, 'op': 'set',
                                                         'path': path, 'value': value})
            else:
                raise ValueError('Unknown public state field')
            data = app_data(TavernSession.model_validate(plugin._record()), spec['data']['turn'], surface)
            await handle.update(spec={**spec, 'data': data})
        except (ValueError, OwnerArgumentError) as exc:
            await handle.update(state={'actionError': str(exc)})


def app_available(binding: PluginContext) -> bool:
    router = getattr(binding.host_agent, 'output_router', None)
    return bool(binding.widgets and router and router.ui_renderers().get('kt.app', 0) >= 1)


async def open_tavern_app(plugin: RoleplayPlugin, binding: PluginContext, html: str, title: str,
                          surface: Literal['chat', 'canvas'], data: dict) -> str | None:
    documents = AppDocumentStore()
    store = binding.session_store
    doc = documents.put(html, store, data)
    spec = app_spec(doc, _HOSTS)
    try:
        handle = await binding.widgets.open('kt.app', spec, title=title, surface=surface, fallback=title, routing='drop')
    except RendererUnavailable:
        return None
    documents.bind(handle.id, doc, store)
    if plugin._runtime_active and plugin.binding is binding:
        if surface == 'chat':
            plugin.stop_status_listener()
        else:
            plugin.stop_panel_listener()
        task = asyncio.create_task(_listen(plugin, binding, handle, spec, surface))
        if surface == 'chat':
            plugin._status_listener = task
        else:
            plugin._panel_listener = task
        task.add_done_callback(_task_done)
        await asyncio.sleep(0)  # Register the message consumer before returning the open widget.
    return handle.id


async def emit_chat_status(plugin: RoleplayPlugin, binding: PluginContext, play: TavernSession, reply: str, turn: int | None) -> None:
    router = getattr(binding.host_agent, 'output_router', None)
    if not play.enableChatStatusWidget or play.presentationStyle == 'prose' or router is None:
        return
    title = f'{play.card.name} · 状态'
    data = _status_data(play, turn)
    stats, diff, fields = data['stat_data'], data['diff'], data['fields']
    declared = [f for f in play.state_fields if f.visibility == 'public']
    names = {'char': play.card.name, 'user': play.player.name}
    if play.apply_display_regex and play.display_regex_rules and app_available(binding):
        html = status_document(display_fragments(reply, play.display_regex_rules, names))
        if html and await open_tavern_app(plugin, binding, html, title, 'chat', data):
            return
    if not (stats or fields):
        return
    rows = chain(((f.label, fields[f.key]) for f in declared), _leaves(stats, ()))
    card_fields = [{'label': label, 'value': _brief(value), 'inline': True} for label, value in islice(rows, 16)]
    if not card_fields and not diff:
        return
    changes = [' / '.join(row['path']) for row in diff[:4]]
    await router.emit(OutputEvent(type='card', id=uuid4().hex, surface='chat', interactive=False, payload={
        'title': title, 'accent': 'info', 'subtitle': f'{len(diff)} 项变更' if diff else '', 'body': ' · '.join(changes),
        'fields': card_fields,
    }))
