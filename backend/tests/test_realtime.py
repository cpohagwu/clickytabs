"""Speech-to-speech voice turns: the PCM the extension records, the WebSocket session both engines speak (single and
two-pass replies, tool calls, errors), a whole realtime turn over the wire on the fake profile (streaming speech,
pointing from a tool call, the transcript and the history), the fallback to the pipeline, and the llama health check."""

from __future__ import annotations

import asyncio
import base64
import json
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from clicky.capabilities.base import AudioDelta, TextDelta, ToolCall
from clicky.capabilities.fake import FAKE_REALTIME_REPLY, FAKE_REALTIME_TRANSCRIPT, tone_pcm
from clicky.capabilities.realtime.llama import http_base
from clicky.capabilities.realtime.ws import RealtimeError, WsRealtimeSession
from clicky.session.realtime_turn import TOOLS, pcm_of
from tests.conftest import ORIGIN, hello

PAGE = {"url": "https://shop.example/", "title": "Mug shop", "viewport": {"width": 1280, "height": 800},
        "elements": [{"id": "e1", "role": "button", "name": "Add to cart", "bbox": [100, 100, 120, 40]}]}


def test_realtime_audio_is_pcm16_at_24k_and_other_rates_are_resampled() -> None:
    pcm = tone_pcm(100, 24_000)
    assert pcm_of(pcm, "audio/pcm;rate=24000") == pcm
    assert pcm_of(pcm + b"\x01", "audio/pcm; rate=24000") == pcm             # an odd byte is dropped
    half = pcm_of(tone_pcm(100, 48_000), "audio/pcm;rate=48000")
    assert half is not None and abs(len(half) - len(pcm)) <= 4
    assert pcm_of(b"webm", "audio/webm;codecs=opus") is None


class Server:
    """A scripted realtime server: answers each response.create with the next list of events."""

    def __init__(self, replies: list[list[dict[str, Any]]]) -> None:
        self.sent: list[dict[str, Any]] = []
        self.inbox: asyncio.Queue[str] = asyncio.Queue()
        self.replies = list(replies)
        self.closed = False

    async def send(self, text: str) -> None:
        event = json.loads(text)
        self.sent.append(event)
        if event["type"] == "response.create":
            for reply in self.replies.pop(0):
                self.inbox.put_nowait(json.dumps(reply))

    async def recv(self) -> str:
        return await self.inbox.get()

    async def close(self) -> None:
        self.closed = True


def audio(pcm: bytes) -> dict[str, Any]:
    return {"type": "response.output_audio.delta", "delta": base64.b64encode(pcm).decode()}


async def collect(session: WsRealtimeSession, answer: str = "ok") -> list[Any]:
    out = []
    async for event in session.respond():
        out.append(event)
        if isinstance(event, ToolCall):
            await session.tool_result(event.call_id, answer)
    return out


async def test_a_reply_that_calls_a_tool_continues_after_its_result() -> None:
    server = Server([
        [{"type": "response.output_audio_transcript.delta", "delta": "There "}, audio(b"\x01\x00" * 10),
         {"type": "response.function_call_arguments.done", "call_id": "c1", "name": "point",
          "arguments": '{"ref": "e1"}'}, {"type": "response.done", "response": {"status": "completed"}}],
        [{"type": "response.output_audio_transcript.delta", "delta": "it is."}, audio(b"\x02\x00" * 10),
         {"type": "response.done", "response": {"status": "completed"}}],
    ])
    session = WsRealtimeSession(server, output_rate=24_000)
    events = await collect(session)
    assert [type(e).__name__ for e in events] == ["TextDelta", "AudioDelta", "ToolCall", "TextDelta", "AudioDelta"]
    assert events[2] == ToolCall("c1", "point", '{"ref": "e1"}')
    creates = [e for e in server.sent if e["type"] == "response.create"]
    assert creates == [{"type": "response.create", "response": {"output_modalities": ["audio"]}},
                       {"type": "response.create", "response": {"output_modalities": ["audio"], "tool_choice": "none"}}]
    result = next(e for e in server.sent if e["type"] == "conversation.item.create")
    assert result["item"] == {"type": "function_call_output", "call_id": "c1", "output": "ok"}


async def test_two_pass_replies_get_tool_calls_in_text_then_speak() -> None:
    server = Server([
        [{"type": "response.output_text.delta", "delta": "point(ref=e1)"},
         {"type": "response.function_call_arguments.done", "call_id": "c1", "name": "point",
          "arguments": '{"ref": "e1"}'}, {"type": "response.done", "response": {"status": "completed"}}],
        [{"type": "response.output_text.delta", "delta": "Here."}, audio(b"\x03\x00" * 8),
         {"type": "response.done", "response": {"status": "completed"}}],
    ])
    session = WsRealtimeSession(server, two_pass=True, final_modalities=("text", "audio"))
    events = await collect(session)
    assert events == [ToolCall("c1", "point", '{"ref": "e1"}'), TextDelta("Here."), AudioDelta(b"\x03\x00" * 8, 24_000)]
    creates = [e["response"] for e in server.sent if e["type"] == "response.create"]
    assert creates == [{"output_modalities": ["text"]}, {"output_modalities": ["text", "audio"], "tool_choice": "none"}]


async def test_an_engine_error_or_a_failed_response_raises() -> None:
    server = Server([[{"type": "error", "error": {"message": "bad audio"}}]])
    with pytest.raises(RealtimeError, match="bad audio"):
        await collect(WsRealtimeSession(server))
    server = Server([[{"type": "response.done", "response": {"status": "failed", "status_details": {"x": 1}}}]])
    with pytest.raises(RealtimeError, match="failed"):
        await collect(WsRealtimeSession(server))


async def test_context_with_an_image_only_where_the_engine_takes_images() -> None:
    server = Server([])
    await WsRealtimeSession(server, vision=False).add_context("page", b"jpeg")
    await WsRealtimeSession(server, vision=True).add_context("page", b"jpeg")
    plain, seen = (e["item"]["content"] for e in server.sent)
    assert [c["type"] for c in plain] == ["input_text"]
    assert [c["type"] for c in seen] == ["input_text", "input_image"]
    assert seen[1]["image_url"] == "data:image/jpeg;base64," + base64.b64encode(b"jpeg").decode()


def test_the_tools_are_plain_functions_and_llama_urls_map_to_http() -> None:
    assert [t["name"] for t in TOOLS] == ["point", "note", "show_model", "part", "start_task"]
    assert all(t["type"] == "function" and t["parameters"]["type"] == "object" for t in TOOLS)
    assert http_base("ws://127.0.0.1:8080/v1/realtime") == "http://127.0.0.1:8080"
    assert http_base("wss://voice.example/v1/realtime") == "https://voice.example"


async def test_the_llama_engine_is_healthy_only_when_its_server_answers() -> None:
    from clicky.capabilities.catalog import get_spec
    from clicky.capabilities.context import ProviderContext
    from clicky.capabilities.kinds import Capability
    from clicky.capabilities.options import LlamaRealtimeOptions
    from clicky.capabilities.realtime.llama import LlamaRealtime
    from tests.conftest import make_settings

    async def up(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"status": "ok"})

    async def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    for handler, ok in ((up, True), (down, False)):
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            engine = LlamaRealtime(get_spec(Capability.REALTIME, "llama_realtime"), model="lfm",
                                   options=LlamaRealtimeOptions(),
                                   context=ProviderContext.create(make_settings(), http))
            health = await engine.health()
            assert health.ok is ok
            if not ok:
                assert "llama serve -hf LiquidAI/LFM3-Omni-2B-GGUF:Q4_K_M" in health.hint


# ----------------------------------------------------------------------------------------------- the wire


def speak_pcm(ws: Any, turn_id: str, mime: str = "audio/pcm;rate=24000") -> None:
    pcm = tone_pcm(600, 24_000)
    step = 24_000 * 2 * 40 // 1000
    for seq, start in enumerate(range(0, len(pcm), step)):
        ws.send_json({"type": "audio.chunk", "turn_id": turn_id, "seq": seq, "mime": mime,
                      "data_b64": base64.b64encode(pcm[start:start + step]).decode()})
    ws.send_json({"type": "audio.end", "turn_id": turn_id})


def until_done(ws: Any) -> list[dict[str, Any]]:
    events = []
    while True:
        event = ws.receive_json()
        events.append(event)
        if event["type"] == "turn.done":
            return events


@pytest.mark.timeout(60)
def test_a_realtime_turn_streams_speech_points_from_a_tool_call_and_joins_the_history(client: TestClient) -> None:
    with client.websocket_connect("/v1/ws", headers={"origin": ORIGIN}) as ws:
        ws.send_json(hello())
        ws.receive_json()
        ws.send_json({"type": "turn.start", "turn_id": "r1", "mode": "voice", "tab_id": 3, "page": PAGE,
                      "voice_engine": "realtime"})
        speak_pcm(ws, "r1")
        events = until_done(ws)
        kinds = [e["type"] for e in events]
        assert events[-1]["reason"] == "end" and "first_audio_ms" in events[-1]["metrics"]
        segment = next(e for e in events if e["type"] == "speech.segment")
        assert segment == {**segment, "seq": 0, "text": "", "mime": "audio/pcm", "sample_rate": 24_000,
                           "streaming": True}
        assert "".join(e["delta"] for e in events if e["type"] == "speech.text") == FAKE_REALTIME_REPLY
        assert kinds.count("speech.audio") == 3 and kinds.index("speech.segment") < kinds.index("speech.audio")
        assert kinds.index("speech.segment.end") > max(i for i, k in enumerate(kinds) if k == "speech.audio")
        point = next(e for e in events if e["type"] == "visual.directive")
        assert point["directive"]["kind"] == "point" and point["directive"]["to"] == "e1"
        assert next(e for e in events if e["type"] == "transcript.final")["text"] == FAKE_REALTIME_TRANSCRIPT
        assert "realtime_fallback" not in events[-1]["metrics"]
        # The next turn (the pipeline) sees the realtime exchange in its history.
        ws.send_json({"type": "turn.start", "turn_id": "r2", "mode": "text", "text": "[history] and now?"})
        reply = "".join(e["delta"] for e in until_done(ws) if e["type"] == "assistant.text.delta")
        assert "1 earlier turn" in reply


@pytest.mark.timeout(60)
def test_audio_not_recorded_for_realtime_falls_back_to_the_pipeline(client: TestClient) -> None:
    with client.websocket_connect("/v1/ws", headers={"origin": ORIGIN}) as ws:
        ws.send_json(hello())
        ws.receive_json()
        ws.send_json({"type": "turn.start", "turn_id": "r3", "mode": "voice", "tab_id": 3, "page": PAGE,
                      "voice_engine": "realtime"})
        speak_pcm(ws, "r3", mime="audio/webm;codecs=opus")
        events = until_done(ws)
        assert events[-1]["metrics"].get("realtime_fallback") == 1
        assert any(e["type"] == "transcript.final" for e in events)            # the pipeline's STT heard it
        assert not any(e["type"] == "speech.segment" and e.get("streaming") for e in events)


async def test_the_voice_eval_scores_a_point_tool_call_like_a_point_tag() -> None:
    from clicky.brain.evaluate import Case, Target
    from clicky.capabilities.catalog import get_spec
    from clicky.capabilities.fake import FakeRealtime
    from clicky.capabilities.kinds import Capability
    from clicky.protocol.page import PageContext
    from clicky.session.realtime_eval import run_realtime_case

    page = PageContext.model_validate(PAGE)
    engine = FakeRealtime(get_spec(Capability.REALTIME, "fake"))
    case = Case(id="cart", question="How do I add this to my cart?",
                targets=(Target(role="button", name="Add to cart"),), say=("fake",))
    result = await run_realtime_case(engine, case, page, tone_pcm(800, 24_000))
    assert result.hit and result.valid and result.said and result.error is None
    assert result.directives == [{"kind": "point", "to": "e1", "label": "here"}]
    assert result.first_sentence_ms is not None and result.spoken == FAKE_REALTIME_REPLY
    missed = await run_realtime_case(engine, Case(id="none", question="?", targets=(Target(name="Nothing"),)), page,
                                     tone_pcm(800, 24_000))
    assert not missed.hit
