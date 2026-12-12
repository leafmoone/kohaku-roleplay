"""Inspect JavaScript syntax and import references locally without resolving them."""

from __future__ import annotations

import re
from functools import cache, lru_cache
from typing import TYPE_CHECKING, Literal, TypedDict
from urllib.parse import urlsplit

if TYPE_CHECKING:
    from tree_sitter import Language, Node


@cache
def _javascript() -> Language:
    from tree_sitter import Language
    from tree_sitter_javascript import language

    return Language(language())

_ReferenceKind = Literal['https', 'relative', 'unsupported']


class ModuleReference(TypedDict):
    specifier: str | None
    kind: _ReferenceKind
    dynamic: bool


def _literal(node: Node | None, source: bytes) -> str | None:
    if node is None or node.type != 'string' or len(node.named_children) != 1 or node.named_children[0].type != 'string_fragment':
        return None
    value = source[node.start_byte + 1:node.end_byte - 1].decode('utf-8')
    return value if value and not any(c.isspace() or ord(c) < 32 for c in value) else None


def _kind(specifier: str | None, dynamic: bool) -> _ReferenceKind:
    if dynamic or specifier is None:
        return 'unsupported'
    if specifier.startswith(('./', '../')):
        return 'relative'
    try:
        url = urlsplit(specifier)
        if url.scheme == 'https' and url.hostname and not url.username and not url.password and not url.fragment:
            return 'https'
    except ValueError:
        return 'unsupported'
    return 'unsupported'


_MVU_PACKAGE = re.compile(
    r'/(?:gh/)?MagicalAstrogy/MagVarUpdate(?:@[\w.-]+|/(?:raw/)?[\w.-]+)?/artifact/bundle\.js',
    re.IGNORECASE,
)


def _mvu_import(statement: Node, source: bytes) -> bool:
    if statement.type != 'import_statement':
        return False
    parts = [item for item in statement.named_children if item.type != 'comment']
    if len(parts) != 1:
        return False
    specifier = _literal(parts[0], source)
    return bool(specifier and _kind(specifier, False) == 'https' and _MVU_PACKAGE.fullmatch(urlsplit(specifier).path))


@lru_cache(maxsize=32)
def inspect_modules(code: str) -> tuple[list[ModuleReference], bool, bool]:
    from tree_sitter import Parser

    source = code.encode('utf-8')
    root = Parser(_javascript()).parse(source).root_node
    pending = [root]
    references: list[ModuleReference] = []
    seen: set[tuple[str | None, bool]] = set()
    while pending:
        node = pending.pop()
        if node.type in ('import_statement', 'export_statement') and (arg := node.child_by_field_name('source')):
            dynamic = False
        elif node.type == 'call_expression' and (callee := node.child_by_field_name('function')) and callee.type == 'import':
            dynamic = True
            args = node.child_by_field_name('arguments')
            arg = next((n for n in args.named_children if n.type != 'comment'), None) if args else None
            if args:
                pending.append(args)
        else:
            pending.extend(reversed(node.named_children))
            continue
        ref = _literal(arg, source)
        if (ref, dynamic) not in seen:
            seen.add((ref, dynamic))
            references.append(ModuleReference(specifier=ref, kind=_kind(ref, dynamic), dynamic=dynamic))
    pure_mvu = bool(references) and not root.has_error and all(
        _mvu_import(node, source) for node in root.named_children if node.type != 'comment'
    )
    return references, root.has_error, pure_mvu


def scan_modules(code: str) -> tuple[list[ModuleReference], bool]:
    references, invalid, _ = inspect_modules(code)
    return references, invalid
