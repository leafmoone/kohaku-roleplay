"""Tavern input and snapshot schemas, independent of the creature runtime."""
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .card_scripts import CardScript
from .card_state import StateField, Value, default_tavern_status_fields
from .card_web import WebPanel
from .cards import CardFields
from .charx import CardMedia
from .dice import SavedRoll
from .director_state import AuthorNote, ObjectiveItem
from .gameplay_pack import GameplayPack
from .lore import LoreBook
from .memory_tables import MemoryTableStore
from .mvu import MvuInit
from .panels import InventoryPanel, NativePanel, QuestPanel
from .persona_library import PersonaId
from .portraits import PortraitRule
from .presets import PromptRegexRule, SessionPreset
from .projections import Player
from .rp_engine import PresentationStyle, display_rules
from .script_session import SessionScripts, approved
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


def normalize_saved_tavern_record(record):
    if not isinstance(record, dict):
        return record
    # A cached opening with retired grants must not acquire native canvas write access.
    saved = {k: v for k, v in record.items() if k in TavernSession.model_fields}
    if record.get('legacy_opening_web') is not None or record.get('opening_schema'):
        saved.update(web_panel=None, web_panel_ready=False)
    return saved


class TavernGuest(Arguments):
    cardId: str
    name: str
    description: str
    personality: str
    mes_example: str
    hasPortrait: bool
    scenario: str = ''
    entryContext: str = ''
    introduced: bool = False


class TavernSession(Arguments):
    @model_validator(mode='before')
    @classmethod
    def read_saved(cls, record: object) -> object:
        return normalize_saved_tavern_record(record)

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
    settlementModel: str | None = None
    antiRepetition: bool = False
    enableChatStatusWidget: bool = True
    useDefaultStatusFields: bool = True
    apply_display_regex: bool = True
    display_regex_rules: list[PromptRegexRule] = Field(default_factory=list)
    hasPortrait: bool = False
    portrait_rules: list[PortraitRule] = Field(default_factory=list)
    state_fields: list[StateField] = Field(default_factory=list)
    values: dict[str, Value] = Field(default_factory=dict)
    lore: LoreBook | None
    worldbook: LoreBook | None = None
    worldbookRef: WorldbookReference | None = None
    worldbookBinding: int = 0
    notes: str
    memory_tables: MemoryTableStore = Field(default_factory=MemoryTableStore)
    objectives: list[ObjectiveItem] = Field(default_factory=list)
    author_note: AuthorNote = Field(default_factory=AuthorNote)
    dice_history: list[SavedRoll] = Field(default_factory=list)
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
    web_panel: WebPanel | None = None
    web_panel_ready: bool = True
    scripts: list[CardScript] = Field(default_factory=list)
    script_state: SessionScripts = Field(default_factory=lambda: SessionScripts(clock="turn"))


def default_status_eligible(play: TavernSession) -> bool:
    return not play.state_fields and play.mvu is None and not display_rules(play.display_regex_rules, play.preset)


def effective_tavern_state_fields(play: TavernSession) -> list[StateField]:
    if play.state_fields:
        return play.state_fields
    if play.useDefaultStatusFields and play.enableChatStatusWidget and play.presentationStyle != 'prose' and default_status_eligible(play):
        return default_tavern_status_fields([play.card.name, *(g.name for g in play.guests)])
    return []


def gameplay_panels(play: TavernSession) -> list[NativePanel]:
    return [panel for panel in play.native_panels if isinstance(panel, (InventoryPanel, QuestPanel))]


def mvu_route(play: TavernSession) -> Literal['fork', 'legacy', 'tool'] | None:
    if play.mvu is None:
        return None
    if play.mvu_settle_mode == 'fork':
        return 'fork'
    return 'legacy' if play.mvu_legacy else 'tool'


def runnable_scripts(play: TavernSession, turn: int | None) -> list[CardScript]:
    if play.mvu is None or turn is None:
        return []
    return approved(play.scripts, play.script_state)
