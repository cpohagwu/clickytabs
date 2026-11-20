"""Streaming directive parser + validator.

The brain writes visual directives inline, in plain text, so any model can use them:

    The <point to="e17" label="Add to cart"/>Add to cart button is under the price.

`DirectiveParser` splits the streamed reply into speech text and tags. It is chunk-boundary safe (a tag may arrive one
character at a time), tags are never spoken, and `at_char` records where in the spoken text each tag sat, so the
client can fire it while the voice says the words after it.

- inline tags: <point/>, <mark/>, <arrow/>, <path/>, <scroll/>, <clear/>; a missing "/" is tolerated, stray closing
  tags are dropped;
- block tags: <scene ...>brief</scene> and <task ...>goal</task> are captured whole, never spoken;
- other tag-shaped text: HTML-ish formatting tags (<b>, </p>, <br/>, <thinking>, ...) and any tag with attributes are
  dropped; a bare unknown word tag such as <Enter> is spoken as its word; a "<" that starts no tag is plain text.

`DirectiveValidator` turns raw tags into protocol directives checked against the turn's page: element ids must exist
in the newest snapshot, coordinates are converted from the model's convention (ModelInfo.coord_space) to screenshot
pixels and must lie on the screenshot. Anything invalid is dropped and counted (the brain eval scores it).
"""

from __future__ import annotations

import html
import logging
import re
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from clicky.capabilities.base import CoordSpace
from clicky.kit.catalog import find_model, find_part, find_step, library_parts, model_info, spoken_term, spot_terms
from clicky.protocol.events import (
    MAX_FLOW_BOXES,
    MAX_NOTE_TEXT_CHARS,
    MAX_ROW_CELLS,
    ArrowDirective,
    ClearDirective,
    Directive,
    EraseDirective,
    MarkDirective,
    ModelDirective,
    NoteDirective,
    PartDirective,
    PathDirective,
    PointDirective,
    ScrollDirective,
    StepDirective,
    WriteDirective,
)
from clicky.protocol.page import PageContext

log = logging.getLogger(__name__)

POINTER_TAGS = frozenset({"point", "mark", "arrow", "path", "scroll", "clear"})
NOTE_TAGS = frozenset({"note", "erase"})
MODEL_TAGS = frozenset({"show", "part", "step"})
INLINE_TAGS = POINTER_TAGS | NOTE_TAGS | MODEL_TAGS
# Line tags hold one line of a note. They are forgiving: a line ends at its closing tag, a newline, the next known tag,
# MAX_LINE_CHARS or the end of the reply, so a forgotten "</w>" never swallows the rest of the answer.
LINE_TAGS = frozenset({"w", "row", "flow"})
BLOCK_TAGS = frozenset({"scene", "task", "build"})
KNOWN_TAGS = INLINE_TAGS | LINE_TAGS | BLOCK_TAGS
# Formatting/wrapper tags some models emit around (or inside) an answer: dropped without a word.
SILENT_TAGS = frozenset({
    "a", "answer", "b", "br", "code", "div", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "kbd", "li", "ol",
    "p", "pre", "reply", "response", "s", "small", "span", "speak", "speech", "strong", "sub", "sup", "thinking", "u",
    "ul",
})
MAX_TAG_CHARS = 400                       # "<point ... />" longer than this is malformed
MAX_UNKNOWN_TAG_CHARS = 40                # "<b>", "<Enter>"; a longer "<word ..." without ">" is plain text
MAX_BLOCK_CHARS = {"scene": 60_000, "task": 2_000, "build": 2_000}
MAX_LINE_CHARS = 300
MAX_DIRECTIVES_PER_TURN = 8               # pointer tags
MAX_NOTE_DIRECTIVES = 30                  # notes, lines, erase
MAX_MODEL_DIRECTIVES = 12                 # show, part, step
MAX_LABEL_CHARS = 60
MAX_PATH_POINTS = 64

_TAG_START = re.compile(r"<(/?)([A-Za-z][\w-]*)")
_ATTR = re.compile(r"""([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+))""")
_XY = re.compile(r"^\s*\(?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*\)?\s*$")
_ELEMENT_ID = re.compile(r"^\s*[#\[]?\s*[eE]([1-9]\d{0,3})\s*\]?\s*$")
MARK_STYLES = ("circle", "box", "underline", "glow")

# ------------------------------------------------------------------------------------------------------ parsing


@dataclass(frozen=True)
class SpeechText:
    text: str


@dataclass(frozen=True)
class RawTag:
    """An inline tag as the model wrote it; `at_char` = spoken characters before it in the whole reply."""

    at_char: int
    name: str
    attrs: dict[str, str]


@dataclass(frozen=True)
class RawBlock:
    at_char: int
    name: str
    attrs: dict[str, str]
    body: str


@dataclass(frozen=True)
class RawLine:
    """A line tag (<w>, <row>, <flow>) and its content, which is never spoken."""

    at_char: int
    name: str
    attrs: dict[str, str]
    body: str


ParserEvent = SpeechText | RawTag | RawBlock | RawLine
# Where an unclosed line ends: a newline, or the start of any known tag (its own closing tag included).
_LINE_STOP = re.compile(r"\n|<\s*/?\s*(" + "|".join(sorted(KNOWN_TAGS, key=len, reverse=True)) + r")(?![\w-])",
                        re.IGNORECASE)


def parse_attrs(text: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    for match in _ATTR.finditer(text):
        value = next(v for v in match.groups()[1:] if v is not None)
        attrs.setdefault(match.group(1).lower(), html.unescape(value))
    return attrs


class DirectiveParser:
    def __init__(self) -> None:
        self._buffer = ""
        self._spoken = 0                  # characters of speech text emitted so far
        self._block: tuple[str, dict[str, str], int] | None = None   # (name, attrs, at_char) of an open block tag
        self._line: tuple[str, dict[str, str], int] | None = None    # the same for an open line tag
        self.dropped = 0                  # malformed or oversized tags

    @property
    def spoken_chars(self) -> int:
        return self._spoken

    def feed(self, chunk: str) -> list[ParserEvent]:
        self._buffer += chunk
        return self._drain(final=False)

    def close(self) -> list[ParserEvent]:
        events = self._drain(final=True)
        if self._line is not None:        # the reply ended inside a line: that is where the line ends
            name, attrs, at_char = self._line
            events.append(RawLine(at_char, name, attrs, self._buffer[:MAX_LINE_CHARS].strip()))
            self._line = None
            self._buffer = ""
        if self._block is not None:
            log.debug("unterminated <%s> block dropped", self._block[0])
            self.dropped += 1
            self._block = None
            self._buffer = ""
        rest, self._buffer = self._buffer, ""
        if rest and not _TAG_START.match(rest):
            events.append(self._text(rest))
        elif rest:
            self.dropped += 1             # a tag cut off by the end of the reply
        return events

    def _text(self, text: str) -> SpeechText:
        self._spoken += len(text)
        return SpeechText(text)

    def _drain(self, *, final: bool) -> list[ParserEvent]:
        events: list[ParserEvent] = []
        while self._buffer:
            if self._line is not None:
                if not self._close_line(events, final=final):
                    break
                continue
            if self._block is not None:
                if not self._close_block(events):
                    break
                continue
            start = self._buffer.find("<")
            if start == -1:
                events.append(self._text(self._buffer))
                self._buffer = ""
                break
            if start:
                events.append(self._text(self._buffer[:start]))
                self._buffer = self._buffer[start:]
            if not self._tag(events, final=final):
                break
        return events

    def _close_block(self, events: list[ParserEvent]) -> bool:
        """Consume an open block's body; False = wait for more input."""
        assert self._block is not None
        name, attrs, at_char = self._block
        end = re.search(rf"</\s*{name}\s*>", self._buffer, re.IGNORECASE)
        if end is None:
            if len(self._buffer) > MAX_BLOCK_CHARS[name]:
                log.debug("<%s> block over %d chars dropped", name, MAX_BLOCK_CHARS[name])
                self.dropped += 1
                self._block = None
                self._buffer = ""
            return False
        events.append(RawBlock(at_char, name, attrs, self._buffer[:end.start()]))
        self._buffer = self._buffer[end.end():]
        self._block = None
        return True

    def _close_line(self, events: list[ParserEvent], *, final: bool) -> bool:
        """Consume an open line's content up to where it ends; False = wait for more input."""
        assert self._line is not None
        name, attrs, at_char = self._line
        buffer = self._buffer
        stop = _LINE_STOP.search(buffer, 0, MAX_LINE_CHARS + 1)
        if stop is not None and stop.end() == len(buffer) and stop.group(1) and not final:
            stop = None                   # "<w" at the end of a chunk may still grow into "<wrap": wait
        if stop is None:
            if len(buffer) <= MAX_LINE_CHARS and not final:
                return False
            end = rest = min(len(buffer), MAX_LINE_CHARS)
        else:
            end = rest = stop.start()
            closing = re.match(rf"</\s*{name}\s*>", buffer[end:], re.IGNORECASE)
            if closing is not None:
                rest = end + closing.end()            # its own closing tag goes with it
        events.append(RawLine(at_char, name, attrs, buffer[:end].strip()))
        self._buffer = buffer[rest:]
        self._line = None
        return True

    def _tag(self, events: list[ParserEvent], *, final: bool) -> bool:
        """The buffer starts with "<". Consume one tag or one literal "<"; False = wait for more input."""
        buffer = self._buffer
        match = _TAG_START.match(buffer)
        if match is None:
            if len(buffer) < 3 and not final and re.fullmatch(r"</?", buffer):
                return False                       # "<" or "</" at a chunk end: the name may follow
            events.append(self._text("<"))
            self._buffer = buffer[1:]
            return True
        name = match.group(2).lower()
        if match.end() == len(buffer) and not final:
            return False                           # the name itself may still be growing ("<po" -> "<point")
        end = buffer.find(">", match.end())
        inner_lt = buffer.find("<", match.end())
        if inner_lt != -1 and (end == -1 or inner_lt < end):    # a tag never contains "<": this one is broken off
            if name in KNOWN_TAGS:
                self.dropped += 1
                self._buffer = buffer[inner_lt:]
            else:
                events.append(self._text("<"))
                self._buffer = buffer[1:]
            return True
        if end == -1:
            # Known tags may be long ("<point ... label=...>"); anything else must close soon, or it was plain text.
            limit = MAX_TAG_CHARS if name in KNOWN_TAGS else MAX_UNKNOWN_TAG_CHARS
            if len(buffer) <= limit and not final:
                return False
            if name in KNOWN_TAGS:                 # malformed known tag: speak nothing of it
                self.dropped += 1
                self._buffer = "" if final else buffer[match.end():]   # cut off by the reply's end: all of it
            else:
                events.append(self._text("<"))     # not a tag after all ("<x and y")
                self._buffer = buffer[1:]
            return True
        inner = buffer[match.end():end]
        self._buffer = buffer[end + 1:]
        closing = match.group(1) == "/"
        if name not in KNOWN_TAGS:
            if not closing and name not in SILENT_TAGS and not inner.strip(" /"):
                events.append(self._text(match.group(2)))    # "<Enter>" -> "Enter"
            return True
        if closing:
            return True                                     # "</point>": nothing to do
        attrs = parse_attrs(inner)
        self_closing = inner.rstrip().endswith("/")
        if name in BLOCK_TAGS:
            if self_closing:
                events.append(RawBlock(self._spoken, name, attrs, ""))
            else:
                self._block = (name, attrs, self._spoken)
            return True
        if name in LINE_TAGS:
            if self_closing:
                events.append(RawLine(self._spoken, name, attrs, ""))
            else:
                self._line = (name, attrs, self._spoken)
            return True
        events.append(RawTag(self._spoken, name, attrs))
        return True


# --------------------------------------------------------------------------------------------------- validation


@dataclass(frozen=True)
class TaskRequest:
    """A validated <task>. Cookie scope never comes from the model."""

    goal: str
    start_url: str | None
    session: bool
    cross_site: bool


@dataclass(frozen=True)
class SceneRequest:
    """A validated <scene>: the brain's brief for the codegen model, which writes the code (brain/scenes.py)."""

    kind: str
    title: str
    brief: str


@dataclass(frozen=True)
class BuildRequest:
    """A model the catalog lacks (<build>, or <show> of an unknown model): the codegen model describes it as kit parts
    (brain/builds.py), which the extension draws as they arrive."""

    model_id: str
    title: str
    brief: str


@dataclass
class DirectiveStats:
    total: int = 0
    valid: int = 0
    problems: list[str] = field(default_factory=list)

    @property
    def invalid(self) -> int:
        return self.total - self.valid


def _label(attrs: dict[str, str]) -> str | None:
    label = " ".join((attrs.get("label") or "").split())
    return label[:MAX_LABEL_CHARS] or None


def _line_text(text: str | None, limit: int = MAX_NOTE_TEXT_CHARS) -> str:
    return " ".join((text or "").split())[:limit]


def _family(name: str) -> str:
    if name in NOTE_TAGS or name in LINE_TAGS:
        return "note"
    if name in MODEL_TAGS or name == "build":
        return "model"
    return "pointer"


def _number(value: str | None) -> float | None:
    if value is None:
        return None
    try:
        number = float(value.strip().rstrip("px"))
    except ValueError:
        return None
    return number if number == number and abs(number) < 1e6 else None     # no NaN / absurd values


class DirectiveValidator:
    """Checks raw tags against the turn's page and converts coordinates to screenshot pixels."""

    def __init__(self, page: PageContext | None, coord_space: CoordSpace | None, *,
                 max_directives: int = MAX_DIRECTIVES_PER_TURN, id_prefix: str = "turn") -> None:
        self.stats = DirectiveStats()
        self._ids = {mark.id for mark in page.elements} if page else set()
        self._page = page
        self._coord_space = coord_space if page is not None else None
        self._limits = {"pointer": max_directives, "note": MAX_NOTE_DIRECTIVES, "model": MAX_MODEL_DIRECTIVES}
        self._used = {"pointer": 0, "note": 0, "model": 0}
        # Notes and models live in the tab, not in the backend: each turn starts from what the page context says is
        # showing (the newest note is the current one) and names new ones after the turn.
        self._prefix = re.sub(r"[^A-Za-z0-9_-]", "", id_prefix)[:6] or "turn"
        self._minted = 0
        self.note_id: str | None = page.notes[-1].note_id if page is not None and page.notes else None
        self.model: tuple[str, str | None] | None = (
            (page.model.model_id, page.model.prefab) if page is not None and page.model is not None else None)
        if page is not None and page.screenshot is not None:
            self._width, self._height = float(page.screenshot.width), float(page.screenshot.height)
        elif page is not None:
            self._width, self._height = float(page.viewport.width), float(page.viewport.height)
        else:
            self._width = self._height = 0.0

    # ---------------------------------------------------------------------------------------------- refs

    def element(self, ref: str | None) -> str | None:
        """A known element id ("e17"), tolerating "#e17", "[e17]" and "E17"."""
        match = _ELEMENT_ID.match(ref or "")
        if match is None:
            return None
        ident = f"e{match.group(1)}"
        return ident if ident in self._ids else None

    def point(self, x: float | None, y: float | None) -> tuple[float, float] | None:
        """Model coordinates -> screenshot pixels, or None if the model can't point by coordinates / off-image."""
        if x is None or y is None or self._coord_space is None or not self._width:
            return None
        scale = {"image_px": (1.0, 1.0), "norm1000": (self._width / 1000, self._height / 1000),
                 "norm1": (self._width, self._height)}[self._coord_space]
        px, py = x * scale[0], y * scale[1]
        slack_x, slack_y = self._width * 0.02, self._height * 0.02
        if not (-slack_x <= px <= self._width + slack_x and -slack_y <= py <= self._height + slack_y):
            return None
        return (round(min(max(px, 0.0), self._width - 1), 1), round(min(max(py, 0.0), self._height - 1), 1))

    def _xy_ref(self, ref: str | None) -> tuple[float, float] | None:
        match = _XY.match(ref or "")
        return self.point(float(match.group(1)), float(match.group(2))) if match else None

    def ref(self, ref: str | None) -> str | None:
        """An element id or "x,y" (screenshot px) as the overlay's resolveRef expects."""
        if element := self.element(ref):
            return element
        if xy := self._xy_ref(ref):
            return f"{xy[0]:g},{xy[1]:g}"
        return None

    # --------------------------------------------------------------------------------------------- checks

    def _reject(self, tag: str, why: str) -> None:
        self.stats.problems.append(f"<{tag}>: {why}")

    def _mint(self, kind: str) -> str:
        self._minted += 1
        return f"{self._prefix}-{kind}{self._minted}"

    def _admit(self, name: str, count: int = 1) -> bool:
        """Room for `count` more directives of this tag's family in this reply."""
        family = _family(name)
        if self._used[family] + count > self._limits[family]:
            self._reject(name, f"more than {self._limits[family]} {family} directives in one reply")
            return False
        return True

    def _accept(self, name: str, count: int = 1) -> None:
        self._used[_family(name)] += count
        self.stats.valid += 1

    def check(self, tag: RawTag) -> Directive | BuildRequest | None:
        self.stats.total += 1
        if not self._admit(tag.name):
            return None
        result = self._build(tag)
        if result is not None:
            self._accept(tag.name)
        return result

    def _build(self, tag: RawTag) -> Directive | BuildRequest | None:
        attrs = tag.attrs
        name = tag.name
        if name == "clear":
            return ClearDirective()
        if name in NOTE_TAGS:
            return self._note(name, attrs)
        if name in MODEL_TAGS:
            return self._model(name, attrs)
        if self._page is None:
            self._reject(name, "no page context this turn")
            return None
        if name == "point":
            if element := self.element(attrs.get("to")):
                return PointDirective(to=element, label=_label(attrs))
            xy = self.point(_number(attrs.get("x")), _number(attrs.get("y"))) or self._xy_ref(attrs.get("to"))
            if xy is not None:
                return PointDirective(x=xy[0], y=xy[1], label=_label(attrs))
            self._reject(name, self._why(attrs.get("to"), attrs.get("x")))
            return None
        if name == "mark":
            target = self.ref(attrs.get("to"))
            if target is None:
                self._reject(name, self._why(attrs.get("to")))
                return None
            style = (attrs.get("style") or "circle").strip().lower()
            return MarkDirective(to=target, style=style if style in MARK_STYLES else "circle",  # type: ignore[arg-type]
                                 label=_label(attrs))
        if name == "arrow":
            source = self.ref(attrs.get("from") or attrs.get("source"))
            target = self.ref(attrs.get("to") or attrs.get("target"))
            if source is None or target is None:
                self._reject(name, "unknown or missing from/to")
                return None
            return ArrowDirective(source=source, target=target, label=_label(attrs))
        if name == "path":
            raw = re.findall(r"(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)", attrs.get("points") or "")
            points = [self.point(float(x), float(y)) for x, y in raw[:MAX_PATH_POINTS]]
            if len(points) < 2 or any(p is None for p in points):
                self._reject(name, "needs at least two on-screen points")
                return None
            return PathDirective(points=[p for p in points if p is not None], label=_label(attrs))
        if name == "scroll":
            if element := self.element(attrs.get("to")):
                return ScrollDirective(to=element)
            self._reject(name, self._why(attrs.get("to")))
            return None
        self._reject(name, "unknown directive")
        return None

    # ------------------------------------------------------------------------------------------- notes, models

    def _note(self, name: str, attrs: dict[str, str]) -> Directive | None:
        if name == "erase":
            self.note_id = None
            self.model = None
            return EraseDirective()
        self.note_id = self._mint("n")
        return NoteDirective(note_id=self.note_id, title=_line_text(attrs.get("title"), 80) or None,
                             near=self.element(attrs.get("near")))

    def _model(self, name: str, attrs: dict[str, str]) -> Directive | BuildRequest | None:
        if name == "show":
            wanted = _line_text(attrs.get("model") or attrs.get("name") or attrs.get("id"), 80)
            title = _line_text(attrs.get("title"), 80)
            if not wanted:
                self._reject(name, "missing model")
                return None
            model_id = self._mint("m")
            prefab = find_model(wanted)
            if prefab is None:                        # neither a prefab nor in the library: the codegen model builds it
                self.model = (model_id, None)
                return BuildRequest(model_id=model_id, title=title or wanted[:1].upper() + wanted[1:], brief=wanted)
            return self._show(model_id, prefab.id, title or prefab.title)
        if self.model is None:
            self._reject(name, "no model is showing")
            return None
        model_id, prefab_id = self.model
        prefab = model_info(prefab_id)
        if prefab is None:
            self._reject(name, "only catalog models have named parts and steps")
            return None
        if name == "part":
            part = find_part(prefab, attrs.get("name") or attrs.get("to"))
            if part is None:
                self._reject(name, f"{prefab.id} has no part {attrs.get('name')!r}")
                return None
            return PartDirective(model_id=model_id, name=part.name, label=_label(attrs) or part.label)
        step = find_step(prefab, attrs.get("name"))
        if step is None:
            self._reject(name, f"{prefab.id} has no step {attrs.get('name')!r}")
            return None
        return StepDirective(model_id=model_id, name=step)

    def _show(self, model_id: str, prefab_id: str, title: str) -> ModelDirective:
        """A prefab, or a library model with its parts."""
        self.model = (model_id, prefab_id)
        return ModelDirective(model_id=model_id, prefab=prefab_id, title=title[:80], parts=library_parts(prefab_id))

    def spot(self, name: str) -> PartDirective | None:
        """A part of the showing catalog model that the speech named without a tag: lit up all the same."""
        if self.model is None or self.model[1] is None or self._used["model"] >= self._limits["model"]:
            return None
        prefab = model_info(self.model[1])
        part = find_part(prefab, name) if prefab is not None else None
        if part is None:
            return None
        self._used["model"] += 1
        return PartDirective(model_id=self.model[0], name=part.name, label=part.label)

    def spot_pattern(self) -> tuple[re.Pattern[str], dict[str, str], frozenset[str]] | None:
        return spot_terms(self.model[1]) if self.model is not None and self.model[1] is not None else None

    def line(self, raw: RawLine) -> list[Directive]:
        """A note line (<w>, <row>, <flow>); a line with no note open starts one first."""
        self.stats.total += 1
        directive = self._line(raw)
        if directive is None:
            return []
        opens = self.note_id is None
        if not self._admit(raw.name, 2 if opens else 1):
            return []
        out: list[Directive] = []
        if opens:
            self.note_id = self._mint("n")
            out.append(NoteDirective(note_id=self.note_id))
        out.append(directive.model_copy(update={"note_id": self.note_id}))
        self._accept(raw.name, len(out))
        return out

    def _line(self, raw: RawLine) -> WriteDirective | None:
        text = _line_text(raw.body)
        if not text:
            self._reject(raw.name, "empty line")
            return None
        placeholder = "pending"                       # the real note id is set by line()
        if raw.name == "row":
            cells = [_line_text(cell, 80) for cell in text.strip().strip("|").split("|")]
            cells = [cell for cell in cells if cell][:MAX_ROW_CELLS]
            if not cells:
                self._reject(raw.name, "a row needs cells separated by |")
                return None
            return WriteDirective(note_id=placeholder, style="row", text=" | ".join(cells), cells=cells)
        if raw.name == "flow":
            boxes = [_line_text(box, 80) for box in re.split(r"\s*(?:->|=>|\u2192|\u27f6)\s*", text)]
            boxes = [box for box in boxes if box][:MAX_FLOW_BOXES]
            if not boxes:
                self._reject(raw.name, "a flow needs boxes separated by ->")
                return None
            return WriteDirective(note_id=placeholder, style="flow", text=" \u2192 ".join(boxes), cells=boxes)
        style = (raw.attrs.get("as") or raw.attrs.get("style") or "text").strip().lower()
        kind = ("math" if style in ("math", "formula", "tex", "latex", "equation")
                else "title" if style in ("title", "heading") else "text")
        return WriteDirective(note_id=placeholder, style=kind, text=text)  # type: ignore[arg-type]

    def _why(self, ref: str | None, x: str | None = None) -> str:
        if ref and _ELEMENT_ID.match(ref):
            return f"{ref.strip()} is not an element of this page"
        if (ref and _XY.match(ref)) or x is not None:
            return "coordinates off the screenshot" if self._coord_space else "this model cannot point by coordinates"
        return "missing target"

    # --------------------------------------------------------------------------------------------- blocks

    def block(self, block: RawBlock) -> TaskRequest | SceneRequest | BuildRequest | ModelDirective | None:
        if block.name == "task":
            return self.task(block)
        if block.name == "build":
            return self.build(block)
        kind = (block.attrs.get("kind") or "").strip().lower()
        if kind == "three":
            # 3D is drawn by the kit from parts (a build), never by model-written code on the scene stage.
            return self.build(block)
        title = " ".join((block.attrs.get("title") or "").split())[:80]
        brief = block.body.strip()
        if kind not in ("three", "canvas", "svg", "html") or not (brief or title):
            self._reject("scene", "needs kind three|canvas|svg|html and a brief")
            return None
        return SceneRequest(kind, title, brief)

    def build(self, block: RawBlock) -> BuildRequest | ModelDirective | None:
        self.stats.total += 1
        title = _line_text(block.attrs.get("title"), 80)
        brief = block.body.strip()[:MAX_BLOCK_CHARS["build"]]
        if not (title or brief):
            self._reject("build", "needs a title or a brief")
            return None
        if not self._admit("build"):
            return None
        model_id = self._mint("m")
        self._accept("build")
        ready = find_model(title) if title else None
        if ready is not None:                         # a prefab or library model: shown at once, nothing to build
            return self._show(model_id, ready.id, title)
        self.model = (model_id, None)
        return BuildRequest(model_id=model_id, title=title or "Model", brief=brief or title)

    def task(self, block: RawBlock) -> TaskRequest | None:
        goal = " ".join(block.body.split())
        if not 3 <= len(goal) <= 500:
            self._reject("task", "the goal must be 3-500 characters")
            return None
        start_url = (block.attrs.get("start_url") or "").strip() or None
        target_host = None
        if start_url is not None:
            parts = urlsplit(start_url)
            if parts.scheme not in ("http", "https") or not parts.hostname or len(start_url) > 2000:
                self._reject("task", "start_url must be an http(s) URL")
                return None
            target_host = parts.hostname
        session = (block.attrs.get("session") or "no").strip().lower() in ("yes", "true", "1")
        tab_host = urlsplit(self._page.url).hostname if self._page is not None else None
        # Any host change counts as cross-site here; the extension scopes cookies by registrable domain.
        cross_site = target_host is not None and _bare(target_host) != _bare(tab_host)
        return TaskRequest(goal=goal, start_url=start_url, session=session, cross_site=cross_site)


def _bare(host: str | None) -> str:
    host = (host or "").lower()
    return host[4:] if host.startswith("www.") else host


# ---------------------------------------------------------------------------------------------- combined stream


def _spoken_line(directive: Directive) -> str:
    """How a note line sounds when it has to stand in for words: a formula is "this", a flow its steps."""
    if not isinstance(directive, WriteDirective):
        return ""
    if directive.style == "math":
        return "this"
    if directive.style == "flow" and directive.cells:
        return ", then ".join(directive.cells)
    if directive.style == "row" and directive.cells:
        return ", ".join(directive.cells)
    return directive.text


@dataclass(frozen=True)
class DirectiveAt:
    at_char: int
    directive: Directive


ReplyEvent = SpeechText | DirectiveAt | TaskRequest | SceneRequest | BuildRequest


LABEL_HOLD_CHARS = 24                     # speech held after a labelled tag while deciding whether its name follows
_CONNECTORS = frozenset({"or", "and", "to", "then", "for"})
_ACTIONS = frozenset({"click", "press", "tap", "select", "choose", "use", "open", "hit", "pick", "try"})
_FIRST_WORD = re.compile(r"[A-Za-z']+")
_WORD = re.compile(r"[A-Za-z0-9]+")
_WORDS = re.compile(r"[A-Za-z0-9']+")


class ReplyParser:
    """Parser + validator: brain deltas in, speech text and validated directives out.

    Small models sometimes write a tag *instead of* the words ("Click <point label="Close"/>."), which would leave a
    hole in the speech. After a labelled point/mark, the next few characters are held; if what follows is clearly not
    the thing's name - punctuation, the end of the reply, a connector such as "or"/"to", or, right after an action verb
    ("Click <tag/>Right above it"), words that share none of the label's - the label is spoken in its place. Models
    that name the thing after the tag (as the prompts ask) are never changed.
    """

    def __init__(self, page: PageContext | None, coord_space: CoordSpace | None, *, id_prefix: str = "turn") -> None:
        self.parser = DirectiveParser()
        self.validator = DirectiveValidator(page, coord_space, id_prefix=id_prefix)
        self.raw: list[str] = []          # the reply exactly as written (tags included): history replays it
        self.spoken_labels = 0            # labels spoken in place of missing words
        self._label: str | None = None    # label of the last tag, while deciding whether its name follows
        self._held: list[str] = []
        self._shift = 0                   # characters of injected labels: later directives move right
        self._tail = ""                   # last speech character emitted
        self._recent = ""                 # the last few dozen characters of speech emitted
        self._squeeze = False             # after a removed <scene>/<task> block: drop the doubled whitespace
        self._line_words: str | None = None   # a line written mid-sentence, until we know if it replaced words
        self._line_held = ""
        self._spot_buf = ""                  # speech held back until its last word is complete (part spotting)
        self._spotted: dict[str, set[str]] = {}   # model id -> parts already lit up in this reply
        self._said = 0                        # characters of speech handed out so far

    @property
    def stats(self) -> DirectiveStats:
        return self.validator.stats

    @property
    def raw_text(self) -> str:
        return "".join(self.raw)

    def feed(self, delta: str) -> list[ReplyEvent]:
        self.raw.append(delta)
        return self._validated(self.parser.feed(delta), final=False)

    def close(self) -> list[ReplyEvent]:
        return self._validated(self.parser.close(), final=True)

    def _validated(self, events: list[ParserEvent], *, final: bool) -> list[ReplyEvent]:
        out: list[ReplyEvent] = []
        for event in events:
            if isinstance(event, SpeechText):
                if event.text:
                    self._speech(event.text, out)
            elif isinstance(event, RawTag):
                directive = self.validator.check(event)
                if isinstance(directive, BuildRequest):
                    self._settle(out)
                    self._push(directive, out)
                    self._squeeze = True
                elif directive is not None:
                    self._settle(out)
                    if isinstance(directive, PartDirective):
                        self._spotted.setdefault(directive.model_id, set()).add(directive.name)
                    self._push(DirectiveAt(event.at_char + self._shift, directive), out)
                    label = getattr(directive, "label", None)
                    if isinstance(directive, PointDirective | MarkDirective) and label:
                        self._label = label
                if event.name not in POINTER_TAGS:
                    self._squeeze = True          # "Here it is. <show/> This is" -> one space, even if dropped
            elif isinstance(event, RawLine):
                self._settle(out)
                self._flush_line(out, final=False)
                written = self.validator.line(event)
                for directive in written:
                    self._push(DirectiveAt(event.at_char + self._shift, directive), out)
                self._squeeze = True      # "another, <w>...</w> you" -> "another, you"
                before = self._recent.rstrip()
                if written and before and before[-1] not in ".!?:":
                    self._line_words = _spoken_line(written[-1])
            else:
                request = self.validator.block(event)
                self._settle(out)
                self._squeeze = True      # "Sure. <scene>…</scene> It's coming." -> "Sure. It's coming."
                if isinstance(request, ModelDirective):          # a <build> of a ready-made model: timed like <show>
                    self._push(DirectiveAt(event.at_char + self._shift, request), out)
                elif request is not None:
                    self._push(request, out)
        if final:
            self._flush_line(out, final=True)
            self._settle(out)
            self._spot_flush(out)
        return out

    def _push(self, event: ReplyEvent, out: list[ReplyEvent]) -> None:
        """A non-speech event, after any speech still held back, so the order of words and tags is kept."""
        self._spot_flush(out)
        out.append(event)

    # ------------------------------------------------------------------------------------- part spotting

    def _speak(self, text: str, out: list[ReplyEvent]) -> None:
        """While a catalog model shows, a part the speech names lights up as it is said, tag or no tag (small
        models rarely write <part> tags). The last, possibly unfinished word is held until the next text."""
        spot = self.validator.spot_pattern()
        if spot is None:
            self._spot_flush(out)
            self._said_text(text, out)
            return
        self._spot_buf += text
        buffer = self._spot_buf
        cut = next((i + 1 for i in range(len(buffer) - 1, -1, -1) if not buffer[i].isalnum()), 0)
        # Speech ending in the first words of a multi-word part ("the split ") waits for the next word too.
        words = list(_WORD.finditer(buffer[:cut]))
        for k in (3, 2, 1):
            if len(words) >= k and spoken_term(buffer[words[-k].start():cut]) in spot[2]:
                cut = words[-k].start()
                break
        self._spot_buf = buffer[cut:]
        self._spot_scan(buffer[:cut], out)

    def _spot_flush(self, out: list[ReplyEvent]) -> None:
        buffer, self._spot_buf = self._spot_buf, ""
        self._spot_scan(buffer, out)

    def _spot_scan(self, text: str, out: list[ReplyEvent]) -> None:
        spot = self.validator.spot_pattern()
        if not text or spot is None or self.validator.model is None:
            self._said_text(text, out)
            return
        pattern, terms, _prefixes = spot
        seen = self._spotted.setdefault(self.validator.model[0], set())
        start = 0
        for match in pattern.finditer(text):
            name = terms.get(spoken_term(match.group(1)))
            if name is None or name in seen:
                continue
            directive = self.validator.spot(name)
            if directive is None:
                continue
            seen.add(name)
            self._said_text(text[start:match.start()], out)
            out.append(DirectiveAt(self._said, directive))
            start = match.start()
        self._said_text(text[start:], out)

    def _said_text(self, text: str, out: list[ReplyEvent]) -> None:
        if text:
            out.append(SpeechText(text))
            self._said += len(text)

    def _speech(self, text: str, out: list[ReplyEvent]) -> None:
        if self._line_words is not None:
            self._line_held += text
            if not self._line_held.strip():
                return                    # only whitespace so far: keep deciding
            text, self._line_held = self._line_held, ""
            self._flush_line(out, final=False, after=text)
        if self._label is None:
            self._emit(text, out)
            return
        self._held.append(text)
        held = "".join(self._held)
        if len(held.strip()) >= LABEL_HOLD_CHARS or re.search(r"[.!?]", held):
            self._settle(out)

    def _flush_line(self, out: list[ReplyEvent], *, final: bool, after: str = "") -> None:
        """Small models sometimes write a line *instead of* the words ("take the <w>outside first</w>. Then"), which
        would leave a hole in the speech. A line written mid-sentence and followed by punctuation (or the end of the
        reply) is spoken in its place; a line between sentences, as the prompts teach, never is."""
        words, self._line_words = self._line_words, None
        if words is None:
            return
        following = after.lstrip()
        if (final and not following) or (following and following[0] in ".,;:!?)"):
            spoken = ("" if not self._tail or self._tail.isspace() else " ") + words
            self._shift += len(spoken)
            self.spoken_labels += 1
            self._emit(spoken, out)

    def _settle(self, out: list[ReplyEvent]) -> None:
        """Decide whether the held tag's name was spoken; flush the held speech."""
        label, held = self._label, "".join(self._held)
        self._label, self._held = None, []
        if label is None:
            return
        after = held.lstrip()
        word = _FIRST_WORD.match(after)
        verb = re.search(r"([A-Za-z]+)\W*$", self._recent)
        label_words = {w.lower() for w in _WORDS.findall(label) if len(w) >= 3}
        unnamed = (verb is not None and verb.group(1).lower() in _ACTIONS and word is not None
                   and word.group()[0].isupper()          # a new phrase; "Click <tag/>the X" names it in its words
                   and not label_words & {w.lower() for w in _WORDS.findall(after)[:3]})
        if (not after or after[0] in ".,;:!?)" or (word is not None and word.group().lower() in _CONNECTORS)
                or unnamed):
            spoken = ("" if not self._tail or self._tail.isspace() else " ") + label
            if unnamed:
                spoken += "." + ("" if held[0].isspace() else " ")      # "Click Close. Right above it."
            elif after and not held[0].isspace() and after[0] not in ".,;:!?)":
                spoken += " "
            self._shift += len(spoken)
            self.spoken_labels += 1
            self._emit(spoken, out)
        if held:
            self._emit(held, out)

    def _emit(self, text: str, out: list[ReplyEvent]) -> None:
        if self._squeeze:
            if not self._tail or self._tail.isspace():
                kept = text.lstrip()
                self._shift -= len(text) - len(kept)          # later directives move left with the text
                text = kept
                if not text:
                    return                                    # still only whitespace: keep squeezing
            self._squeeze = False
        self._speak(text, out)
        self._tail = text[-1]
        self._recent = (self._recent + text)[-48:]
