"""Prepare a tavern snapshot without publishing or writing the session."""
from collections.abc import Callable
from pathlib import Path

from kohakuterrarium.modules.ui_owner import OwnerArgumentError

from .card_scripts import CardScript
from .cards import ParsedCard
from .library import card_scripts_default
from .lore import LoreBook
from .mvu import MvuInit, inspect_initializers, is_initializer
from .mvu_legacy import split_opening, strip_ui_markers
from .mvu_settlement import settle_mvu_candidate
from .persona_library import resolve_player_persona
from .portraits import rules_for
from .projections import Player, expand
from .script_session import SessionScripts, approved
from .tavern_state import Play, TavernSession
from .worldbook_library import (
    WorldbookReference,
    default_worldbook_for_play,
    worldbook_for_play,
)

SCRIPT_CLOCK_UNAVAILABLE = 'Card scripts require a KT host with a persisted conversation turn counter'
WorldbookSnapshot = tuple[WorldbookReference | None, LoreBook | None]


def resolve_tavern_worldbook(directory: Path, choice: Play) -> WorldbookSnapshot:
    if 'worldbookId' not in choice.model_fields_set:
        return default_worldbook_for_play(directory, choice.cardId)
    return worldbook_for_play(directory, choice.worldbookId) if choice.worldbookId is not None else (None, None)


def resolve_tavern_player(directory: Path, choice: Play) -> tuple[Player, str | None]:
    name, description, persona_id = resolve_player_persona(
        directory, persona_id=choice.personaId, persona_id_set='personaId' in choice.model_fields_set,
        explicit_name=choice.player.name if choice.player else None,
        explicit_description=choice.player.description if choice.player else None,
        card_id=choice.cardId, fallback_name='Player',
    )
    return Player(name=name, description=description), persona_id


def card_scripts_unavailable(scripts: list[CardScript], mvu: MvuInit | None) -> OwnerArgumentError:
    detail = ', '.join(f'{script.id}: {script.issue}' for script in scripts if script.enabled and script.issue)
    if mvu is None:
        message = 'Card scripts need variables from an [InitVar] entry'
    elif detail:
        message = 'No enabled card script can run'
    else:
        message = 'This card has no enabled compatible scripts'
    return OwnerArgumentError(f'{message} ({detail})' if detail else message)


async def prepare_tavern_opening(
    directory: Path, choice: Play, card: ParsedCard, *, prepared_worldbook: WorldbookSnapshot | None,
    player_snapshot: tuple[Player, str | None], has_script_clock: Callable[[], bool], ensure_current: Callable[[], None],
) -> tuple[TavernSession, bool]:
    greetings = [card.fields.first_mes, *card.fields.alternate_greetings]
    if choice.greetingIndex >= len(greetings):
        raise OwnerArgumentError('Opening index is out of range')
    book_ref, book = prepared_worldbook if prepared_worldbook is not None else resolve_tavern_worldbook(directory, choice)
    lore = card.lore
    mvu = inspect_initializers(card.book)
    opening = greetings[choice.greetingIndex]
    legacy_mvu = False
    block = None
    opening_seeded = False
    # Split the opening's own UpdateVariable block; a trailing UI marker is tolerated.
    opening, block = split_opening(opening)
    opening = strip_ui_markers(opening)
    if block is not None and mvu is None:
        # The card seeds its variables through the opening block (no [initvar] entry).
        mvu = MvuInit(values={})
        opening_seeded = True
    if mvu is not None and lore is not None:
        lore = lore.model_copy(update={'entries': [
            entry.model_copy(update={'enabled': False}) if is_initializer(entry.comment, entry.name) else entry
            for entry in lore.entries
        ]})
    if mvu is not None:
        directions = [card.fields.mes_example, card.fields.system_prompt, card.fields.post_history_instructions]
        if lore is not None:
            directions.extend(entry.content for entry in lore.entries if entry.enabled)
        legacy_mvu = block is not None or any(
            '<UpdateVariable>' in text and ('_.' in text or '<JSONPatch>' in text) for text in directions
        )
    script_host_ok = has_script_clock()
    scripts = card.scripts
    enable_requested = (choice.enableCardScripts if 'enableCardScripts' in choice.model_fields_set
                        else script_host_ok and mvu is not None and any(s.enabled for s in scripts)
                        and card_scripts_default(directory))
    script_card_ok = mvu is not None and any(s.enabled and not s.issue for s in scripts)
    if choice.enableCardScripts and not script_host_ok:
        raise OwnerArgumentError(SCRIPT_CLOCK_UNAVAILABLE)
    if choice.enableCardScripts and not script_card_ok:
        raise card_scripts_unavailable(scripts, mvu)
    enable_scripts = enable_requested and script_host_ok and script_card_ok
    script_state = SessionScripts(clock='turn', approved=enable_scripts,
                                  button_receipts_current=True)
    if block is not None and mvu is not None:
        try:
            listeners = approved(scripts, script_state) if enable_scripts else []
            mvu, script_state = await settle_mvu_candidate(mvu, script_state, block, listeners, 'opening',
                                                           create=opening_seeded)
        except (ValueError, RecursionError):
            if opening_seeded:
                mvu = None  # The opening-seeded tree failed to settle; stay dormant.
            else:
                mvu = mvu.model_copy(update={'issues': {**mvu.issues, 'invalid_opening_update': 1}})
        ensure_current()
    web_panel = card.web_panel or next(
        (r.panel for r in card.opening_panels if r.marker in greetings[choice.greetingIndex]), None)
    player, persona_id = player_snapshot
    return TavernSession(
        cardId=choice.cardId, card=card.fields, player=player, personaId=persona_id,
        enableStoryChoices=choice.enableStoryChoices, presentationStyle=choice.presentationStyle,
        greeting=expand(opening, card.fields.name, player.name, ''),
        lore=lore, worldbook=book, worldbookRef=book_ref, notes='', greetingIndex=choice.greetingIndex,
        hasPortrait=card.portrait is not None, portrait_rules=rules_for(card.portraits), state_fields=card.state_fields,
        media=card.media, media_issues=card.media_issues, scene_media_rules=card.scene_media_rules,
        native_panels=card.native_panels, invalid_native_panels=card.invalid_native_panels,
        mvu=mvu, mvu_legacy=legacy_mvu,
        gameplay_pack=card.gameplay_pack, web_panel=web_panel, web_panel_ready=web_panel is None,
        scripts=scripts,
        script_state=script_state, display_regex_rules=card.display_regex_rules,
    ), enable_scripts
