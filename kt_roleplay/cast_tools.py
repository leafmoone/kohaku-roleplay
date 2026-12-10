"""Director-only library lookup and live cast changes."""

import json
from asyncio import to_thread
from pathlib import Path
from uuid import uuid4

from kohakuterrarium.modules.tool.base import ToolContext, ToolResult
from kohakuterrarium.terrarium.creature.ops import wire_creature_on_engine
from kohakuterrarium.terrarium.tools.context import (
    compute_group,
    resolve_group_context,
    resolve_group_target,
)

from .cards import CardFields
from .cast import (
    CastMember,
    WorldbookSnapshot,
    initialize_npc,
    member_from_card,
    npc_spec,
    taken_actor_names,
    unique_actor_name,
    write_recipe,
)
from .library import get_card, import_card
from .library_view import cards_view
from .novel import Key, SceneError, Story, StoryModel, sheet_from_fields
from .paths import library_dir
from .scene_tools import SceneTool
from .worldbook_library import worldbook_for_play


class Retire(StoryModel):
    actor: Key
    reason: str = ''


class LibraryBook(StoryModel):
    book_id: Key


class Lookup(StoryModel):
    query: str = ""


class Spawn(StoryModel):
    card_id: Key
    initial_note: str = ""


class Create(StoryModel):
    name: Key
    description: str
    personality: str
    voice_examples: str = ""
    initial_note: str = ""
    save_to_library: bool = False


def save_new_card(directory: Path, card: CardFields) -> str:
    return import_card(directory, card.model_dump_json().encode("utf-8"))["id"]


def search_cards(directory: Path, query: str, in_cast: set[str]) -> list[dict[str, object]]:
    found = []
    for row in cards_view(directory)["cards"]:
        fields = get_card(directory, row["id"]).fields
        if query and query not in (fields.name + "\n" + fields.description).casefold():
            continue
        found.append({"cardId": row["id"], "name": row["name"], "summary": " ".join(fields.description.split())[:240],
                      "hasPortrait": row["hasPortrait"], "inCast": row["id"] in in_cast})
    return found


async def add_cast_node(engine, root, binding, member: CastMember, story: Story):
    actor, graph_id = member.actor, root.graph_id
    director = root.agent.plugins.get_plugin('roleplay')
    ticket = director.require_runtime()
    if ticket[0] is not binding:
        raise SceneError('The director changed before adding a cast member')
    recipe = write_recipe(library_dir() / "recipes", npc_spec(actor))
    npc = None
    channel_created = False
    try:
        npc = await engine.add_creature(recipe, graph=graph_id, parent_creature_id=root.creature_id, io="none", name=actor)
        director.require_runtime(ticket)
        child = npc.agent.plugins.get_plugin("roleplay")
        if child is None or child.mode != "npc" or child.binding is None or child.binding.session_store is not binding.session_store:
            raise SceneError("The new NPC did not join this novel's persistent session")
        initialize_npc(child.binding, member, story)
        await engine.add_channel(graph_id, actor, description="Private NPC observation")
        channel_created = True
        director.require_runtime(ticket)
        for node, channel, direction in ((root, actor, "send"), (root, actor, "listen"), (npc, actor, "listen"),
                                         (npc, "report_to_root", "send")):
            wire_creature_on_engine(engine, graph_id, node.creature_id, channel, direction, enabled=True)
    except BaseException:
        if npc is not None:
            await engine.remove_creature(npc.creature_id, split=False)
        if channel_created:
            await engine.remove_channel(graph_id, actor)
        recipe.unlink(missing_ok=True)
        raise
    return npc, recipe


async def spawn_member(host, context: ToolContext, member: CastMember, book: WorldbookSnapshot | None) -> CastMember:
    ticket = host.require_runtime()
    host.require_open_scene()
    group = resolve_group_context(context)
    root, engine = group.caller, group.engine
    binding = host.binding
    if binding is None or root.agent is not binding.host_agent or binding.session_store is None:
        raise SceneError("Only this novel's director can add a cast member")
    graph_id = root.graph_id
    story = host.story()
    actor = unique_actor_name(member.card.name, taken_actor_names(group) | {row.actor for row in host.novel.members(binding)})
    member = member.model_copy(update={"actor": actor})
    story = story.model_copy(update={"cast": [*story.cast, actor], "sheets": {
        **story.sheets, actor: sheet_from_fields(member.state_fields, {}),
    }})
    npc, recipe = await add_cast_node(engine, root, binding, member, story)
    try:
        host.require_runtime(ticket)
        await engine.checkpoint_graph(graph_id)
        host.require_runtime(ticket)
        host.require_open_scene()
        latest = host.story()
        story = latest.model_copy(update={"cast": [*latest.cast, actor], "sheets": {**latest.sheets, actor: story.sheets[actor]}})
        existing = host.novel.members(binding)
        members = [*existing, member]
        books = host.novel.worldbooks(binding)
        rows = [(binding._state_key("cast"), [row.model_dump() for row in members]),
                (binding._state_key("novel"), story.model_dump())]
        settings = host.novel.settings(binding)
        if not settings.initialActors:
            settings = settings.model_copy(update={"initialActors": [row.actor for row in existing]})
            rows.append((binding._state_key("novelSettings"), settings.model_dump()))
        if book and all(row.id != book.id for row in books):
            rows.append((binding._state_key("novelWorldbooks"), [row.model_dump() for row in [*books, book]]))
        binding.session_store.state.put_many(rows)
    except BaseException:
        await engine.remove_creature(npc.creature_id, split=False)
        await engine.remove_channel(graph_id, actor)
        recipe.unlink(missing_ok=True)
        raise
    host.ui_emit("state", host.ui_state())
    return member


class CastTool(SceneTool):
    def __init__(self, host):
        super().__init__()
        self.host = host


class ListLibraryCards(CastTool):
    tool_id = "rp_list_library_cards"
    tool_description = "Find reusable character cards by name or description. This does not change the cast."
    arguments = Lookup

    async def run_scene(self, args: dict, context: ToolContext) -> ToolResult:
        self.host.require_open_scene()
        query = Lookup.model_validate(args).query.strip().casefold()
        used = {m.cardId for m in self.host.novel.members(self.host.binding) if not m.retired}
        return ToolResult(output=json.dumps({"cards": await to_thread(search_cards, library_dir(), query, used)}, ensure_ascii=False))


class SpawnCast(CastTool):
    tool_id = "rp_spawn_cast_from_card"
    tool_description = "Add an independent NPC from a library card between scenes. Initial note is private to that NPC."
    arguments = Spawn

    async def run_scene(self, args: dict, context: ToolContext) -> ToolResult:
        self.host.require_open_scene()
        request = Spawn.model_validate(args)
        ticket = self.host.require_runtime()
        card = await to_thread(get_card, library_dir(), request.card_id)
        self.host.require_runtime(ticket)
        member = member_from_card("", request.card_id, card, request.initial_note)
        book = None
        if self.host.novel.settings(self.host.binding).includeCardLore and card.lore is not None:
            book = WorldbookSnapshot(id=f"card:{request.card_id}", name=card.fields.name, book=card.lore)
        member = await spawn_member(self.host, context, member, book)
        return ToolResult(output=json.dumps({"actor": member.actor, "name": member.card.name, "cardId": member.cardId}, ensure_ascii=False))


class RetireCast(CastTool):
    tool_id = 'rp_retire_cast_character'
    tool_description = 'Remove an active NPC from the graph between scenes. Its card and story history remain readable.'
    arguments = Retire

    async def run_scene(self, args: dict, context: ToolContext) -> ToolResult:
        request = Retire.model_validate(args)
        host = self.host
        host.require_open_scene()
        binding, store, _ = host.require_runtime()
        group = resolve_group_context(context)
        root, engine = group.caller, group.engine
        actor = request.actor
        if (root.agent is not binding.host_agent or store is None or actor == root.name
                or actor not in host.story().cast or not any(m.actor == actor and not m.retired for m in host.novel.members(binding))):
            raise SceneError(f'{actor!r} is not an active NPC of this director')
        # Native graph operations commit separately. A retry need only finish the remaining steps.
        if any(node.name == actor for node in compute_group(group).values()):
            npc = resolve_group_target(group, actor)
            child = npc.agent.plugins.get_plugin('roleplay')
            if npc.creature_id == root.creature_id or not child or child.mode != 'npc' or npc.agent.session_store is not store:
                raise SceneError(f'{actor!r} does not identify an NPC in this novel')
            source = Path(npc.source_ref).resolve() if npc.source_ref else None
            await engine.remove_creature(npc.creature_id, split=False)
            if source and source.parent == (library_dir() / 'recipes').resolve():
                source.unlink(missing_ok=True)
        if actor in group.graph.channels:
            await engine.remove_channel(root.graph_id, actor)
        if not await engine.checkpoint_graph(root.graph_id):
            raise SceneError(f'The graph did not checkpoint retirement of {actor!r}; retry after restoring persistence')
        story = host.novel.story(binding)
        roster = [m.model_copy(update={'retired': True}) if m.actor == actor else m for m in host.novel.members(binding)]
        store.state.put_many([(binding._state_key('cast'), [m.model_dump() for m in roster]),
                              (binding._state_key('novel'), story.model_copy(update={'cast': [a for a in story.cast if a != actor]}).model_dump())])
        host.ui_emit('state', host.ui_state())
        return ToolResult(output=json.dumps({'actor': actor, 'retired': True, 'reason': request.reason}, ensure_ascii=False))


def library_book(book_id: str) -> WorldbookSnapshot:
    ref, book = worldbook_for_play(library_dir(), book_id)
    return WorldbookSnapshot(**ref, book=book)


def bind_book(host, snapshot: WorldbookSnapshot) -> None:
    books = host.novel.worldbooks(host.binding)
    index = next((i for i, book in enumerate(books) if book.id == snapshot.id), len(books))
    books[index:index + 1] = [snapshot.model_copy(update={'bindingId': uuid4().hex})]
    host.binding.set_state('novelWorldbooks', [book.model_dump() for book in books])


def unbind_book(host, book_id: str) -> None:
    books = host.novel.worldbooks(host.binding)
    remaining = [book.model_dump() for book in books if book.id != book_id]
    if len(remaining) == len(books):
        raise SceneError(f'Worldbook {book_id!r} is not bound to this novel')
    host.binding.set_state('novelWorldbooks', remaining)


class BindNovelWorldbook(CastTool):
    tool_id = 'rp_bind_novel_worldbook'
    tool_description = 'Bind or refresh a library worldbook for subsequent director requests.'
    arguments = LibraryBook

    async def run_scene(self, args: dict, context: ToolContext) -> ToolResult:
        self.host.require_open_scene()
        book = library_book(LibraryBook.model_validate(args).book_id)
        bind_book(self.host, book)
        self.host.ui_emit('state', self.host.ui_state())
        return ToolResult(output=json.dumps({'bound': book.id, 'name': book.name}, ensure_ascii=False))


class UnbindNovelWorldbook(CastTool):
    tool_id = 'rp_unbind_novel_worldbook'
    tool_description = 'Unbind a worldbook from the current novel without modifying its library copy.'
    arguments = LibraryBook

    async def run_scene(self, args: dict, context: ToolContext) -> ToolResult:
        self.host.require_open_scene()
        key = LibraryBook.model_validate(args).book_id
        unbind_book(self.host, key)
        self.host.ui_emit('state', self.host.ui_state())
        return ToolResult(output=json.dumps({'unbound': key}, ensure_ascii=False))


class CreateCast(CastTool):
    tool_id = "rp_create_cast_character"
    tool_description = "Create a new independent NPC between scenes. Save to the reusable card library only when requested."
    arguments = Create

    async def run_scene(self, args: dict, context: ToolContext) -> ToolResult:
        self.host.require_open_scene()
        request = Create.model_validate(args)
        card = CardFields(name=request.name, description=request.description, personality=request.personality,
                          scenario="", first_mes="", mes_example=request.voice_examples)
        ticket = self.host.require_runtime()
        card_id = await to_thread(save_new_card, library_dir(), card) if request.save_to_library else ""
        self.host.require_runtime(ticket)
        member = await spawn_member(self.host, context, CastMember(actor="", cardId=card_id, card=card,
                                   hasPortrait=False, initial_note=request.initial_note), None)
        return ToolResult(output=json.dumps({"actor": member.actor, "name": member.card.name, "cardId": member.cardId}, ensure_ascii=False))
