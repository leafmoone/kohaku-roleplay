"""Find repeated narration patterns without retaining history between requests."""

import re
from collections import Counter
from collections.abc import Iterable, Iterator, Mapping
from itertools import islice

_DIALOGUE = re.compile(r'“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"')
_PROTOCOL = re.compile(r'```.*?```|<UpdateVariable>.*?(?:</UpdateVariable>|\Z)', re.IGNORECASE | re.DOTALL)
_HAN = re.compile(r'[\u3400-\u9fff]{2,}')
_STOP = frozenset({
    '这个', '那个', '这里', '那里', '自己', '他们', '她们', '我们', '你们', '但是', '然后', '因为', '所以',
    '已经', '还是', '没有', '只是', '一个', '一些', '什么', '这样', '时候', '可以', '知道', '就是', '不是',
})
_FRAMES = (
    ('不像…更像', re.compile(r'不像.{1,12}更像')),
    ('不是…而是', re.compile(r'不是.{1,12}而是')),
    ('仿佛…一般', re.compile(r'仿佛.{1,10}一般')),
    ('一丝不易察觉', re.compile('一丝不易察觉')),
    ('某种难以言喻', re.compile('某种难以言喻')),
)


def _grams(text: str) -> Iterator[str]:
    for run in _HAN.findall(text):
        for size in (2, 3, 4):
            for i in range(len(run) - size + 1):
                yield run[i:i + size]


def _terms(value: object) -> Iterator[str]:
    if isinstance(value, Mapping):
        for name, child in value.items():
            yield str(name)
            yield from _terms(child)
    elif isinstance(value, list):
        for child in value:
            yield from _terms(child)
    elif isinstance(value, str) and len(value) <= 12:
        yield value


def cooldown(newest_first: Iterable[str], names: Iterable[str], keywords: Iterable[str],
             variables: object, card_texts: Iterable[str]) -> list[str]:
    """Rank by distinct turns, never by how often one reply repeats a phrase."""
    turns = [_DIALOGUE.sub(' ', _PROTOCOL.sub(' ', text)) for text in islice(newest_first, 6)]
    if len(turns) < 2:
        return []
    protected = {word for words in (names, keywords, _terms(variables)) for word in words if word}
    excluded = {part for word in protected for part in _grams(word)} | _STOP
    style = '\n'.join(card_texts)
    excluded.update(part for part, count in Counter(_grams(style)).items() if count >= 2)
    hits = Counter(part for text in turns for part in set(_grams(text)))
    ranked = {part: count for part, count in hits.items() if count >= 3 and part not in excluded
              and not any(piece in protected or piece in _STOP for piece in _grams(part))}
    for label, pattern in _FRAMES:
        count = sum(bool(pattern.search(text)) for text in turns)
        if count >= 2 and len(pattern.findall(style)) < 2 and label not in protected:
            ranked[label] = count
    covered = {part for label in ranked for part in _grams(label) if part != label}
    return sorted(ranked.keys() - covered, key=lambda p: (-ranked[p], -len(p), p))[:4]
