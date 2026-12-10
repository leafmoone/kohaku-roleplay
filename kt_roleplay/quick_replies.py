"""Reusable player replies in the shared character library, ordered by creation."""

from pathlib import Path
from uuid import uuid4

from kohakuterrarium.modules.ui_owner import OwnerArgumentError

from .library import _open, _open_readonly


def list_quick_replies(directory: Path) -> list[dict[str, str]]:
    with _open_readonly(directory) as db:
        if db is None or not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='quick_replies'").fetchone():
            return []
        rows = db.execute('SELECT id, label, text FROM quick_replies ORDER BY sort_order, id')
        return [{'id': key, 'label': label, 'text': text} for key, label, text in rows]


def save_quick_reply(directory: Path, key: str | None, label: str, text: str) -> None:
    if not label.strip() or not text.strip():
        raise OwnerArgumentError('A quick reply requires a non-empty label and text')
    with _open(directory) as db:
        if key is None:
            db.execute('INSERT INTO quick_replies (id,label,text,sort_order) '
                       'SELECT ?,?,?,COALESCE(MAX(sort_order),0)+1 FROM quick_replies', (uuid4().hex, label.strip(), text))
        elif not db.execute('UPDATE quick_replies SET label=?, text=? WHERE id=?', (label.strip(), text, key)).rowcount:
            raise OwnerArgumentError(f'Unknown quick reply: {key}')


def delete_quick_reply(directory: Path, key: str) -> None:
    with _open(directory) as db:
        if not db.execute('DELETE FROM quick_replies WHERE id=?', (key,)).rowcount:
            raise OwnerArgumentError(f'Unknown quick reply: {key}')
