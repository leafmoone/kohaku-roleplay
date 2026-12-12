"""Inspect JavaScript syntax and import references locally without resolving them."""

from __future__ import annotations

from functools import cache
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


def scan_modules(code: str) -> tuple[list[ModuleReference], bool]:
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
    return references, root.has_error
