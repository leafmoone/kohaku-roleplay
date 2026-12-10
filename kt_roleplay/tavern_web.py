"""Open an authored card page in KT's native canvas renderer."""
from __future__ import annotations

from typing import TYPE_CHECKING

from kohakuterrarium.modules.ui_owner import OwnerArgumentError

from .chat_status_widget import (
    app_available,
    bridge_document,
    open_tavern_app,
    status_data,
)
from .tavern_state import TavernSession

if TYPE_CHECKING:
    from .runtime import RoleplayPlugin


async def open_card_web_app(plugin: RoleplayPlugin, args: dict[str, object]) -> dict[str, object]:
    if args:
        raise OwnerArgumentError('Opening a native card panel takes no arguments')
    record = plugin._record()
    play = TavernSession.model_validate(record) if record is not None else None
    if not play or not play.web_panel_ready or not play.web_panel:
        return {'opened': False, 'reason': 'no_ready_panel'}
    binding = plugin.binding
    if not plugin._runtime_active or not binding or not app_available(binding):
        return {'opened': False, 'reason': 'renderer_unavailable'}
    widget = await open_tavern_app(plugin, binding, bridge_document(play.web_panel.html), play.web_panel.title,
                                   'canvas', status_data(play, plugin._script_turn_index()))
    return ({'opened': True, 'surface': 'canvas', 'widgetId': widget} if widget else
            {'opened': False, 'reason': 'renderer_unavailable'})
