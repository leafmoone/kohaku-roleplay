"""Library personas and defaults; session snapshots are owned by the caller."""

from datetime import UTC, datetime
from pathlib import Path
from sqlite3 import Connection
from typing import Annotated, Self
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, StringConstraints, model_validator

from .library import CardNotFound, _open

PersonaId = Annotated[str, StringConstraints(min_length=1)]
PersonaName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class _Input(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid')


class CreateUserPersona(_Input):
    name: PersonaName
    description: str = ''
    isDefault: bool = False


class UserPersona(CreateUserPersona):
    id: PersonaId
    updatedAt: str


class UpdateUserPersona(_Input):
    name: PersonaName | None = None
    description: str | None = None
    isDefault: bool | None = None

    @model_validator(mode='after')
    def check_patch(self) -> Self:
        if not self.model_fields_set or any(getattr(self, key) is None for key in self.model_fields_set):
            raise ValueError('Provide at least one non-null persona field to update')
        return self


class SetCardPersonaDefault(_Input):
    cardId: PersonaId
    personaId: PersonaId | None


class PlayerPersonaSelection(_Input):
    personaId: PersonaId | None
    name: PersonaName | None = None
    description: str | None = None

    @model_validator(mode='after')
    def check_selection(self) -> Self:
        fields = self.model_fields_set - {'personaId'}
        if fields and (self.personaId is not None or self.name is None or self.description is None):
            raise ValueError('Specify a library persona, or null with both manual name and description')
        return self


class PersonaNotFound(KeyError):
    """No persona has this library identifier."""


_Columns = tuple[str, str, str, int, str]


def _persona(row: _Columns) -> UserPersona:
    key, name, description, default, updated = row
    return UserPersona(id=key, name=name, description=description, isDefault=bool(default), updatedAt=updated)


def _get(db: Connection, persona_id: str) -> UserPersona:
    row = db.execute('SELECT * FROM user_personas WHERE id = ?', (persona_id,)).fetchone()
    if row is None:
        raise PersonaNotFound(persona_id)
    return _persona(row)


def _list_personas(db: Connection) -> list[dict[str, object]]:
    return [_persona(row).model_dump() for row in db.execute('SELECT * FROM user_personas ORDER BY name COLLATE NOCASE, id')]


def list_personas(directory: Path) -> list[dict[str, object]]:
    with _open(directory) as db:
        return _list_personas(db)


def get_persona(directory: Path, persona_id: str) -> UserPersona:
    with _open(directory) as db:
        return _get(db, persona_id)


def default_persona(directory: Path) -> UserPersona | None:
    with _open(directory) as db:
        row = db.execute('SELECT * FROM user_personas WHERE is_default = 1').fetchone()
    return _persona(row) if row is not None else None


def default_persona_for_card(directory: Path, card_id: str) -> UserPersona | None:
    with _open(directory) as db:
        row = db.execute('SELECT p.* FROM card_persona_defaults d JOIN user_personas p ON p.id = d.persona_id WHERE d.card_id = ?', (card_id,)).fetchone()
    return _persona(row) if row is not None else None


def _card_persona_defaults(db: Connection) -> dict[str, str]:
    return dict(db.execute('SELECT card_id, persona_id FROM card_persona_defaults'))


def card_persona_defaults(directory: Path) -> dict[str, str]:
    with _open(directory) as db:
        return _card_persona_defaults(db)


def persona_state(directory: Path) -> dict[str, object]:
    with _open(directory) as db:
        db.execute('BEGIN')
        personas = _list_personas(db)
        return {'personas': personas,
                'defaultPersonaId': next((p['id'] for p in personas if p['isDefault']), None),
                'cardPersonaDefaults': _card_persona_defaults(db)}


def _clear_default(db: Connection, updated_at: str) -> None:
    db.execute('UPDATE user_personas SET is_default = 0, updated_at = ? WHERE is_default = 1', (updated_at,))


def create_persona(directory: Path, data: CreateUserPersona) -> UserPersona:
    persona = UserPersona(id=uuid4().hex, updatedAt=datetime.now(UTC).isoformat(), **data.model_dump())
    with _open(directory) as db:
        if persona.isDefault:
            _clear_default(db, persona.updatedAt)
        db.execute('INSERT INTO user_personas VALUES (?, ?, ?, ?, ?)', (persona.id, persona.name, persona.description, persona.isDefault, persona.updatedAt))
    return persona


def update_persona(directory: Path, persona_id: str, data: UpdateUserPersona) -> UserPersona:
    with _open(directory) as db:
        now = datetime.now(UTC).isoformat()
        if data.isDefault:
            _clear_default(db, now)
        changed = db.execute('UPDATE user_personas SET name = COALESCE(?, name), description = COALESCE(?, description), '
                             'is_default = COALESCE(?, is_default), updated_at = ? WHERE id = ?',
                             (data.name, data.description, data.isDefault, now, persona_id))
        if not changed.rowcount:
            raise PersonaNotFound(persona_id)
        return _get(db, persona_id)


def delete_persona(directory: Path, persona_id: str) -> None:
    with _open(directory) as db:
        if not db.execute('DELETE FROM user_personas WHERE id = ?', (persona_id,)).rowcount:
            raise PersonaNotFound(persona_id)


def set_default_persona(directory: Path, persona_id: str | None) -> None:
    if persona_id is None:
        with _open(directory) as db:
            _clear_default(db, datetime.now(UTC).isoformat())
    else:
        update_persona(directory, persona_id, UpdateUserPersona(isDefault=True))


def set_card_persona_default(directory: Path, card_id: str, persona_id: str | None) -> None:
    with _open(directory) as db:
        if db.execute('SELECT 1 FROM cards WHERE id = ?', (card_id,)).fetchone() is None:
            raise CardNotFound(card_id)
        if persona_id is None:
            db.execute('DELETE FROM card_persona_defaults WHERE card_id = ?', (card_id,))
        else:
            _get(db, persona_id)
            db.execute('INSERT INTO card_persona_defaults VALUES (?, ?) ON CONFLICT(card_id) DO UPDATE SET persona_id = excluded.persona_id', (card_id, persona_id))


def resolve_player_persona(
    directory: Path, *, persona_id: str | None, persona_id_set: bool, explicit_name: str | None,
    explicit_description: str | None, card_id: str | None, fallback_name: str,
) -> tuple[str, str, str | None]:
    if persona_id is not None:
        persona = get_persona(directory, persona_id)
    elif persona_id_set or explicit_name is not None or explicit_description is not None:
        return (explicit_name or '').strip() or fallback_name, explicit_description or '', None
    else:
        persona = default_persona_for_card(directory, card_id) if card_id is not None else None
        if persona is None:
            persona = default_persona(directory)
    return (persona.name, persona.description, persona.id) if persona else (fallback_name, '', None)
