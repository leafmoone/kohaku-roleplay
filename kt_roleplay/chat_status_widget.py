"""Project a completed Tavern turn into a native chat widget, not story history."""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import Iterable, Iterator
from decimal import Decimal
from html import escape
from html.parser import HTMLParser
from typing import TYPE_CHECKING, Literal
from uuid import uuid4

from kohakuterrarium.builtins.tools.canvas.hosts import parse_allowed_hosts
from kohakuterrarium.builtins.tools.canvas.page import page_spec
from kohakuterrarium.errors import RendererUnavailable
from kohakuterrarium.modules.output.event import OutputEvent
from kohakuterrarium.modules.output.widgets.service import WidgetHandle
from kohakuterrarium.modules.plugin.base import PluginContext
from kohakuterrarium.modules.ui_owner import OwnerArgumentError
from pydantic import JsonValue

from .card_state import FieldUpdate, Value
from .mvu import check_value
from .mvu_legacy import parse_mvu_path
from .mvu_session import call_mvu, current_answer
from .rp_engine import display_fragments, display_rules
from .tavern_state import TavernSession, effective_tavern_state_fields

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


def status_data(play: TavernSession, turn: int | None) -> dict:
    mvu = play.mvu
    attempt = (mvu.last_attempt or {}) if mvu else {}
    diff = (mvu.last_diff or {}) if mvu else {}
    failed = attempt.get('ok') is False
    # A failed or no-op settlement keeps the previous journal entry for editing and rollback.
    current = (mvu is not None and not failed and diff.get('revision', mvu.revision) == mvu.revision
               and diff.get('turn', mvu.settled_turn) in (None, turn)
               and (diff.get('source') != 'opening' or turn == play.openingTurn)
               and (not attempt.get('at') or diff.get('at', attempt['at']) == attempt['at']))
    return {'stat_data': mvu.values if mvu else {}, 'char': play.card.name, 'user': play.player.name,
            'fields': {f.key: play.values.get(f.key, f.initial) for f in effective_tavern_state_fields(play) if f.visibility == 'public'},
            'turn': turn, 'diff': diff.get('changes', []) if current else [],
            'settlement_failed': failed, 'settlement_error': str(attempt.get('error') or '') if failed else ''}


_StatusRow = tuple[str, str]
_Group = dict[str, JsonValue] | list[JsonValue]


def _value_text(value: JsonValue | Value) -> str:
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def _leaves(tree: _Group, prefix: tuple[str, ...]) -> Iterator[_StatusRow]:
    for key, value in (tree.items() if isinstance(tree, dict) else enumerate(tree)):
        path = (*prefix, str(key))
        if isinstance(value, (dict, list)) and value:
            yield from _leaves(value, path)
        else:
            yield ' / '.join(path), _value_text(value)


def _change_row(row: dict) -> _StatusRow:
    old, new = row.get('before', '—'), row.get('after', '—')
    change = f'{_value_text(old)} → {_value_text(new)}'
    if type(old) in (int, float) and type(new) in (int, float):
        delta = Decimal(str(new)) - Decimal(str(old))
        change += f' ({delta:+})'
    return ' / '.join(row['path']), change


_STATUS_HEAD = '''<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root { color-scheme: light dark; --line: color-mix(in srgb, currentColor 14%, transparent); }
body { margin: 0; font: 14px/1.55 system-ui, sans-serif; overflow-wrap: anywhere; }
section, details, aside { border: 1px solid var(--line); border-radius: 10px; margin: 8px 0; }
summary, h3, aside { padding: 9px 12px; margin: 0; font-size: inherit; font-weight: 600; }
summary { cursor: pointer; } small { opacity: .7; font-weight: 400; }
dl { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 10px; padding: 8px 12px 12px; margin: 0; }
.item { min-width: 0; padding: 6px 9px; border: 1px solid var(--line); border-radius: 7px; background: color-mix(in srgb, currentColor 3%, transparent); }
.item.wide { grid-column: 1 / -1; }
dt { font-size: 12px; line-height: 1.35; opacity: .74; margin: 0 0 2px; }
dd { margin: 0; white-space: pre-wrap; font-variant-numeric: tabular-nums; }
@media (max-width: 420px) { dl { grid-template-columns: minmax(0, 1fr); } }
.changes { background: color-mix(in srgb, #369a83 9%, transparent); }
aside { background: color-mix(in srgb, #e79219 15%, transparent); border-color: #e79219; }
</style></head><body>'''


def _rows_html(rows: Iterable[_StatusRow]) -> str:
    parts = ['<dl>']
    for label, value in rows:
        style = 'item wide' if len(value) > 60 or '\n' in value else 'item'
        parts.append(f'<div class="{style}"><dt>{escape(label)}</dt><dd>{escape(value)}</dd></div>')
    return ''.join(parts) + '</dl>'


def _status_html(warning: str, changes: list[_StatusRow], scalars: list[_StatusRow],
                 groups: dict[str, _Group], touched: set[str]) -> str:
    parts = [_STATUS_HEAD]
    if warning:
        parts.append(f'<aside role="alert">{escape(warning)}</aside>')
    elif changes:
        parts.append(f'<section class="changes"><h3>本轮变更 · {len(changes)}</h3>{_rows_html(changes)}</section>')
    if scalars:
        parts.append(f'<section><h3>当前状态</h3>{_rows_html(scalars)}</section>')
    for key, group in groups.items():
        opened = ' open' if key in touched else ''
        parts.append(f'<details{opened}><summary>{escape(key)} <small>· {len(group)} 项</small></summary>'
                     f'{_rows_html(_leaves(group, ()))}</details>')
    return ''.join(parts) + '</body></html>'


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
            path = parse_mvu_path(msg.data.get('path'))
            if 'value' not in msg.data:
                raise ValueError('setvar requires a value')
            value = msg.data['value']
            check_value(value)
            field = next((f for f in effective_tavern_state_fields(play) if len(path) == 1 and f.key == path[0]), None)
            if field is not None:
                if field.visibility != 'public':
                    raise ValueError('The state field is not public')
                plugin.apply_card_changes([FieldUpdate(key=path[0], value=value)])
            elif play.mvu is not None:
                await call_mvu(plugin, 'edit_mvu_value', {'expectedRevision': play.mvu.revision, 'op': 'set',
                                                         'path': path, 'value': value})
            else:
                raise ValueError('Unknown public state field')
            data = status_data(TavernSession.model_validate(plugin._record()), spec['data']['turn'])
            await handle.update(spec={**spec, 'data': data})
        except (ValueError, OwnerArgumentError) as exc:
            await handle.update(state={'actionError': str(exc)})


def app_available(binding: PluginContext) -> bool:
    router = getattr(binding.host_agent, 'output_router', None)
    return bool(binding.widgets and router and router.ui_renderers().get('kt.app', 0) >= 1)


async def open_tavern_app(plugin: RoleplayPlugin, binding: PluginContext, html: str, title: str,
                          surface: Literal['chat', 'canvas'], data: dict | None) -> str | None:
    store = binding.session_store
    artifact = ''
    if store is not None:
        artifact = f'roleplay/{uuid4().hex}.html'
        await asyncio.to_thread(store.write_artifact, artifact, html.encode('utf-8'))
    spec = page_spec(html, store, artifact, data, _HOSTS if data is not None else ())
    try:
        handle = await binding.widgets.open('kt.app', spec, title=title, surface=surface, fallback=title, routing='drop')
    except RendererUnavailable:
        return None
    if plugin._runtime_active and plugin.binding is binding:
        if surface == 'chat':
            plugin.stop_status_listener()
        else:
            plugin.stop_panel_listener()
        if data is None:
            return handle.id  # Static status snapshots have no script bridge or write actions.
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
    html = None
    available = app_available(binding)
    rules = display_rules(play.display_regex_rules, play.preset)
    if play.apply_display_regex and rules and available:
        names = {'char': play.card.name, 'user': play.player.name}
        epoch = plugin._prompt_epoch
        controller = binding.controller
        if controller is None or controller.answer is None or binding.host_agent is None:
            return
        message, running = controller.answer, binding.host_agent.running_turn
        html = await asyncio.to_thread(lambda: status_document(display_fragments(reply, rules, names)))
        if (not plugin._runtime_active or plugin._prompt_epoch is not epoch or plugin.binding is not binding
                or binding.controller is not controller or not current_answer(binding, controller, message, running)):
            return
        record = plugin._record()
        if record is None:
            return
        latest = TavernSession.model_validate(record)
        if (latest.cardId != play.cardId or latest.openingId != play.openingId
                or not latest.enableChatStatusWidget or latest.presentationStyle == 'prose'):
            return
        if (not latest.apply_display_regex or names != {'char': latest.card.name, 'user': latest.player.name}
                or rules != display_rules(latest.display_regex_rules, latest.preset)):
            html = None
        play = latest
    title = f'{play.card.name} · 状态'
    data = status_data(play, turn)
    if html and await open_tavern_app(plugin, binding, html, title, 'chat', data):
        return
    stats, diff, fields = data['stat_data'], data['diff'], data['fields']
    warning = f"本轮变量结算失败（状态未更新）：{data['settlement_error']}" if data['settlement_failed'] else ''
    if not (stats or fields or warning or diff):
        return
    changes = [_change_row(row) for row in diff]
    scalars = [(f.label, _value_text(fields[f.key])) for f in effective_tavern_state_fields(play) if f.key in fields]
    groups: dict[str, _Group] = {}
    for key, value in stats.items():
        if isinstance(value, (dict, list)):
            groups[key] = value
        else:
            scalars.append((key, _value_text(value)))
    if available:
        touched = {row['path'][0] for row in diff if row['path']}
        html = _status_html(warning, changes, scalars, groups, touched)
        if await open_tavern_app(plugin, binding, html, title, 'chat', None):
            return
    rows = [*changes, *scalars]
    for key, group in groups.items():
        rows.extend(_leaves(group, (key,)))
    await router.emit(OutputEvent(type='card', id=uuid4().hex, surface='chat', interactive=False, payload={
        'title': title, 'accent': 'warning' if warning else 'info', 'body': warning,
        'subtitle': f'{len(diff)} 项变更' if diff else '',
        'fields': [{'label': label, 'value': value, 'inline': True} for label, value in rows],
    }))
