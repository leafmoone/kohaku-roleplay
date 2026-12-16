"""Reusable preset templates, isolated from mutable session preferences."""

import base64
import json
from pathlib import Path
from uuid import uuid4

from .errors import CardError
from .library import CardNotFound, _open
from .presets import (
    BUILTIN_VERSIONS,
    PresetDocument,
    PresetSummary,
    PromptRegexRule,
    SessionPreset,
    builtin_presets,
    export_preset_st_json,
    get_builtin_preset,
    parse_preset_bytes,
    regex_counts,
)


class PresetNotFound(KeyError):
    """The template is no longer in the library."""


def _summary(key: str, doc: PresetDocument, built_in: bool) -> dict:
    head = sum(b.slot == 'head' for b in doc.blocks)
    depth = sum(b.slot == 'at_depth' for b in doc.blocks)
    return PresetSummary(id=key, name=doc.name, description=doc.description, builtIn=built_in,
                         format=doc.diagnostics.format, totalBlocks=len(doc.blocks), headBlocks=head,
                         tailBlocks=len(doc.blocks)-head-depth, depthBlocks=depth,
                         hasSampling=bool(doc.sampling.model_dump(exclude_none=True, exclude_defaults=True)),
                         stopStringCount=len(doc.sampling.stopStrings), **regex_counts(doc.regexRules),
                         hasPrefill=bool(doc.prefill), flaggedBlocks=sum(bool(b.issues) for b in doc.blocks)).model_dump()


def list_presets(directory: Path) -> tuple[list[dict], dict[str, str]]:
    items = [_summary(key, doc, True) for key, doc in builtin_presets().items()]
    with _open(directory) as db:
        # The catalog lists summaries; never send original uploads or full blocks here.
        for stored, legacy_rules in db.execute("""
            SELECT json_extract(document, '$.summary'),
                   CASE WHEN json_type(document, '$.summary.promptRegexCount') IS NULL
                        THEN json_extract(document, '$.preset.regexRules') END
              FROM presets ORDER BY name COLLATE NOCASE, id
        """):
            summary = PresetSummary.model_validate_json(stored).model_dump()
            if legacy_rules is not None:
                summary.update(regex_counts([PromptRegexRule.model_validate(r) for r in json.loads(legacy_rules)]))
            items.append(summary)
        defaults = dict(db.execute('SELECT card_id,preset_id FROM card_presets'))
    return items, defaults


def preview_preset(original: bytes, name: str, clean_only: bool = False) -> dict:
    doc = parse_preset_bytes(original, name, clean_only=clean_only)
    return {**doc.model_dump(exclude={'schemaVersion'}), 'stopStringCount': len(doc.sampling.stopStrings)}


def import_preset(directory: Path, original: bytes, name: str, clean_only: bool = False) -> dict:
    doc = parse_preset_bytes(original, name, clean_only=clean_only)
    key = uuid4().hex
    summary = _summary(key, doc, False)
    stored = json.dumps({'summary': summary, 'preset': doc.model_dump()}, ensure_ascii=False, separators=(',', ':'))
    with _open(directory) as db:
        db.execute('INSERT INTO presets VALUES (?,?,?,?,?,?)',
                   (key, doc.name, original, stored, summary['totalBlocks'], summary['flaggedBlocks']))
    return summary


def _document(directory: Path, key: str) -> tuple[PresetDocument, bool]:
    if (doc := get_builtin_preset(key)) is not None:
        return doc, True
    with _open(directory) as db:
        row = db.execute("SELECT json_extract(document, '$.preset') FROM presets WHERE id=?", (key,)).fetchone()
    if row is None:
        raise PresetNotFound(key)
    return PresetDocument.model_validate_json(row[0]), False


def preset_detail(directory: Path, key: str) -> dict:
    doc, built_in = _document(directory, key)
    return {'id': key, 'builtIn': built_in, **doc.model_dump(exclude={'schemaVersion'}),
            'stopStringCount': len(doc.sampling.stopStrings)}


def export_preset(directory: Path, key: str) -> dict:
    doc, _ = _document(directory, key)
    return {'data': base64.b64encode(export_preset_st_json(doc)).decode('ascii'), 'format': 'json', 'name': doc.name}


def remove_preset(directory: Path, key: str) -> None:
    if get_builtin_preset(key) is not None:
        raise CardError('Built-in presets cannot be removed')
    with _open(directory) as db:
        if db.execute('DELETE FROM presets WHERE id=?', (key,)).rowcount != 1:
            raise PresetNotFound(key)
        db.execute('DELETE FROM card_presets WHERE preset_id=?', (key,))


def set_default_preset(directory: Path, card_id: str, preset_id: str | None) -> None:
    with _open(directory) as db:
        db.execute('BEGIN IMMEDIATE')
        if not db.execute('SELECT 1 FROM cards WHERE id=?', (card_id,)).fetchone():
            raise CardNotFound(card_id)
        if preset_id is None:
            db.execute('DELETE FROM card_presets WHERE card_id=?', (card_id,))
        else:
            if not get_builtin_preset(preset_id) and not db.execute('SELECT 1 FROM presets WHERE id=?', (preset_id,)).fetchone():
                raise PresetNotFound(preset_id)
            db.execute('INSERT INTO card_presets VALUES (?,?) ON CONFLICT(card_id) DO UPDATE SET preset_id=excluded.preset_id',
                       (card_id, preset_id))


def default_preset_for_card(directory: Path, card_id: str) -> str | None:
    with _open(directory) as db:
        row = db.execute('SELECT preset_id FROM card_presets WHERE card_id=?', (card_id,)).fetchone()
    return row[0] if row else None


def preset_for_session(directory: Path, key: str, revision: int = 1) -> SessionPreset:
    doc, _ = _document(directory, key)
    return SessionPreset(presetId=key, revision=revision, builtinVersion=BUILTIN_VERSIONS.get(key),
                         defaultEnabled={b.id: b.enabled for b in doc.blocks},
                         **doc.model_dump(exclude={'schemaVersion', 'description'}))


def upgrade_builtin(current: SessionPreset, fresh: SessionPreset) -> SessionPreset:
    """Carry choices, never old prompt text or a system-role grant, into the new snapshot."""
    if current.presetId != fresh.presetId or fresh.builtinVersion is None or (current.builtinVersion or 1) >= fresh.builtinVersion:
        raise CardError('No newer version of the bound built-in preset is available')
    previous = {(b.groupId, b.id): b.enabled for b in current.blocks}
    single = {g.id for g in fresh.groups if g.selectionMode == 'single'}
    keep = {b.groupId for b in fresh.blocks if b.groupId in single and previous.get((b.groupId, b.id))}
    blocks = [b.model_copy(update={'enabled': previous.get((b.groupId, b.id), b.enabled and b.groupId not in keep)})
              for b in fresh.blocks]
    options = current.runtimeOptions.model_copy(update={'allowSystemRole': False})
    return fresh.model_copy(update={'blocks': blocks, 'runtimeOptions': options})
