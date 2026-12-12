"""Novel Reader actions scoped to the owning director and its session."""

from asyncio import to_thread
from typing import Literal

from kohakuterrarium.terrarium.tools.context import (
    resolve_group_context,
    resolve_group_target,
)
from pydantic import Field

from .cast import CastMember, WorldbookSnapshot
from .cast_tools import bind_book, library_book, save_new_card, unbind_book
from .novel import (
    Key,
    SceneError,
    Story,
    StoryChoicesToggle,
    StoryModel,
    story_chapters,
)
from .novel_media import upload_image
from .novel_revision import (
    REVISION_ACTIONS,
    active_revision,
    call_revision,
    save_chapter,
    variant_id,
)
from .paths import library_dir
from .tavern_state import PresentationSelection
from .worldbook import read_worldbook
from .worldbook_library import snapshot_detail

READER_ACTIONS = REVISION_ACTIONS | {'bind_novel_worldbook', 'unbind_novel_worldbook', 'continue_novel_chapter', "submit_novel_input", "save_cast_to_library", "upload_novel_media", "novel_worldbook_detail", "set_story_choices", "set_presentation_style"}


class NovelInput(StoryModel):
    text: Key


class ChapterContinue(StoryModel):
    guidance: str = ''


class BookUpload(StoryModel):
    name: Key
    book: dict[str, object]


class BookId(StoryModel):
    bookId: Key


class BoundBook(StoryModel):
    id: Key


class CastSelection(StoryModel):
    actor: Key


class MediaUpload(StoryModel):
    target: Literal["chapter", "actor"]
    number: int | None = Field(default=None, ge=0)
    actor: str | None = None
    dataUrl: str
    name: str = ""


class BookSelection(StoryModel):
    index: int = Field(ge=0)


def cast_member(host, actor: str) -> CastMember:
    for member in host.novel.members(host.binding):
        if member.actor == actor:
            return member
    raise SceneError("The requested actor is not in this novel's cast")


def update_member(host, member: CastMember) -> None:
    binding = host.binding
    roster = [member if row.actor == member.actor else row for row in host.novel.members(binding)]
    rows: list[tuple[str, object]] = [(binding._state_key('cast'), [row.model_dump() for row in roster])]
    if member.retired:
        binding.session_store.state.put_many(rows)
        return
    group = resolve_group_context(binding.host_agent.executor._build_tool_context())
    actor = resolve_group_target(group, member.actor).agent.plugins.get_plugin("roleplay")
    if actor is None or actor.mode != "npc" or actor.binding is None or actor.binding.session_store is not binding.session_store:
        raise SceneError("The selected NPC is not bound to this novel's session")
    rows.append((actor.binding._state_key('castMember'), member.model_dump(exclude={'card', 'media', 'scene_media_rules'})))
    binding.session_store.state.put_many(rows)
    actor.ui_emit("state", actor.ui_state())


def _director_ready(host, story: Story) -> bool:
    binding = host.binding
    root = binding.host_agent if binding else None
    return bool(host._runtime_active and root and root.is_running and not root.paused and not root.is_processing
                and story.pending is None and active_revision(binding) is None)


def can_continue_chapter(host, story: Story) -> bool:
    return _director_ready(host, story) and bool(story_chapters(story))


async def _submit_reader_input(host, story: Story, text: str) -> bool:
    binding = host.binding
    if not _director_ready(host, story):
        raise SceneError('Wait for a live, idle director with no pending scene or rewrite')
    started = await binding.host_agent.inject_input(text, source='web')
    if host.binding is not binding:
        raise SceneError('The director changed during submission; reopen the reader')
    return bool(started)


async def call_reader(host, action: str, args: dict[str, object]) -> dict[str, object]:
    binding = host.binding
    if binding is None or binding.session_store is None or binding.host_agent is None:
        raise SceneError("The reader needs a live persistent novel")
    if action in REVISION_ACTIONS:
        return await call_revision(host, action, args)
    if action == "novel_worldbook_detail":
        index = BookSelection.model_validate(args).index
        books = host.novel.worldbooks(binding)
        if index >= len(books):
            raise SceneError("The selected worldbook is not bound to this novel")
        return snapshot_detail(books[index].name, books[index].book)
    started = None
    if action == 'bind_novel_worldbook':
        if 'bookId' in args:
            bound = library_book(BookId.model_validate(args).bookId)
        else:
            upload_book = BookUpload.model_validate(args)
            bound = WorldbookSnapshot(id=f'upload:{upload_book.name}', name=upload_book.name, book=read_worldbook(upload_book.book))
        bind_book(host, bound)
    elif action == 'unbind_novel_worldbook':
        if 'id' in args:
            key = BoundBook.model_validate(args).id
        else:
            index = BookSelection.model_validate(args).index
            books = host.novel.worldbooks(binding)
            if index >= len(books):
                raise SceneError('The selected worldbook is no longer bound to this novel')
            key = books[index].id
        unbind_book(host, key)
    elif action == 'continue_novel_chapter':
        guidance = ChapterContinue.model_validate(args).guidance.strip()
        story = host.story()
        if not story_chapters(story):
            raise SceneError('Continue requires a published chapter')
        prompt = ('[OOC] Continue directly from the latest chapter. Advance the narrative without repeating its prose. '
                  'Do not speak or choose actions for the player.')
        started = await _submit_reader_input(host, story, prompt + (f'\nReader guidance: {guidance}' if guidance else ''))
    elif action in ('set_story_choices', 'set_presentation_style'):
        update = ({'enableStoryChoices': StoryChoicesToggle.model_validate(args).enabled}
                  if action == 'set_story_choices' else {'presentationStyle': PresentationSelection.model_validate(args).style})
        settings = host.novel.settings(binding).model_copy(update=update)
        binding.set_state('novelSettings', settings.model_dump())
    elif action == "submit_novel_input":
        text = NovelInput.model_validate(args).text.strip()
        if not text:
            raise SceneError("Enter a non-empty player response")
        started = await _submit_reader_input(host, host.story(), text)
    elif action == "save_cast_to_library":
        member = cast_member(host, CastSelection.model_validate(args).actor)
        if member.cardId:
            raise SceneError("This cast member is already in the library")
        card_id = save_new_card(library_dir(), member.card)
        update_member(host, member.model_copy(update={"cardId": card_id}))
    else:
        ticket = host.require_runtime()
        version = variant_id(binding)
        upload = MediaUpload.model_validate(args)
        if upload.target == "actor":
            cast_member(host, upload.actor or "")
        else:
            if active_revision(binding) or not any(chapter.number == upload.number for chapter in story_chapters(host.story())):
                raise SceneError("The chapter is unavailable during the current rewrite")
        key, url, name = await to_thread(upload_image, ticket[1], upload.dataUrl, upload.name)
        host.require_runtime(ticket)
        if variant_id(binding) != version:
            raise SceneError('The active variant changed during upload; reopen the reader')
        if upload.target == "actor":
            current = cast_member(host, upload.actor or "")
            update_member(host, current.model_copy(update={"customPortraitUrl": url}))
        else:
            if active_revision(binding):
                raise SceneError("The active variant changed during upload; select the chapter again")
            assert upload.number is not None
            save_chapter(host, host.story(), upload.number, {"imageUrl": url})
        binding.set_state("novelMediaNames", {**(binding.get_state("novelMediaNames") or {}), key: name})
    view = host.ui_state()
    host.ui_emit("state", view)
    return view if started is None else {**view, 'started': started}
