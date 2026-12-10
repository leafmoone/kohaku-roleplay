"""Read the self-contained page declared by an author in a CHARX archive."""

import re
from zipfile import ZipFile, ZipInfo

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .charx import _local_path, _member
from .errors import CardError

_MAX_HTML = 256 * 1024


class WebPanelSource(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid', str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=100)
    entry: str = Field(min_length=1, max_length=240)


class WebPanel(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid')
    title: str
    html: str


class OpeningPanel(BaseModel):
    marker: str
    panel: WebPanel


def read_opening_panels(rules: object, greetings: list[str]) -> dict[int, OpeningPanel]:
    """Discover literal opening markers backed by an authored HTML document, not a remote loader."""
    panels: dict[int, OpeningPanel] = {}
    for index, rule in enumerate(rules if isinstance(rules, list) else []):
        if (not isinstance(rule, dict) or rule.get('disabled') or rule.get('promptOnly')
                or rule.get('placement') != [2] or rule.get('minDepth') not in (0, None) or rule.get('trimStrings')):
            continue
        marker, title, html = (rule.get(key) for key in ('findRegex', 'scriptName', 'replaceString'))
        if (not isinstance(marker, str) or not re.fullmatch(r'<[\w-]+\s*/>', marker)
                or not any(marker in text for text in greetings) or not isinstance(title, str) or not isinstance(html, str)):
            continue
        page = re.fullmatch(r'\s*(?:```(?:html)?\s*\n)?((?:<!doctype\s+html[^>]*>\s*)?<html\b[^>]*>.*</html>)\s*(?:```)?\s*', html, re.IGNORECASE | re.DOTALL)
        if page and '{{' not in html and not re.search(r"\$(?:[0-9&`'$]|<)", html):
            panels[index] = OpeningPanel(marker=marker, panel=WebPanel(title=title, html=page[1]))
    return panels


def read_web_panel(archive: ZipFile, members: dict[str, ZipInfo], declaration: object) -> WebPanel:
    try:
        source = WebPanelSource.model_validate(declaration)
    except ValidationError as exc:
        raise CardError('webPanel requires a title and a local HTML entry') from exc
    if not _local_path(source.entry) or not source.entry.lower().endswith(('.html', '.htm')):
        raise CardError('webPanel.entry must be a local HTML file in the CHARX archive')
    item = members.get(source.entry)
    if item is None or item.is_dir():
        raise CardError('webPanel.entry is missing from the CHARX archive')
    if not 0 < item.file_size <= _MAX_HTML:
        raise CardError('The card web panel must be a nonempty HTML file of at most 256 KiB')
    try:
        html = _member(archive, item).decode('utf-8-sig')
    except UnicodeDecodeError as exc:
        raise CardError('The card web panel must be UTF-8 HTML') from exc
    if not html.strip():
        raise CardError('The card web panel must not be empty')
    return WebPanel(title=source.title, html=html)
