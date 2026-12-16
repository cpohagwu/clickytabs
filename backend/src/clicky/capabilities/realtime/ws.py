"""A realtime session over the WebSocket protocol OpenAI's Realtime API defined and llama.cpp's /v1/realtime follows.

    open      session.update (instructions, tools, audio formats, no server VAD: turns are push-to-talk)
    context   conversation.item.create (a user message: input_text, and input_image where the engine takes images)
    audio     input_audio_buffer.append (base64 PCM16) while the user speaks, then input_audio_buffer.commit
    reply     response.create -> response.output_audio.delta / output_text.delta / output_audio_transcript.delta /
              response.function_call_arguments.done ... response.done; tool results go back as function_call_output
              items, and a reply that called tools continues with one more response (tool_choice none)

Two-pass replies (llama.cpp with LFM3-Omni): the first response is text only, because the model calls tools reliably
only there; the second, after the tool results, is the spoken answer.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from collections.abc import AsyncIterator
from typing import Any

from clicky.capabilities.base import AudioDelta, RealtimeEvent, TextDelta, ToolCall

log = logging.getLogger(__name__)

MAX_KEPT_AUDIO = 24_000 * 2 * 120         # the turn's audio kept for a transcript after the reply: 2 minutes
SPEAK_CUE = "(Now say your answer out loud, briefly.)"


class RealtimeError(RuntimeError):
    """The engine reported an error (an `error` event or a failed response)."""


class WsRealtimeSession:
    def __init__(self, ws: Any, *, output_rate: int = 24_000, two_pass: bool = False, vision: bool = False,
                 final_modalities: tuple[str, ...] = ("audio",), timeout_s: float = 60.0,
                 instructions: str | None = None, max_output_tokens: int | None = None) -> None:
        self._ws = ws
        self.output_rate = output_rate
        self._two_pass = two_pass
        self._vision = vision
        self._final = list(final_modalities)
        self._timeout = timeout_s
        # Engines that follow context in the system prompt best (LFM3-Omni calls tools from there) get the page in
        # their instructions, set again before the first audio; the others get it as a message.
        self._instructions = instructions
        self._max_tokens = max_output_tokens
        self._pending: list[str] = []              # tool calls of the current reply not answered yet
        self._called = False
        self._transcript: str | None = None
        self.audio = bytearray()                   # what the user said, for engines that don't transcribe

    async def send(self, event: dict[str, Any]) -> None:
        await self._ws.send(json.dumps(event))

    async def receive(self) -> dict[str, Any]:
        event = json.loads(await asyncio.wait_for(self._ws.recv(), self._timeout))
        if event.get("type") == "conversation.item.input_audio_transcription.completed":
            self._transcript = (event.get("transcript") or "").strip() or None
        elif event.get("type") == "error":
            raise RealtimeError(str((event.get("error") or {}).get("message") or event)[:300])
        return event

    async def expect(self, *kinds: str) -> dict[str, Any]:
        while True:
            event = await self.receive()
            if event.get("type") in kinds:
                return event

    # ------------------------------------------------------------------------------------------- the turn

    async def add_context(self, text: str, image: bytes | None = None) -> None:
        if self._instructions is not None:
            await self.send({"type": "session.update",
                             "session": {"instructions": f"{self._instructions}\n\n{text}"}})
            await self.expect("session.updated")
            return
        content: list[dict[str, Any]] = [{"type": "input_text", "text": text}]
        if image is not None and self._vision:
            data = base64.b64encode(image).decode("ascii")
            content.append({"type": "input_image", "image_url": f"data:image/jpeg;base64,{data}"})
        await self.send({"type": "conversation.item.create",
                         "item": {"type": "message", "role": "user", "content": content}})

    async def append_audio(self, pcm: bytes) -> None:
        if len(self.audio) < MAX_KEPT_AUDIO:
            self.audio += pcm
        await self.send({"type": "input_audio_buffer.append", "audio": base64.b64encode(pcm).decode("ascii")})

    async def commit(self) -> None:
        await self.send({"type": "input_audio_buffer.commit"})

    async def respond(self) -> AsyncIterator[RealtimeEvent]:
        self._called = False
        if self._two_pass:
            async for event in self._response({"output_modalities": ["text"]}, speak_text=False):
                yield event
            if not self._called:
                # A server only starts another response after a new item: with no tool results to send, a short
                # cue asks for the answer again, this time spoken.
                await self.send({"type": "conversation.item.create", "item": {
                    "type": "message", "role": "user", "content": [{"type": "input_text", "text": SPEAK_CUE}]}})
            async for event in self._response({"output_modalities": ["text", "audio"], "tool_choice": "none"}):
                yield event
            return
        async for event in self._response({"output_modalities": self._final}):
            yield event
        if self._called:                           # the model called tools: what it says after their results
            async for event in self._response({"output_modalities": self._final, "tool_choice": "none"}):
                yield event

    async def _response(self, response: dict[str, Any], *, speak_text: bool = True) -> AsyncIterator[RealtimeEvent]:
        if self._max_tokens is not None:              # a voice reply that runs on would talk for minutes
            response = {**response, "max_output_tokens": self._max_tokens}
        await self.send({"type": "response.create", "response": response})
        while True:
            event = await self.receive()
            kind = event.get("type")
            if kind == "response.output_audio.delta":
                yield AudioDelta(base64.b64decode(event.get("delta") or ""), self.output_rate)
            elif kind in ("response.output_audio_transcript.delta", "response.output_text.delta"):
                # The words of the reply: the transcript of the audio (OpenAI), or the text the speech is made
                # from (llama.cpp, interleaved). A text-only first pass writes nothing worth showing.
                if speak_text and event.get("delta"):
                    yield TextDelta(event["delta"])
            elif kind == "response.function_call_arguments.done":
                self._called = True
                call = ToolCall(str(event.get("call_id") or ""), str(event.get("name") or ""),
                                str(event.get("arguments") or "{}"))
                self._pending.append(call.call_id)
                yield call
            elif kind == "response.done":
                status = (event.get("response") or {}).get("status")
                if status == "failed":
                    detail = (event.get("response") or {}).get("status_details") or {}
                    raise RealtimeError(f"the response failed: {json.dumps(detail)[:200]}")
                return

    async def tool_result(self, call_id: str, output: str) -> None:
        if call_id in self._pending:
            self._pending.remove(call_id)
        await self.send({"type": "conversation.item.create",
                         "item": {"type": "function_call_output", "call_id": call_id, "output": output[:4000]}})

    async def transcript(self) -> str | None:
        return self._transcript

    async def wait_transcript(self, timeout_s: float) -> str | None:
        """For engines that transcribe by themselves: the transcription event may follow the reply."""
        if self._transcript is not None:
            return self._transcript
        try:
            async with asyncio.timeout(timeout_s):
                while self._transcript is None:
                    await self.receive()
        except (TimeoutError, RealtimeError):
            pass
        return self._transcript

    async def cancel(self) -> None:
        try:
            await self.send({"type": "response.cancel"})
        except Exception:
            pass

    async def aclose(self) -> None:
        try:
            await self._ws.close()
        except Exception:
            pass
