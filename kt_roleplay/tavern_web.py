"""Owner calls for a standalone author page, not a chat message renderer."""
from __future__ import annotations

from typing import TYPE_CHECKING

from kohakuterrarium.modules.ui_owner import OwnerArgumentError

from .card_state import public_fields
from .chat_status_widget import (
    app_available,
    app_data,
    bridge_document,
    open_tavern_app,
)
from .gameplay import Actions
from .legacy_plugins import LegacyWebRequest
from .legacy_web import OpeningCounterWrite, legacy_web_message
from .mvu import public_values
from .panels import public_panels
from .tavern_state import TavernSession

if TYPE_CHECKING:
    from .runtime import RoleplayPlugin


WEB_ACTIONS = frozenset({'open_card_web_app', 'card_web_panel', 'card_web_state', 'card_web_gameplay', 'card_web_plugin_request',
                         'card_web_mvu_counter'})


async def call_web_panel(plugin: RoleplayPlugin, action: str, args: dict[str, object]) -> dict:
    record = plugin._record()
    play = TavernSession.model_validate(record) if record is not None else None
    scope = plugin._web_panel_scope
    if action == 'open_card_web_app':
        if args:
            raise OwnerArgumentError('Opening a native card panel takes no arguments')
        if not play or not play.web_panel_ready or not play.web_panel or not scope:
            return {'opened': False, 'reason': 'no_ready_panel'}
        binding = plugin.binding
        if not plugin._runtime_active or not binding or not app_available(binding):
            return {'opened': False, 'reason': 'renderer_unavailable'}
        data = app_data(play, plugin._script_turn_index(), 'canvas')
        widget = await open_tavern_app(plugin, binding, bridge_document(play.web_panel.html), play.web_panel.title, 'canvas', data)
        return ({'opened': True, 'surface': 'canvas', 'widgetId': widget} if widget else
                {'opened': False, 'reason': 'renderer_unavailable'})
    if play is None or play.web_panel is None or not play.web_panel_ready or not scope:
        raise OwnerArgumentError('This tavern has no ready card web panel')
    if action == 'card_web_panel':
        if args:
            raise OwnerArgumentError('The opening web panel does not take arguments')
        panel = {**play.web_panel.model_dump(), 'panelScope': scope}
        if not plugin._runtime_active:
            panel['readOnly'] = True
        if legacy := play.legacy_opening_web:
            panel['legacyOpening'] = plugin._opening_web_message(play, legacy.values)
            panel['legacyMarker'] = legacy.marker
            if plugin._opening_counter_value(play) is not None and play.mvu and legacy.counter:
                panel['legacyOpening'] = plugin._opening_web_message(play, play.mvu.values)
                panel['legacyMvuCounter'] = {'messageId': 0, **legacy.counter.model_dump(),
                                             'revision': legacy.counter_revision}
            if latest := play.legacy_reply_web:
                panel['legacyLatest'] = legacy_web_message(latest.turn, latest.text, latest.values, play.mvu_public)
            if legacy.mvu_read_enabled and any(
                panel[key]['data']['stat_data'] for key in ('legacyOpening', 'legacyLatest') if key in panel
            ):
                panel['legacyMvuRead'] = {'mode': 'kt-message-stat-data-v1'}
        return panel
    if args.get('panelScope') != scope:
        raise OwnerArgumentError('The card web panel session changed; open the panel again')
    payload = {key: value for key, value in args.items() if key != 'panelScope'}
    if action == 'card_web_mvu_counter':
        return await plugin._write_opening_counter(OpeningCounterWrite.model_validate(payload), scope)
    if action == 'card_web_plugin_request':
        call = LegacyWebRequest.model_validate(payload).to_plugin_request()
        if play.legacy_opening_web is not None and call.method != 'GET':
            raise OwnerArgumentError('The legacy opening page is read-only')
        return await plugin._request_legacy_plugin(call, scope)
    if action == 'card_web_gameplay':
        if play.legacy_opening_web is not None:
            raise OwnerArgumentError('The legacy opening page is read-only')
        agent = plugin.binding.host_agent if plugin.binding else None
        if agent and agent.is_processing:
            raise OwnerArgumentError('Wait for this tavern before using a card web action')
        plugin.apply_gameplay_actions(Actions.model_validate(payload).actions)
        play = TavernSession.model_validate(plugin._record())
    elif payload:
        raise OwnerArgumentError('The card web state does not take arguments')
    return {'fields': public_fields(play.state_fields, play.values),
            'panels': public_panels(play.native_panels, play.state_fields, play.values),
            'mvu': public_values(play.mvu.values, play.mvu_public) if play.mvu else []}
