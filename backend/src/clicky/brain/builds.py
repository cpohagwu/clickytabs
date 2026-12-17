"""Builds: models the catalog lacks, described by the codegen model as kit parts - data, never code.

    brain reply   <build title="Suspension bridge">a brief</build>, or <show model="..."/> naming no catalog model
    BuildManager.start()   model.building -> the extension opens an empty model frame with the title
    codegen capability     prompts/build_{full,compact}.md: one JSON object per line, nothing else
    each line              cleaned up and validated as a PartSpec (a kit shape and material; sizes, positions and
                           counts clamped) -> model.part at once, so the model assembles while the voice talks
    the end                model.done (parts, skipped lines) or model.failed (no valid part, timeout, error)

One build runs per session; a new one replaces it.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from functools import cache
from importlib import resources
from typing import Any

from pydantic import ValidationError

from clicky.brain.directives import BuildRequest
from clicky.capabilities.base import ChatMessage, ChatRequest, ModelInfo, TextPart
from clicky.capabilities.fallback import NoUsableProvider, describe_error, stream_chat
from clicky.capabilities.kinds import Capability
from clicky.capabilities.registry import Capabilities, ChainMember
from clicky.kit.catalog import MATERIALS, SHAPES
from clicky.protocol.events import Event, ModelBuilding, ModelDone, ModelFailed, ModelPart
from clicky.protocol.kit import EXTENT, MAX_PARTS, MAX_POINTS, MIN_SIZE, MIN_SPEED, PartSpec

log = logging.getLogger(__name__)

BUILD_TIMEOUT_S = 120.0
BUILD_MAX_TOKENS = {"full": 4_000, "compact": 2_000}
MAX_LINE_CHARS = 2_000
# Size values that are counts, not lengths: (shape, index) -> (lowest, highest).
_COUNTS = {("gear", 2): (6, 60), ("blades", 1): (2, 24), ("helix", 2): (0.5, 12)}
_SLUG = re.compile(r"[^a-z0-9]+")


@dataclass(frozen=True)
class BuildJob:
    model_id: str
    turn_id: str
    title: str
    brief: str
    utterance: str


# ------------------------------------------------------------------------------------------------------- prompts


@cache
def build_system(variant: str) -> str:
    return resources.files("clicky.brain.prompts").joinpath(f"build_{variant}.md").read_text(encoding="utf-8")


def _variant(info: ModelInfo | None) -> str:
    return "full" if info is not None and info.prompt == "full" else "compact"


def build_request(job: BuildJob, info: ModelInfo | None) -> ChatRequest:
    variant = _variant(info)
    lines = [f"Title: {job.title}"]
    if job.utterance:
        lines.append(f'The user said: "{" ".join(job.utterance.split())[:600]}"')
    lines += [f"Brief: {job.brief or job.title}", "", "Describe the model now: one JSON object per line."]
    return ChatRequest(system=build_system(variant), messages=(ChatMessage("user", (TextPart("\n".join(lines)),)),),
                       max_tokens=BUILD_MAX_TOKENS[variant], purpose="codegen")


# ------------------------------------------------------------------------------------------------- part cleanup


def _clamp(value: float, low: float, high: float) -> float:
    return min(max(value, low), high)


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    number = float(value)
    return number if number == number and abs(number) != float("inf") else None


def _vec3(value: Any, limit: float) -> tuple[float, float, float] | None:
    if not isinstance(value, list | tuple) or not 2 <= len(value) <= 3:
        return None
    numbers = [_number(v) for v in value]
    if any(n is None for n in numbers):
        return None
    x, y, *rest = (_clamp(n, -limit, limit) for n in numbers if n is not None)
    return (round(x, 3), round(y, 3), round(rest[0] if rest else 0.0, 3))


def slug(text: Any) -> str:
    return _SLUG.sub("-", str(text or "").lower()).strip("-")[:40].strip("-")


def clean_part(raw: Any, taken: set[str]) -> PartSpec | None:
    """A codegen line's object as a valid PartSpec, or None. Lenient about form, strict about what gets drawn:
    unknown shapes are dropped, unknown materials become steel, every number is clamped."""
    if not isinstance(raw, dict):
        return None
    shape = str(raw.get("shape") or "").strip().lower()
    if shape not in SHAPES:
        return None
    name = slug(raw.get("name")) or shape
    base, n = name, 2
    while name in taken:
        name = f"{base[:36]}-{n}"
        n += 1
    size_raw = raw.get("size", [1.0])
    size_values = [size_raw] if _number(size_raw) is not None else size_raw
    if not isinstance(size_values, list) or not size_values:
        size_values = [1.0]
    size: list[float] = []
    for index, value in enumerate(size_values[:3]):
        number = _number(value)
        if number is None:
            return None
        low, high = _COUNTS.get((shape, index), (MIN_SIZE, EXTENT))
        size.append(round(_clamp(abs(number), low, high), 3))
    points = None
    if isinstance(raw.get("points"), list):
        cleaned = [_vec3(point, EXTENT) for point in raw["points"][:MAX_POINTS]]
        points = [p for p in cleaned if p is not None] or None
    if shape in ("tube", "lathe") and (points is None or len(points) < 2):
        return None
    if points is not None and len(points) < 2:
        points = None
    motion = raw.get("motion")
    if isinstance(motion, str):
        motion = {"type": motion}
    if isinstance(motion, dict):
        motion = {key: motion[key] for key in ("type", "axis", "speed", "amount", "phase") if key in motion}
        for key, (low, high, fallback) in {"speed": (-5.0, 5.0, 1.0), "amount": (0.0, 3.0, 1.0),
                                           "phase": (0.0, 1.0, 0.0)}.items():
            if key in motion:
                number = _number(motion[key])
                motion[key] = fallback if number is None else _clamp(number, low, high)
        if abs(motion.get("speed", 1.0)) < MIN_SPEED:               # a stopped motion: the slowest, same way
            motion["speed"] = MIN_SPEED if motion["speed"] >= 0 else -MIN_SPEED
    else:
        motion = None
    material = str(raw.get("material") or "steel").strip().lower()
    parent = slug(raw.get("parent"))
    label = " ".join(str(raw.get("label") or "").split())[:40] or None
    candidate = {
        "name": name, "shape": shape, "size": size, "points": points,
        "at": _vec3(raw.get("at", raw.get("position")), EXTENT) or (0.0, 0.0, 0.0),
        "rotate": _vec3(raw.get("rotate", raw.get("rotation")), 360.0) or (0.0, 0.0, 0.0),
        "material": material if material in MATERIALS else "steel",
        "label": label, "parent": parent if parent in taken else None,
    }
    try:
        part = PartSpec.model_validate({**candidate, "motion": motion})
    except ValidationError:
        try:
            part = PartSpec.model_validate({**candidate, "motion": None})    # a bad motion costs only the motion
        except ValidationError:
            return None
    taken.add(part.name)
    return part


def parse_line(line: str) -> Any:
    """One line of the codegen answer as a JSON value, tolerating fences, list bullets and a trailing comma."""
    text = line.strip().lstrip("-*•").strip().rstrip(",")
    if not text.startswith("{"):
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


class _Lines:
    """Complete lines out of streamed text."""

    def __init__(self) -> None:
        self._buffer = ""

    def feed(self, text: str) -> list[str]:
        self._buffer += text
        *lines, self._buffer = self._buffer.split("\n")
        if len(self._buffer) > MAX_LINE_CHARS:            # a line that never ends is not a part
            self._buffer = ""
        return lines

    def close(self) -> list[str]:
        rest, self._buffer = self._buffer, ""
        return [rest] if rest.strip() else []


# ------------------------------------------------------------------------------------------------------- manager


def _member_info(member: ChainMember) -> ModelInfo | None:
    info = getattr(member.provider, "info", None)
    return info() if callable(info) else None


class BuildManager:
    """One per session: runs at most one build, streaming each valid part to the extension as it is written."""

    def __init__(self, capabilities: Capabilities, emit: Callable[[Event], None], *,
                 timeout_s: float = BUILD_TIMEOUT_S) -> None:
        self._capabilities = capabilities
        self._emit = emit
        self._timeout_s = timeout_s
        self._task: asyncio.Task[None] | None = None
        self._job: BuildJob | None = None
        self.finished: list[tuple[str, str, int]] = []      # (model_id, "done" | "failed", parts): tests, logs

    @property
    def busy(self) -> bool:
        return self._task is not None and not self._task.done()

    def start(self, turn_id: str, request: BuildRequest, utterance: str) -> str:
        self._stop_task()
        job = BuildJob(model_id=request.model_id, turn_id=turn_id, title=request.title, brief=request.brief,
                       utterance=utterance)
        self._emit(ModelBuilding(turn_id=turn_id, model_id=job.model_id, title=job.title))
        self._job = job
        self._task = asyncio.create_task(self._run(job), name=f"build-{job.model_id}")
        return job.model_id

    def _stop_task(self) -> None:
        if self._task is not None and not self._task.done():
            self._task.cancel()
        self._task = None

    async def cancel(self, reason: str | None = None) -> None:
        task, job = self._task, self._job
        self._stop_task()
        if task is not None:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
            if reason is not None and job is not None and not any(job.model_id == done[0] for done in self.finished):
                self._fail(job, reason, 0)

    async def _run(self, job: BuildJob) -> None:
        started = time.perf_counter()
        lines = _Lines()
        taken: set[str] = set()
        counts = {"parts": 0, "skipped": 0}

        def handle(line: str) -> None:
            if not line.strip() or line.strip().startswith("```"):
                return
            if counts["parts"] >= MAX_PARTS:
                return
            part = clean_part(parse_line(line), taken)
            if part is None:
                counts["skipped"] += 1
                log.debug("build %s: skipped line %r", job.model_id, line[:200])
                return
            counts["parts"] += 1
            self._emit(ModelPart(turn_id=job.turn_id, model_id=job.model_id, part=part))

        def on_delta(delta: str) -> None:
            for line in lines.feed(delta):
                handle(line)

        try:
            outcome = await asyncio.wait_for(
                stream_chat(self._capabilities.get(Capability.CODEGEN),
                            lambda member: build_request(job, _member_info(member)), on_delta),
                self._timeout_s)
            for line in lines.close():
                handle(line)
            finish = outcome.finish
            if finish.stop_reason in ("refusal", "error") and counts["parts"] == 0:
                self._fail(job, finish.error or "the model description failed", 0)
                return
        except asyncio.CancelledError:
            raise
        except TimeoutError:
            if counts["parts"] == 0:
                self._fail(job, "describing the model took too long", 0)
                return
        except NoUsableProvider as exc:
            self._fail(job, f"no model is available to describe it: {exc}", 0)
            return
        except Exception as exc:
            log.warning("build %s failed: %s", job.model_id, describe_error(exc))
            if counts["parts"] == 0:
                self._fail(job, describe_error(exc), 0)
                return
        if counts["parts"] == 0:
            self._fail(job, "the description had no usable parts", 0)
            return
        took = round((time.perf_counter() - started) * 1000, 1)
        self.finished.append((job.model_id, "done", counts["parts"]))
        log.info("build %s: %d parts (%d lines skipped) in %.1f s", job.model_id, counts["parts"], counts["skipped"],
                 took / 1000)
        self._emit(ModelDone(turn_id=job.turn_id, model_id=job.model_id, parts=counts["parts"],
                             skipped=counts["skipped"], ms=took))

    def _fail(self, job: BuildJob, error: str, parts: int) -> None:
        self.finished.append((job.model_id, "failed", parts))
        log.info("build %s failed: %s", job.model_id, error[:300])
        self._emit(ModelFailed(turn_id=job.turn_id, model_id=job.model_id, error=error[:500]))
