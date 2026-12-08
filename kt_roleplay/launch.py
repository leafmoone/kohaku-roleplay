"""Start roleplay sessions through Studio on the local single-user host."""

from asyncio import to_thread
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import FileResponse
from kohakuterrarium.api.auth.dependencies import get_auth_config
from kohakuterrarium.api.ext import current_service, require_admin, studio
from kohakuterrarium.core.events import TriggerEvent
from kohakuterrarium.modules.ui_owner import OwnerArgumentError
from kohakuterrarium.studio.sessions.lifecycle import rename_session
from kohakuterrarium.studio.studio import Studio
from kohakuterrarium.terrarium import LocalTerrariumService, TerrariumService
from kohakuterrarium.terrarium.creature.ops import wire_creature_on_engine
from kohakuterrarium.terrarium.tools.context import resolve_group_context
from pydantic import Field

from .cast import (
    RESERVED_ACTORS,
    NovelSettings,
    WorldbookSnapshot,
    clean_node_name,
    director_recipe,
    member_from_card,
    taken_actor_names,
    unique_actor_name,
)
from .cast_tools import add_cast_node
from .charx import read_charx_image
from .default_narrator import (
    DEFAULT_NARRATOR_ASSET,
    DEFAULT_NARRATOR_ID,
    card_voice,
    default_narrator_narrator,
)
from .gameplay_pack import GameplayPackUnavailable, tavern_creature
from .library import CardNotFound, get_card, original_card
from .novel import (
    PLAYER,
    Chapter,
    CharacterSheet,
    PlayerMode,
    Story,
    sheet_from_fields,
    split_choices,
)
from .paths import library_dir
from .persona_library import PersonaId, PersonaNotFound, resolve_player_persona
from .preset_library import PresetNotFound, default_preset_for_card, preset_for_session
from .rp_engine import PresentationStyle, effective_story_choices
from .runtime import RoleplayPlugin
from .tavern_opening import resolve_tavern_player, resolve_tavern_worldbook
from .tavern_state import Arguments, Play
from .worldbook_library import WorldbookNotFound, worldbook_for_play

ServiceDep = Annotated[TerrariumService, Depends(current_service)]


def local_host(request: Request, service: ServiceDep) -> None:
    if get_auth_config(request).multi_user_enabled or not isinstance(service, LocalTerrariumService):
        raise HTTPException(403, "Roleplay launch requires a local single-user Studio host")


router = APIRouter(dependencies=[Depends(require_admin), Depends(local_host)])
StudioDep = Annotated[Studio, Depends(studio)]


class NovelStart(Arguments):
    presetId: str | None = Field(default=None, min_length=1)
    cardIds: list[str] = Field(min_length=1, max_length=32)
    name: str | None = None
    narratorCardId: str | None = None
    styleCardId: str | None = None
    worldbookIds: list[str] = Field(default_factory=list, max_length=8)
    includeCardLore: bool = False
    enableStoryChoices: bool = True
    presentationStyle: PresentationStyle = 'interactive'
    personaId: PersonaId | None = None
    playerMode: PlayerMode = "protagonist"
    playerName: str = Field(default="Player", max_length=80)
    playerPersona: str = Field(default="", max_length=4000)
    premise: str = Field(default="", max_length=8000)
    sheetHint: str = Field(default="", max_length=1000)
    prologueTitle: str = Field(default="", max_length=200)
    prologueText: str = Field(default="", max_length=20000)
    prologuePrompt: str = Field(default="", max_length=4000)


def _library_card(key: str):
    try:
        return get_card(library_dir(), key)
    except CardNotFound as exc:
        raise HTTPException(404, f"Character card not found: {key}") from exc


async def _snapshot_preset(key: str | None):
    if key is None:
        return None
    try:
        return await to_thread(preset_for_session, library_dir(), key)
    except PresetNotFound as exc:
        raise HTTPException(404, 'The selected preset is no longer in the library') from exc


@router.post("/taverns")
async def start_tavern(body: Play, host: StudioDep) -> dict[str, str]:
    card = _library_card(body.cardId)
    if body.greetingIndex > len(card.fields.alternate_greetings):
        raise HTTPException(422, "Opening index is out of range")
    try:
        book = resolve_tavern_worldbook(library_dir(), body)
    except WorldbookNotFound as exc:
        raise HTTPException(404, "The selected worldbook is no longer in the library") from exc
    try:
        player = await to_thread(resolve_tavern_player, library_dir(), body)
    except PersonaNotFound as exc:
        raise HTTPException(404, 'The selected persona is no longer in the library') from exc
    preset_id = body.presetId if 'presetId' in body.model_fields_set else await to_thread(default_preset_for_card, library_dir(), body.cardId)
    preset = await _snapshot_preset(preset_id)
    try:
        creature = tavern_creature(card.gameplay_pack)
    except GameplayPackUnavailable as exc:
        raise HTTPException(409, str(exc)) from exc
    session = await host.sessions.start_creature(creature, name=card.fields.name)
    sid = session.session_id
    try:
        entry = host.sessions.find_creature(sid, session.creatures[0]["creature_id"])
        plugin = entry.agent.plugins.get_plugin("roleplay")
        if not isinstance(plugin, RoleplayPlugin) or plugin.mode != "tavern":
            raise OwnerArgumentError("The selected creature did not load the tavern plugin")
        plugin.check_isolation(entry.agent, (card.gameplay_pack.name,) if card.gameplay_pack else ())
        await plugin.ui_call("start_tavern", {**body.model_dump(exclude_unset=True), 'presetId': preset_id}, None,
                             prepared_worldbook=book, prepared_preset=preset, prepared_player=player)
        return {"sessionId": sid, "creatureId": entry.creature_id}
    except Exception:
        await host.sessions.end(sid)
        raise


@router.get("/default-narrator.png", response_class=FileResponse)
async def default_narrator_portrait() -> FileResponse:
    return FileResponse(DEFAULT_NARRATOR_ASSET, media_type="image/png")


@router.get("/novel-media/{session_id}/{actor}")
async def novel_media(session_id: str, actor: str, key: str, host: StudioDep) -> Response:
    try:
        root = host.sessions.find_creature(session_id, "root")
    except KeyError as exc:
        raise HTTPException(404, "Novel media not found") from exc
    plugin = root.agent.plugins.get_plugin("roleplay")
    if isinstance(plugin, RoleplayPlugin) and plugin.mode == "novel" and plugin.novel is not None:
        for member in plugin.novel.members(plugin.binding):
            if member.actor != actor:
                continue
            if asset := next((asset for asset in member.media if asset.key == key), None):
                try:
                    original = await to_thread(original_card, library_dir(), member.cardId)
                    image = await to_thread(read_charx_image, original, asset.member)
                except (CardNotFound, ValueError) as exc:
                    raise HTTPException(404, "Novel media not found") from exc
                return Response(image, media_type="image/png")
    raise HTTPException(404, "Novel media not found")


@router.post("/novels")
async def start_novel(body: NovelStart, host: StudioDep, service: ServiceDep) -> dict[str, str]:
    directory = library_dir()
    cards = [(key, _library_card(key)) for key in body.cardIds]
    preset = await _snapshot_preset(body.presetId)
    try:
        player_name, player_persona, persona_id = await to_thread(
            resolve_player_persona, directory, persona_id=body.personaId,
            persona_id_set='personaId' in body.model_fields_set or body.playerMode == 'director',
            explicit_name=body.playerName if 'playerName' in body.model_fields_set else None,
            explicit_description=body.playerPersona if 'playerPersona' in body.model_fields_set else None,
            card_id=None, fallback_name=body.playerName.strip() or '主角',
        )
    except PersonaNotFound as exc:
        raise HTTPException(404, 'The selected persona is no longer in the library') from exc
    root_name = "旁白视角" if body.playerMode == "director" else clean_node_name(player_name, "主角")
    if root_name in RESERVED_ACTORS:
        root_name += " (主角)"
    books = []
    try:
        for key in dict.fromkeys(body.worldbookIds):
            ref, book = worldbook_for_play(directory, key)
            books.append(WorldbookSnapshot(**ref, book=book))
    except WorldbookNotFound as exc:
        raise HTTPException(404, "The selected worldbook is no longer in the library") from exc
    if body.includeCardLore:
        for key, card in dict(cards).items():
            if card.lore is not None:
                books.append(WorldbookSnapshot(id=f"card:{key}", name=card.fields.name, book=card.lore))
    narrator_id = body.narratorCardId
    display_rules = []
    if not narrator_id or narrator_id == DEFAULT_NARRATOR_ID:
        narrator = default_narrator_narrator()
    elif narrator_id == "__none__":
        narrator = None
    else:
        narrator_card = _library_card(narrator_id)
        narrator = card_voice(narrator_id, narrator_card.fields)
        display_rules.extend(narrator_card.display_regex_rules)
    style_id = body.styleCardId
    style_card = _library_card(style_id) if style_id else None
    style = card_voice(style_id, style_card.fields) if style_id and style_card else None
    if style_card is not None and style_id != narrator_id:
        display_rules.extend(style_card.display_regex_rules)
    settings = NovelSettings(title=(body.name or "").strip() or "Roleplay Novel", playerMode=body.playerMode,
                            playerName=player_name, playerPersona=player_persona, personaId=persona_id,
                            presentationStyle=body.presentationStyle,
                            premise=body.premise, sheetHint=body.sheetHint, narrator=narrator, style=style,
                            includeCardLore=body.includeCardLore, enableStoryChoices=body.enableStoryChoices,
                            display_regex_rules=display_rules)
    recipes = [director_recipe(directory / "recipes", root_name)]
    try:
        session = await host.sessions.start_creature(recipes[0], name=root_name)
    except BaseException:
        recipes[0].unlink(missing_ok=True)
        raise
    sid = session.session_id
    try:
        root = host.sessions.find_creature(sid, session.creatures[0]["creature_id"])
        plugin = root.agent.plugins.get_plugin("roleplay")
        if not isinstance(plugin, RoleplayPlugin) or plugin.mode != "novel" or plugin.novel is None:
            raise OwnerArgumentError("Director was not loaded on the novel root")
        if plugin.binding is None or plugin.binding.session_store is None:
            raise OwnerArgumentError("Director has no persistent session")
        ticket = plugin.require_runtime()
        plugin.check_isolation(root.agent)
        group = resolve_group_context(root.agent.executor._build_tool_context())
        engine = group.engine
        await engine.add_channel(sid, "report_to_root", description="NPC scene reports")
        wire_creature_on_engine(engine, sid, root.creature_id, "report_to_root", "listen", enabled=True)
        taken = taken_actor_names(group)
        members = []
        for key, card in cards:
            actor = unique_actor_name(card.fields.name, taken)
            taken.add(actor)
            members.append(member_from_card(actor, key, card, ""))
        sheets = {m.actor: sheet_from_fields(m.state_fields, {}) for m in members}
        if body.playerMode == "protagonist":
            sheets[PLAYER] = CharacterSheet()
        prologue, choices = split_choices(body.prologueText)
        chapters = [Chapter(number=0, title=body.prologueTitle or "Prologue", prose=prologue,
                            choices=choices if effective_story_choices(settings.enableStoryChoices, settings.presentationStyle) else None)] if body.prologueText else []
        story = Story(cast=[m.actor for m in members], sheets=sheets, playerMode=body.playerMode,
                      latest_prose=prologue, chapters=chapters)
        for member in members:
            _, recipe = await add_cast_node(engine, root, ticket[0], member, story)
            recipes.append(recipe)
        await engine.checkpoint_graph(sid)
        binding, _, _ = plugin.require_runtime(ticket)
        rename_session(service, sid, settings.title)
        binding.set_state("cast", [member.model_dump() for member in members])
        settings = settings.model_copy(update={"initialActors": story.cast})
        binding.set_state("novelSettings", settings.model_dump())
        binding.set_state("narrator", narrator.model_dump() if narrator else None)
        binding.set_state("novelWorldbooks", [book.model_dump() for book in books])
        plugin.novel.save_preset(binding, preset, preset.revision if preset else 0)
        plugin.save_story(story)
        if chapters:
            await plugin.publish_opening(prologue)
        elif body.prologuePrompt:
            plugin.can_open_scene = True
            await root.agent.inject_event(TriggerEvent(type="roleplay_opening", content=f"Opening scene request:\n{body.prologuePrompt}"))
        return {"sessionId": sid, "creatureId": root.creature_id, "rootCreatureId": root.creature_id, "rootName": root.name}
    except BaseException:
        await host.sessions.end(sid)
        for recipe in recipes:
            recipe.unlink(missing_ok=True)
        raise
