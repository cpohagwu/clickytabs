"""`clicky eval realtime`: the brain eval's cases asked out loud through a realtime voice engine.

Each question is spoken by the TTS chain once, then sent as one committed clip on its captured page, with the same
prompt, tools and page rendering as a real realtime turn. Pointing is scored like the brain eval (a `point` tool call
counts as the brain's `<point>` tag); the latency is commit -> first audio, so the model also hears the whole question
after the "release" (a real turn streams it while the user talks).
"""

from __future__ import annotations

import base64
import time

from clicky.brain.context import PAGE_NOTE, render_page_brief
from clicky.brain.evaluate import Case, CaseResult, score_pointing
from clicky.capabilities.base import AudioDelta, RealtimeConfig, RealtimeEngine, TextDelta, ToolCall
from clicky.protocol.events import Directive
from clicky.protocol.page import PageContext
from clicky.session.realtime_turn import TOOLS, ToolCalls, realtime_prompt


async def run_realtime_case(engine: RealtimeEngine, case: Case, page: PageContext, pcm: bytes) -> CaseResult:
    """Ask one case: `pcm` is the spoken question as 24 kHz mono PCM16."""
    directives: list[Directive] = []
    tools = ToolCalls(page, f"eval-{case.id}", directives.append)
    spoken: list[str] = []
    problems: list[str] = []
    first_event: float | None = None
    first_audio: float | None = None
    error: str | None = None
    started = time.perf_counter()

    def elapsed() -> float:
        return round((time.perf_counter() - started) * 1000, 1)

    try:
        session = await engine.open(RealtimeConfig(realtime_prompt(), TOOLS))
        try:
            image = None
            if engine.info().vision and page.screenshot is not None:
                image = base64.b64decode(page.screenshot.data_b64)
            await session.add_context(f"{render_page_brief(page)}\n{PAGE_NOTE}", image)
            await session.append_audio(pcm)
            await session.commit()
            started = time.perf_counter()
            async for event in session.respond():
                first_event = first_event if first_event is not None else elapsed()
                if isinstance(event, AudioDelta):
                    first_audio = first_audio if first_audio is not None else elapsed()
                elif isinstance(event, TextDelta):
                    spoken.append(event.text)
                elif isinstance(event, ToolCall):
                    result = tools.handle(event)
                    if not result.startswith(("ok", "proposed")):
                        problems.append(f"{event.name}: {result}")
                    await session.tool_result(event.call_id, result)
        finally:
            await session.aclose()
    except Exception as exc:          # one failing case must not end the run
        error = str(exc) or type(exc).__name__
    text = " ".join("".join(spoken).split())
    said = any(word.lower() in text.lower() for word in case.say) if case.say else None
    return CaseResult(
        id=case.id, hit=error is None and score_pointing(case, page, directives),
        valid=error is None and not problems, said=said, spoken=text,
        directives=[d.model_dump(exclude_none=True) for d in directives], problems=problems,
        ttft_ms=first_event, first_sentence_ms=first_audio, total_ms=elapsed(),
        stop="error" if error else "done", error=error)
