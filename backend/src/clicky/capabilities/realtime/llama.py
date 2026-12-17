"""A llama.cpp server running LFM3-Omni as the speech-to-speech engine (open; runs locally).

Start it once, outside ClickyTabs:

    llama serve -hf LiquidAI/LFM3-Omni-2B-GGUF:Q4_K_M --reasoning off --port 8080

Measured on a 4 GB GPU (RTX 3050 Ti, b13171): first audio about 0.5 s after the key is released, because the audio is
prefilled while the user speaks; 10 of 10 tool calls valid with two-pass replies (see options.LlamaRealtimeOptions).
The server takes text context but no images, and does not transcribe the user's audio in a conversation, so the turn's
audio goes to its /v1/audio/transcriptions after the reply, for the history.
"""

from __future__ import annotations

import logging
from urllib.parse import urlsplit, urlunsplit

import httpx

from clicky.capabilities.base import (
    REALTIME_INPUT_RATE,
    Health,
    ProviderSpec,
    RealtimeConfig,
    RealtimeInfo,
    RealtimeSession,
)
from clicky.capabilities.context import ProviderContext
from clicky.capabilities.options import LlamaRealtimeOptions
from clicky.capabilities.realtime.ws import WsRealtimeSession
from clicky.speech.audio import pcm_to_wav

log = logging.getLogger(__name__)

OPEN_TIMEOUT_S = 5.0
HEALTH_TIMEOUT_S = 3.0
TRANSCRIBE_TIMEOUT_S = 20.0
START_HINT = "start it: llama serve -hf LiquidAI/LFM3-Omni-2B-GGUF:Q4_K_M --reasoning off --temp 0 --port 8080"


def http_base(url: str) -> str:
    parts = urlsplit(url)
    return urlunsplit(("https" if parts.scheme == "wss" else "http", parts.netloc, "", "", ""))


class _LlamaSession(WsRealtimeSession):
    def __init__(self, *args: object, http: httpx.AsyncClient, base: str, model: str, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self._http = http
        self._base = base
        self.model = model

    async def transcript(self) -> str | None:
        if not self.audio:
            return None
        try:
            reply = await self._http.post(
                f"{self._base}/v1/audio/transcriptions", timeout=TRANSCRIBE_TIMEOUT_S,
                files={"file": ("turn.wav", pcm_to_wav(bytes(self.audio), REALTIME_INPUT_RATE), "audio/wav")},
                data={"model": self.model})
            reply.raise_for_status()
            return (reply.json().get("text") or "").strip() or None
        except (httpx.HTTPError, ValueError) as exc:
            log.info("llama realtime: no transcript of the turn (%s)", exc)
            return None


class LlamaRealtime:
    def __init__(self, spec: ProviderSpec, *, model: str, options: LlamaRealtimeOptions,
                 context: ProviderContext) -> None:
        self.spec = spec
        self.model = model
        self.options = options
        self._ctx = context
        self._base = http_base(options.url)

    def info(self) -> RealtimeInfo:
        return RealtimeInfo(name=f"llama_realtime:{self.model}", vision=False, transcribes=False)

    async def health(self) -> Health:
        try:
            reply = await self._ctx.http.get(f"{self._base}/health", timeout=HEALTH_TIMEOUT_S)
            if reply.is_success:
                return Health(True)
            return Health(False, f"llama.cpp server at {self._base} answered {reply.status_code}", START_HINT)
        except httpx.HTTPError:
            return Health(False, f"no llama.cpp server at {self._base}", START_HINT)

    async def open(self, config: RealtimeConfig) -> RealtimeSession:
        from websockets.asyncio.client import connect

        ws = await connect(self.options.url, max_size=None, open_timeout=OPEN_TIMEOUT_S)
        session = _LlamaSession(ws, output_rate=REALTIME_INPUT_RATE, two_pass=self.options.two_pass,
                                final_modalities=("text", "audio"), timeout_s=self.options.request_timeout_s,
                                http=self._ctx.http, base=self._base, model=self.model,
                                instructions=config.instructions,
                                max_output_tokens=self.options.max_output_tokens)
        try:
            created = await session.expect("session.created")
            output = ((created.get("session") or {}).get("audio") or {}).get("output") or {}
            session.output_rate = int((output.get("format") or {}).get("rate") or REALTIME_INPUT_RATE)
            # Instructions and tools must be set before the first audio or message (llama.cpp README).
            await session.send({"type": "session.update", "session": {
                "type": "realtime", "instructions": config.instructions, "output_modalities": ["text", "audio"],
                "tools": list(config.tools), "tool_choice": "auto" if config.tools else "none",
                "audio": {"input": {"format": {"type": "audio/pcm", "rate": REALTIME_INPUT_RATE}}},
            }})
            await session.expect("session.updated")
        except BaseException:
            await session.aclose()
            raise
        return session

    async def aclose(self) -> None:
        return None
