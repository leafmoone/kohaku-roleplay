"""Read Character Card V3 archives in memory without extracting or executing them."""

import binascii
from collections import Counter
from collections.abc import Iterator
from contextlib import contextmanager
from io import DEFAULT_BUFFER_SIZE, BytesIO
from pathlib import PurePosixPath
from shutil import copyfileobj
from typing import IO
from urllib.parse import unquote
from zipfile import ZIP_DEFLATED, ZIP_STORED, BadZipFile, LargeZipFile, ZipFile, ZipInfo
from zlib import error as DeflateError

from pydantic import BaseModel, ConfigDict

from .errors import CardError

_IMAGE_SUFFIXES = frozenset({".png", ".jpg", ".jpeg", ".webp"})
_IMAGE_FORMATS = ("PNG", "JPEG", "WEBP")
_COMPRESSIONS = (ZIP_STORED, ZIP_DEFLATED)
_ARCHIVE_ERRORS = (BadZipFile, LargeZipFile, NotImplementedError, RuntimeError, OSError, EOFError,
                   UnicodeDecodeError, DeflateError, binascii.Error)


class CardMedia(BaseModel):
    model_config = ConfigDict(strict=True)
    key: str
    name: str
    kind: str
    member: str


def is_charx(raw: bytes) -> bool:
    return raw.startswith(b"PK\x03\x04")


def _local_path(name: str) -> bool:
    return bool(name) and "\\" not in name and ":" not in name and not any(ord(c) < 32 for c in name) and all(
        part not in ("", ".", "..") for part in name.split("/")
    )


@contextmanager
def open_charx(raw: bytes) -> Iterator[tuple[ZipFile, dict[str, ZipInfo]]]:
    if not raw:
        raise CardError("Choose a non-empty CHARX archive")
    try:
        archive = ZipFile(BytesIO(raw))
    except _ARCHIVE_ERRORS as exc:
        raise CardError("Cannot read the CHARX archive") from exc
    with archive:
        index = {}
        for item in archive.infolist():
            name = item.filename.removesuffix("/") if item.is_dir() else item.filename
            mode = (item.external_attr >> 16) & 0o170000
            if (not _local_path(name) or item.filename != item.orig_filename or name in index
                    or item.flag_bits & 1 or mode not in (0, 0o100000, 0o040000)):
                raise CardError("CHARX archive contains an unsafe, duplicate, or encrypted entry")
            index[name] = item
        manifest = index.get("card.json")
        if manifest is None or manifest.is_dir() or not manifest.file_size:
            raise CardError("CHARX archive needs a readable card.json at its root")
        yield archive, index


@contextmanager
def _open_member(archive: ZipFile, item: ZipInfo) -> Iterator[IO[bytes]]:
    if item.compress_type not in _COMPRESSIONS:
        raise CardError("CHARX reads only stored and deflated ZIP entries")
    if item.is_dir() or not item.file_size:
        raise CardError("CHARX entry must be a non-empty file")
    try:
        with archive.open(item) as stream:
            yield stream
            # Some image decoders stop before EOF. Finish the ZIP length and CRC checks.
            while stream.read(DEFAULT_BUFFER_SIZE):
                pass
            if stream.tell() != item.file_size:
                raise CardError('CHARX entry length does not match its directory')
    except _ARCHIVE_ERRORS as exc:
        raise CardError(f'Cannot read CHARX entry {item.filename!r}') from exc


def _member(archive: ZipFile, item: ZipInfo) -> bytes:
    with _open_member(archive, item) as stream, BytesIO() as output:
        copyfileobj(stream, output)
        return output.getvalue()


def read_charx_card(archive: ZipFile, index: dict[str, ZipInfo]) -> bytes:
    return _member(archive, index["card.json"])


def _image(archive: ZipFile, item: ZipInfo, bounds: tuple[int, int] | None) -> bytes:
    from PIL import Image, ImageOps, UnidentifiedImageError

    try:
        with _open_member(archive, item) as stream:
            with Image.open(stream, formats=_IMAGE_FORMATS) as probe:
                probe.verify()
            stream.seek(0)
            with Image.open(stream, formats=_IMAGE_FORMATS) as image:
                if bounds is None:
                    image.load()
                    return b''
                display = ImageOps.exif_transpose(image)
                display.thumbnail(bounds)
                display = display.convert('RGBA')
                display.info.clear()
                out = BytesIO()
                display.save(out, format='PNG')
                return out.getvalue()
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, SyntaxError, ValueError) as exc:
        raise CardError("Invalid CHARX image") from exc


def inspect_charx_media(archive: ZipFile, index: dict[str, ZipInfo], declared: object) -> tuple[list[CardMedia], bytes | None, dict[str, int]]:
    if not isinstance(declared, list):
        return [], None, {"invalid_asset": 1} if declared is not None else {}
    media = []
    warnings = Counter()
    checked_paths: dict[str, bool] = {}
    cover = None
    for i, row in enumerate(declared):
        if not isinstance(row, dict) or not all(isinstance(row.get(k), str) and row[k].strip() for k in ("name", "type", "uri")):
            warnings["invalid_asset"] += 1
            continue
        uri = row["uri"]
        if uri == "ccdefault:":
            continue
        if not uri.startswith(("embeded://", "embedded://")):
            warnings["external_asset"] += 1
            continue
        path = uri.split("://", 1)[1]
        if path not in index:
            path = unquote(path)
        if not _local_path(path) or path not in index:
            warnings["missing_asset"] += 1
            continue
        item = index[path]
        if PurePosixPath(path).suffix.lower() not in _IMAGE_SUFFIXES or item.compress_type not in _COMPRESSIONS:
            warnings["unsupported_asset"] += 1
            continue
        kind = row["type"]
        needs_cover = kind == "icon" and cover is None
        if checked_paths.get(path) is not False and (path not in checked_paths or needs_cover):
            try:
                checked = _image(archive, item, (480, 640) if needs_cover else None)
                checked_paths[path] = True
                if needs_cover:
                    cover = checked
            except (CardError, *_ARCHIVE_ERRORS):
                checked_paths[path] = False
        if not checked_paths[path]:
            warnings["invalid_asset"] += 1
            continue
        media.append(CardMedia(key=f"media-{i}", name=row["name"], kind=kind, member=path))
    return media, cover, dict(warnings)


def read_charx_image(raw: bytes, member: str) -> bytes:
    with open_charx(raw) as (archive, index):
        item = index.get(member)
        if item is None:
            raise CardError("CHARX image is missing")
        return _image(archive, item, (1600, 1200))
