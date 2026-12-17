"""OpenAI's Realtime API as a speech-to-speech engine (paid; OPENAI_API_KEY).

Manual push-to-talk turns: server VAD off (`turn_detection: null`), PCM16 mono at 24 kHz both ways, the screenshot as an
input_image, and OpenAI's own transcription of the user's audio for the history and captions. The key travels only in
the Authorization header and is never logged.
"""

from __future__ import annotations

import logging

from clicky.capabilities.base import (
    REALTIME_INPUT_RATE,
    Health,
    ProviderSpec,
    RealtimeConfig,
    RealtimeInfo,
    RealtimeSession,
)
from clicky.capabilities.context import ProviderContext
from clicky.capabilities.options import OpenAIRealtimeOptions
from clicky.capabilities.realtime.ws import WsRealtimeSession

log = logging.getLogger(__name__)

OPEN_TIMEOUT_S = 10.0
TRANSCRIPT_WAIT_S = 5.0


class _OpenAISession(WsRealtimeSession):
    async def transcript(self) -> str | None:
        return await self.wait_transcript(TRANSCRIPT_WAIT_S)


class OpenAIRealtime:
    def __init__(self, spec: ProviderSpec, *, model: str, options: OpenAIRealtimeOptions,
                 context: ProviderContext) -> None:
        self.spec = spec
        self.model = model
        self.options = options
        self._ctx = context

    def info(self) -> RealtimeInfo:
        return RealtimeInfo(name=f"openai_realtime:{self.model}", vision=self.options.vision, transcribes=True)

    async def health(self) -> Health:
        return Health(True)              # the registry has checked the key; there is nothing to load

    async def open(self, config: RealtimeConfig) -> RealtimeSession:
        from websockets.asyncio.client import connect

        key = self._ctx.settings.secret_value(self.spec.secret)
        ws = await connect(f"{self.options.url}?model={self.model}",
                           additional_headers={"Authorization": f"Bearer {key}"}, max_size=None,
                           open_timeout=OPEN_TIMEOUT_S)
        session = _OpenAISession(ws, output_rate=REALTIME_INPUT_RATE, vision=self.options.vision)
        try:
            await session.expect("session.created")
            audio_format = {"type": "audio/pcm", "rate": REALTIME_INPUT_RATE}
            await session.send({"type": "session.update", "session": {
                "type": "realtime", "instructions": config.instructions, "output_modalities": ["audio"],
                "audio": {
                    "input": {"format": audio_format, "turn_detection": None,
                              "transcription": {"model": self.options.transcription_model}},
                    "output": {"format": audio_format, "voice": self.options.voice},
                },
                "tools": list(config.tools), "tool_choice": "auto" if config.tools else "none",
            }})
            await session.expect("session.updated")
        except BaseException:
            await session.aclose()
            raise
        return session

    async def aclose(self) -> None:
        return None
