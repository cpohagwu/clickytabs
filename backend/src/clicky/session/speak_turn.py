"""Scripted turns: turn.start{mode: speak, lines} -> the TTS chain says each line -> turn.done.

The extension's page tour writes its own sentences, so it needs only a voice: each line becomes one
speech.segment / speech.audio* / speech.segment.end (seq = the line's index), exactly like a sentence of a voice
turn, and the extension times its own pointers to that audio. There is no brain and nothing is recorded in the
conversation. Without any voice the turn ends with reason "error" (detail `tts_unavailable`) after the Speaker's
error event, and the extension plays the tour silently.
"""

from __future__ import annotations

import asyncio

from clicky.capabilities.kinds import Capability
from clicky.capabilities.registry import Capabilities
from clicky.protocol.events import AssistantTextDelta, TurnStart, TurnState
from clicky.session.turn import TurnContext
from clicky.session.voice_turn import Speaker


async def run_speak_turn(event: TurnStart, ctx: TurnContext, capabilities: Capabilities) -> None:
    """Never raises (except CancelledError)."""
    lines = event.lines or []           # never filtered: segment seq must stay the line's index
    if not any(line.strip() for line in lines):
        ctx.fail("bad_request", "a speak turn needs non-empty `lines`")
        return
    loop = asyncio.get_running_loop()
    started = loop.time()
    spoke = False

    def first_audio() -> None:
        nonlocal spoke
        spoke = True
        ctx.metrics["first_audio_ms"] = round((loop.time() - started) * 1000, 1)
        ctx.emit(TurnState(turn_id=ctx.turn_id, state="speaking"))

    ctx.emit(TurnState(turn_id=ctx.turn_id, state="thinking"))
    voice = Speaker(ctx, capabilities.get(Capability.TTS), first_audio)
    try:
        for index, line in enumerate(lines):
            ctx.emit(AssistantTextDelta(turn_id=ctx.turn_id, delta=line if index == 0 else f" {line}"))
            voice.say(line)
        await voice.close()
    except asyncio.CancelledError:
        await voice.cancel()
        raise
    ctx.metrics["total_ms"] = round((loop.time() - started) * 1000, 1)
    if not spoke:
        ctx.finish("error", detail="tts_unavailable")
        return
    ctx.finish("end")
