"""Project a completed Tavern turn into a native chat widget, not story history."""

import json
import re
from collections.abc import Iterator
from html.parser import HTMLParser
from itertools import chain, islice
from uuid import uuid4

from kohakuterrarium.builtins.tools.app.documents import AppDocumentStore, app_spec
from kohakuterrarium.builtins.tools.app.hosts import parse_allowed_hosts
from kohakuterrarium.errors import RendererUnavailable
from kohakuterrarium.modules.output.event import OutputEvent
from kohakuterrarium.modules.plugin.base import PluginContext
from pydantic import JsonValue

from .card_state import Value
from .mvu import is_described_value
from .rp_engine import display_fragments
from .tavern_state import TavernSession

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
  const triggerSlash = command => {
    const match = /^\/send\s+([\s\S]+)$/.exec(command);
    if (match) return window.kt.send('tavern_chat', {text: match[1]});
  };
  const api = {getVariables, getChatMessages, getLastMessageId, eventOn, triggerSlash};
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
    html = '\n'.join(parts)
    if head := re.match(r'\s*(?:<!doctype\s+html[^>]*>\s*)?(?:<html\b[^>]*>\s*)?<head\b[^>]*>', html, re.IGNORECASE):
        return html[:head.end()] + _BRIDGE + html[head.end():]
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


async def emit_chat_status(binding: PluginContext, play: TavernSession, reply: str, turn: int | None) -> None:
    router = getattr(binding.host_agent, 'output_router', None)
    if not play.enableChatStatusWidget or play.presentationStyle == 'prose' or router is None:
        return
    title = f'{play.card.name} · 状态'
    stats = play.mvu.values if play.mvu else {}
    diff = (play.mvu.last_diff or {}).get('changes', []) if play.mvu else []
    declared = [f for f in play.state_fields if f.visibility == 'public']
    fields = {f.key: play.values.get(f.key, f.initial) for f in declared}
    names = {'char': play.card.name, 'user': play.player.name}
    widgets = binding.widgets
    if play.apply_display_regex and play.display_regex_rules and widgets and router.ui_renderers().get('kt.app', 0) >= 1:
        html = status_document(display_fragments(reply, play.display_regex_rules, names))
        if html:
            documents = AppDocumentStore()
            store = binding.session_store
            doc = documents.put(html, store, {**names, 'turn': turn, 'stat_data': stats, 'fields': fields, 'diff': diff})
            try:
                handle = await widgets.open('kt.app', app_spec(doc, _HOSTS), title=title, surface='chat', fallback=title)
            except RendererUnavailable:
                pass  # An attached renderer can detach after the capability check.
            else:
                documents.bind(handle.id, doc, store)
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
