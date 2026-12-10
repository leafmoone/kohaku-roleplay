"""Tavern input and snapshot schemas, independent of the creature runtime."""
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .card_scripts import CardScript
from .card_state import StateField, Value
from .card_web import WebPanel
from .cards import CardFields
from .charx import CardMedia
from .dice import SavedRoll
from .director_state import AuthorNote, ObjectiveItem
from .gameplay_pack import GameplayPack
from .legacy_web import LegacyOpeningState, LegacyReplyState, OpeningCounterGrant
from .lore import LoreBook
from .memory_tables import MemoryTableStore
from .mvu import MvuInit
from .opening_page_library import CALLBACK_RUNTIME, OpeningPageIssue, OpeningPageRuntime
from .panels import NativePanel
from .persona_library import PersonaId
from .portraits import PortraitRule
from .presets import PromptRegexRule, SessionPreset
from .projections import Player
from .rp_engine import PresentationStyle
from .script_session import SessionScripts
from .worldbook_library import WorldbookReference


class Arguments(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class PresentationSelection(Arguments):
    style: PresentationStyle


class Play(Arguments):
    cardId: str
    player: Player | None = None
    personaId: PersonaId | None = None
    presentationStyle: PresentationStyle = 'interactive'
    greetingIndex: int = Field(ge=0)
    presetId: str | None = Field(default=None, min_length=1)
    worldbookId: str | None = Field(default=None, min_length=1)
    enableStoryChoices: bool = True
    enableCardScripts: bool = False
    enableOpeningModules: bool = True
    openingPageRuntime: OpeningPageRuntime | None = None
    enableOpeningMvuRead: bool = False
    openingMvuCounter: OpeningCounterGrant | None = None

    @model_validator(mode='after')
    def _opening_runtime_consent(self) -> 'Play':
        if self.openingPageRuntime is not None and not self.enableOpeningModules:
            raise ValueError('An opening-page runtime requires opening modules to be enabled')
        if self.enableOpeningMvuRead and self.openingPageRuntime != CALLBACK_RUNTIME:
            raise ValueError('Opening-page MVU reads require the tavern-page-callbacks-v1 runtime')
        if self.openingMvuCounter is not None and not self.enableOpeningMvuRead:
            raise ValueError('An opening counter requires explicit opening-page MVU read permission')
        return self


def normalize_saved_tavern_record(record):
    if not isinstance(record, dict):
        return record
    retired = {'pinned_mvu', 'pinned_mvu_issue', 'pinned_mvu_status', 'opening_schema', 'opening_gameplay_issue'}
    saved = {k:v for k,v in record.items() if k not in retired}
    legacy = saved.get('legacy_opening_web')
    if isinstance(legacy, dict):
        if legacy.get('pinned_setup'):
            # This page had a retired capability. Never remount it as an ordinary author page.
            saved.update(web_panel=None, web_panel_ready=False, legacy_opening_web=None, legacy_reply_web=None)
        elif 'pinned_setup' in legacy:
            saved['legacy_opening_web'] = {k:v for k,v in legacy.items() if k != 'pinned_setup'}
        if record.get('opening_schema') and saved.get('legacy_opening_web'):
            saved['legacy_opening_web'] = {**saved['legacy_opening_web'], 'counter': None}
    if saved.get('web_panel_issue') in ('setup_resources_missing','setup_disabled','setup_unsupported','setup_runtime_unavailable','setup_not_in_save'):
        saved['web_panel_issue'] = None
    return saved


class TavernGuest(Arguments):
    cardId: str
    name: str
    description: str
    personality: str
    mes_example: str
    hasPortrait: bool


class TavernSession(Arguments):
    guests: list[TavernGuest] = Field(default_factory=list)
    preset: SessionPreset | None = None
    preset_revision: int = Field(default=0, ge=0)
    cardId: str
    card: CardFields
    player: Player
    personaId: str | None = None
    presentationStyle: PresentationStyle = 'interactive'
    greeting: str
    greetingIndex: int = 0
    openingTurn: int = 0
    openingSent: bool = False
    openingId: str | None = None
    enableStoryChoices: bool = True
    enableChatStatusWidget: bool = True
    apply_display_regex: bool = True
    display_regex_rules: list[PromptRegexRule] = Field(default_factory=list)
    hasPortrait: bool = False
    portrait_rules: list[PortraitRule] = Field(default_factory=list)
    state_fields: list[StateField] = Field(default_factory=list)
    values: dict[str, Value] = Field(default_factory=dict)
    lore: LoreBook | None
    worldbook: LoreBook | None = None
    worldbookRef: WorldbookReference | None = None
    notes: str
    memory_tables: MemoryTableStore = Field(default_factory=MemoryTableStore)
    objectives: list[ObjectiveItem] = Field(default_factory=list, max_length=30)
    author_note: AuthorNote = Field(default_factory=AuthorNote)
    dice_history: list[SavedRoll] = Field(default_factory=list, max_length=30)
    media: list[CardMedia] = Field(default_factory=list)
    media_issues: dict[str, int] = Field(default_factory=dict)
    scene_media_rules: list[PortraitRule] = Field(default_factory=list)
    native_panels: list[NativePanel] = Field(default_factory=list)
    invalid_native_panels: int = 0
    mvu: MvuInit | None = None
    mvu_public: list[str] = Field(default_factory=list)
    header_pins: list[str] = Field(default_factory=list)
    mvu_legacy: bool = False
    mvu_settle_mode: Literal['inline','fork'] = 'inline'
    lore_activation: dict[Literal["lore", "worldbook"], dict[str, int]] = Field(default_factory=dict)
    gameplay_pack: GameplayPack | None = None
    legacy_plugins: list[str] = Field(default_factory=list)
    web_panel: WebPanel | None = None
    web_panel_ready: bool = True
    web_panel_issue: OpeningPageIssue | None = None
    legacy_opening_web: LegacyOpeningState | None = None
    legacy_reply_web: LegacyReplyState | None = None
    scripts: list[CardScript] = Field(default_factory=list)
    script_state: SessionScripts = Field(default_factory=lambda: SessionScripts(clock="turn"))
