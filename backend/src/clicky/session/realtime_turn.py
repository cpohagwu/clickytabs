"""A voice turn through a speech-to-speech engine: one model hears the question and speaks the answer.

    turn.start (voice_engine "realtime") -> open the engine's session: the realtime prompt, the tools, the recent
    conversation as text -> the page as a message (and the screenshot, where the engine takes images)
    audio.chunk (PCM16, 24 kHz) -> streamed into the engine while the user speaks (it prefills as it hears)
    audio.end -> commit, then the reply: one streaming speech segment (speech.segment streaming, speech.audio,
    speech.text words as they come, speech.segment.end); tool calls become directives, checked by the same validator
    as written tags, and go out as visual.directive (the extension times them to the audio)
    after the reply -> what the user said (the engine's transcript, or a transcription of the turn's audio) and the
    spoken answer join the conversation like a pipeline turn

When no engine is usable, or the session can't be opened, the turn falls back to the pipeline (STT -> brain -> TTS)
with the recorded audio, so a realtime turn always gets an answer.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from collections.abc import Callable
from functools import cache
from importlib import resources
from typing import Any

from clicky.brain.context import PAGE_NOTE, brief_message, render_page_brief
from clicky.brain.directives import (
    BuildRequest,
    DirectiveValidator,
    RawBlock,
    RawLine,
    RawTag,
    TaskRequest,
)
from clicky.brain.history import Conversation, make_exchange
from clicky.capabilities.base import (
    REALTIME_INPUT_RATE,
    AudioDelta,
    RealtimeConfig,
    RealtimeEngine,
    RealtimeSession,
    TextDelta,
    ToolCall,
)
from clicky.capabilities.fallback import describe_error
from clicky.capabilities.kinds import Capability
from clicky.capabilities.registry import Capabilities
from clicky.protocol.events import (
    AssistantTextDelta,
    Directive,
    SpeechAudio,
    SpeechSegment,
    SpeechSegmentEnd,
    SpeechText,
    TranscriptFinal,
    TurnStart,
    TurnState,
    VisualDirectiveEvent,
)
from clicky.protocol.page import PageContext
from clicky.session.brain_turn import BuildStarter, SceneStarter, TaskStarter
from clicky.session.turn import TurnContext
from clicky.session.voice_turn import (
    AUDIO_TIMEOUT_S,
    NO_SPEECH_MESSAGE,
    AudioItem,
    AudioTimeout,
    _next_audio,
    run_voice_turn,
)
from clicky.speech.audio import pcm_duration_ms, pcm_to_wav, resample_pcm

log = logging.getLogger(__name__)

OPEN_TIMEOUT_S = 8.0
TRANSCRIPT_TIMEOUT_S = 12.0
MIN_SPEECH_MS = 250                   # less than this after the key is released: nothing was said
HISTORY_EXCHANGES = 6

TOOLS: tuple[dict[str, Any], ...] = (
    {"type": "function", "name": "point", "description": "Point at an element of the page while you talk about it.",
     "parameters": {"type": "object", "properties": {
         "ref": {"type": "string", "description": "the element id from page_context, like e12"},
         "label": {"type": "string", "description": "a few words naming it"}}, "required": ["ref"]}},
    {"type": "function", "name": "note", "description": "Write a note: a formula, a rule or a few steps.",
     "parameters": {"type": "object", "properties": {
         "title": {"type": "string"},
         "lines": {"type": "array", "items": {"type": "string"}, "description": "up to eight short lines"}},
      "required": ["lines"]}},
    {"type": "function", "name": "show_model", "description": "Show a 3D model of a physical thing.",
     "parameters": {"type": "object", "properties": {
         "name": {"type": "string", "description": "the thing's plain name, like bicycle or human heart"}},
      "required": ["name"]}},
    {"type": "function", "name": "part", "description": "Light up and label one part of the model on screen.",
     "parameters": {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]}},
    {"type": "function", "name": "start_task",
     "description": "Only when the user asks you to do it for them: propose doing several steps on a website (they "
                    "approve it first). Never for a question like \"how do I ...\": point instead.",
     "parameters": {"type": "object", "properties": {
         "goal": {"type": "string", "description": "a precise instruction: what to do, the details, where to stop"},
         "start_url": {"type": "string", "description": "only to start somewhere other than the current page"}},
      "required": ["goal"]}},
)


@cache
def realtime_prompt() -> str:
    return resources.files("clicky.brain.prompts").joinpath("realtime.md").read_text(encoding="utf-8")


def instructions_for(conversation: Conversation) -> str:
    recent = conversation.exchanges[-HISTORY_EXCHANGES:]
    if not recent and not conversation.summary:
        return realtime_prompt()
    return f"{realtime_prompt()}\nEarlier in this conversation:\n{conversation.transcript(recent)}\n"


def pcm_of(data: bytes, mime: str) -> bytes | None:
    """24 kHz PCM16 from an audio.chunk recorded for a realtime turn (audio/pcm;rate=N), None for anything else."""
    kind, _, params = mime.partition(";")
    if kind.strip().lower() != "audio/pcm":
        return None
    rate = REALTIME_INPUT_RATE
    for param in params.split(";"):
        key, _, value = param.strip().partition("=")
        if key == "rate" and value.isdigit():
            rate = int(value)
    data = data[:len(data) // 2 * 2]
    return data if rate == REALTIME_INPUT_RATE else resample_pcm(data, rate, REALTIME_INPUT_RATE)


class _Voice:
    """The reply as one streaming speech segment; words that arrive before the first audio wait for it."""

    def __init__(self, ctx: TurnContext, on_first_audio: Callable[[], None]) -> None:
        self._ctx = ctx
        self._on_first_audio = on_first_audio
        self._rate: int | None = None
        self._index = 0
        self._bytes = 0
        self._early: list[str] = []
        self.text = ""

    def say(self, delta: str) -> None:
        self.text += delta
        self._ctx.emit(AssistantTextDelta(turn_id=self._ctx.turn_id, delta=delta))
        if self._rate is None:
            self._early.append(delta)
        else:
            self._ctx.emit(SpeechText(turn_id=self._ctx.turn_id, seq=0, delta=delta))

    def audio(self, pcm: bytes, rate: int) -> None:
        if not pcm:
            return
        if self._rate is None:
            self._rate = rate
            self._on_first_audio()
            self._ctx.emit(SpeechSegment(turn_id=self._ctx.turn_id, seq=0, text="", mime="audio/pcm",
                                         sample_rate=rate, streaming=True))
            for delta in self._early:
                self._ctx.emit(SpeechText(turn_id=self._ctx.turn_id, seq=0, delta=delta))
            self._early.clear()
        self._ctx.emit(SpeechAudio(turn_id=self._ctx.turn_id, seq=0, index=self._index,
                                   data_b64=base64.b64encode(pcm).decode("ascii")))
        self._index += 1
        self._bytes += len(pcm)

    def end(self) -> None:
        if self._rate is not None:
            self._ctx.emit(SpeechSegmentEnd(turn_id=self._ctx.turn_id, seq=0,
                                            duration_ms=pcm_duration_ms(self._bytes, self._rate)))


class ToolCalls:
    """The model's tool calls, checked like written tags; what each did goes back to the model as its result."""

    def __init__(self, page: PageContext | None, turn_id: str, emit: Callable[[Directive], None], *,
                 on_task: TaskStarter | None = None, on_build: BuildStarter | None = None) -> None:
        self._page = page
        self._send = emit
        self._on_task = on_task
        self._on_build = on_build
        self._validator = DirectiveValidator(page, None, id_prefix=turn_id)
        self.directives: list[Directive] = []

    def _problem(self) -> str:
        problems = self._validator.stats.problems
        return f"not done: {problems[-1]}" if problems else "not done"

    def _emit(self, directive: Directive) -> None:
        self.directives.append(directive)
        self._send(directive)

    def handle(self, call: ToolCall) -> str:
        try:
            args = json.loads(call.arguments or "{}")
        except json.JSONDecodeError:
            return "not done: the arguments were not valid JSON"
        if not isinstance(args, dict):
            return "not done: the arguments must be an object"
        text = {key: " ".join(str(value).split())[:300] for key, value in args.items() if not isinstance(value, list)}
        if call.name == "point":
            return self._tag(RawTag(0, "point", {"to": text.get("ref", ""), "label": text.get("label", "")[:60]}))
        if call.name == "part":
            return self._tag(RawTag(0, "part", {"name": text.get("name", "")}))
        if call.name == "show_model":
            return self._tag(RawTag(0, "show", {"model": text.get("name", "")}))
        if call.name == "note":
            result = self._tag(RawTag(0, "note", {"title": text.get("title", "")}))
            lines = args.get("lines") if isinstance(args.get("lines"), list) else []
            for line in lines[:8]:
                for directive in self._validator.line(RawLine(0, "w", {}, " ".join(str(line).split())[:300])):
                    self._emit(directive)
            return result
        if call.name == "start_task":
            attrs = {"start_url": text["start_url"]} if text.get("start_url") else {}
            request = self._validator.block(RawBlock(0, "task", attrs, text.get("goal", "")))
            if not isinstance(request, TaskRequest):
                return self._problem()
            if self._on_task is None:
                return "not done: tasks need a browser tab"
            self._on_task(request, self._page)
            return "proposed: the user is asked to approve it"
        return f"not done: there is no tool called {call.name}"

    def _tag(self, tag: RawTag) -> str:
        result = self._validator.check(tag)
        if result is None:
            return self._problem()
        if isinstance(result, BuildRequest):
            if self._on_build is not None:
                self._on_build(result, "")
            return "ok: the model is being built"
        self._emit(result)
        return "ok"


async def run_realtime_turn(event: TurnStart, ctx: TurnContext, capabilities: Capabilities,
                            inbox: asyncio.Queue[AudioItem], conversation: Conversation, *,
                            audio_timeout_s: float = AUDIO_TIMEOUT_S, on_scene: SceneStarter | None = None,
                            on_task: TaskStarter | None = None, on_build: BuildStarter | None = None) -> None:
    """Never raises (except CancelledError): a failure before the reply falls back to the pipeline, a failure during
    it becomes an `error` event plus turn.done(error)."""
    loop = asyncio.get_running_loop()
    released = loop.time()

    def since_release() -> float:
        return round((loop.time() - released) * 1000, 1)

    async def fall_back(received: list[AudioItem], why: str) -> None:
        """The pipeline answers instead, from the audio recorded so far and whatever still arrives."""
        log.info("realtime turn %s: falling back to the pipeline (%s)", ctx.turn_id, why)
        ctx.metrics["realtime_fallback"] = 1
        queue: asyncio.Queue[AudioItem] = asyncio.Queue()
        pcm = b"".join(p for item in received if item is not None and (p := pcm_of(*item)) is not None)
        if pcm:
            queue.put_nowait((pcm_to_wav(pcm, REALTIME_INPUT_RATE), "audio/wav"))
        else:
            for item in received:
                queue.put_nowait(item)
        if not (received and received[-1] is None):
            while (item := await _next_audio(inbox, audio_timeout_s)) is not None:
                piece = pcm_of(*item)
                queue.put_nowait((pcm_to_wav(piece, REALTIME_INPUT_RATE), "audio/wav") if piece else item)
        queue.put_nowait(None)
        await run_voice_turn(event, ctx, capabilities, queue, conversation, audio_timeout_s=audio_timeout_s,
                             on_scene=on_scene, on_task=on_task, on_build=on_build)

    conversation.touch()
    ctx.emit(TurnState(turn_id=ctx.turn_id, state="listening"))
    received: list[AudioItem] = []
    try:
        chain = capabilities.get(Capability.REALTIME)
        engine = next((m.provider for m in chain.candidates() if m.provider is not None), None)
    except Exception:
        engine = None
    if not isinstance(engine, RealtimeEngine):
        await fall_back(received, "no realtime engine is available")
        return
    info = engine.info()
    try:
        session: RealtimeSession = await asyncio.wait_for(
            engine.open(RealtimeConfig(instructions_for(conversation), TOOLS)), OPEN_TIMEOUT_S)
    except Exception as exc:
        await fall_back(received, f"{info.name} could not be opened: {describe_error(exc)}")
        return

    voice: _Voice | None = None
    tools = ToolCalls(event.page, ctx.turn_id,
                      lambda directive: ctx.emit(VisualDirectiveEvent(turn_id=ctx.turn_id, directive=directive)),
                      on_task=on_task, on_build=on_build)
    try:
        page = event.page
        if page is not None:
            image = page.screenshot.data_b64 if info.vision and page.screenshot is not None else None
            await session.add_context(f"{render_page_brief(page)}\n{PAGE_NOTE}",
                                      base64.b64decode(image) if image else None)
        heard_bytes = 0
        while (item := await _next_audio(inbox, audio_timeout_s)) is not None:
            pcm = pcm_of(*item)
            if pcm is None:                           # not recorded for a realtime turn: the pipeline takes it
                await session.aclose()
                await fall_back([*received, item], f"audio arrived as {item[1]}")
                return
            received.append(item)
            heard_bytes += len(pcm)
            await session.append_audio(pcm)
        released = loop.time()
        if pcm_duration_ms(heard_bytes, REALTIME_INPUT_RATE) < MIN_SPEECH_MS:
            ctx.fail("no_speech", NO_SPEECH_MESSAGE, retryable=True)
            return
        await session.commit()
        ctx.emit(TurnState(turn_id=ctx.turn_id, state="thinking"))

        def first_audio() -> None:
            ctx.metrics["first_audio_ms"] = since_release()
            ctx.emit(TurnState(turn_id=ctx.turn_id, state="speaking"))

        voice = _Voice(ctx, first_audio)
        async for reply in session.respond():
            if isinstance(reply, AudioDelta):
                voice.audio(reply.pcm, reply.rate)
            elif isinstance(reply, TextDelta):
                voice.say(reply.text)
            elif isinstance(reply, ToolCall):
                await session.tool_result(reply.call_id, tools.handle(reply))
        voice.end()
        ctx.metrics["total_ms"] = since_release()
        try:
            heard = await asyncio.wait_for(session.transcript(), TRANSCRIPT_TIMEOUT_S)
        except TimeoutError:
            heard = None
        if heard:
            ctx.emit(TranscriptFinal(turn_id=ctx.turn_id, text=heard))
        if voice.text.strip():
            utterance = heard or "(a spoken question)"
            exchange = make_exchange(utterance=utterance, page=page, user=brief_message(utterance, page),
                                     brief=brief_message(utterance, page), reply=voice.text, native=None,
                                     provider=info.name)
            conversation.record(exchange, None, None)
    except asyncio.CancelledError:
        await session.cancel()                        # barge-in / turn.cancel: the engine stops at once
        raise
    except AudioTimeout:
        ctx.fail("audio_timeout", "the recording stopped arriving", retryable=True)
        return
    except Exception as exc:
        log.warning("realtime turn %s failed: %s", ctx.turn_id, describe_error(exc))
        if voice is not None:
            voice.end()
        ctx.fail("provider_error", f"{info.name}: {describe_error(exc)}", retryable=True)
        return
    finally:
        await session.aclose()
    ctx.finish("end")
