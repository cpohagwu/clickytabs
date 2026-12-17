# Models and hardware

ClickyTabs is model-agnostic. It uses eight capabilities, and each one can come from a paid API or from an open
model on your own machine:

| Capability | What it does |
|---|---|
| `brain` | Reads the page (screenshot + element list), answers, and decides where to point |
| `codegen` | Writes the 3D / 2D / SVG / HTML scenes the brain asks for, and describes models the catalog lacks as kit parts |
| `agent_llm` | Decides the tab agent's next action during a browser task |
| `stt` | Speech-to-text, including endpointing (finding where you spoke) |
| `tts` | Text-to-speech |
| `summarizer` | Condenses long conversations between turns |
| `embeddings` | Reserved for an optional memory feature; nothing uses it yet |
| `realtime` | Optional, experimental: one speech-to-speech model hears the question and speaks the answer ([below](#realtime-voice-experimental)) |

A **profile** picks a provider for each one:

| Profile | What it uses | Keys needed |
|---|---|---|
| `local` (default) | Open models: Ollama first, Hugging Face runtimes as fallbacks | none |
| `cloud` | Claude (Anthropic), Deepgram, ElevenLabs, OpenAI as fallback | yes |
| `hybrid` | Claude for brain, codegen, agent and summaries; open models for speech | Anthropic |
| `fake` | Deterministic stand-ins, for tests and development | none |

The `local` profile then picks models for your **hardware tier**. This page explains how to find the right setup for
your machine, how to change any model, and what to expect.

## Quick picks

| Your machine | Start with | Notes |
|---|---|---|
| No GPU, or integrated graphics | `hybrid` or `cloud` | `local` works on the `cpu` tier, but answers take tens of seconds |
| NVIDIA, 4-6 GB VRAM | `local` (tier `gpu-4gb`) | Spoken answers start ~7 s after you let go of the key; `hybrid` is ~2-5 s |
| NVIDIA, 8-12 GB VRAM | `local` (tier `gpu-8gb`) | A 9B brain on the GPU; speech on the GPU too |
| NVIDIA, 16-24 GB+ VRAM | `local` (tier `gpu-24gb`) | A 27B brain; a 35B-A3B agent model |
| Apple Silicon | `local`, tier set by hand | 8 GB: `gpu-4gb`, 16-24 GB: `gpu-8gb`, 32 GB+: `gpu-24gb` (see [below](#apple-silicon-amd-and-other-gpus)) |
| AMD or Intel GPU | `local`, tier set by hand | Pick the tier by VRAM, if your Ollama build uses the GPU |
| A separate GPU server | `local`, Ollama on that server | Point `[ollama] host` at it ([recipe](#use-ollama-on-another-machine)) |
| vLLM, LM Studio, llama.cpp server | `openai_compat` provider | Any OpenAI-compatible endpoint ([recipe](#use-an-openai-compatible-server)) |

Whatever you choose, `uv run clicky doctor` shows what it detected and which models the profile needs, and
`uv run clicky config show` shows the provider chain each capability ended up with, and whether it is healthy.

## Hardware tiers

`hardware_tier = "auto"` (the default) reads the NVIDIA GPU's memory with `nvidia-smi`:

| Detected VRAM | Tier |
|---|---|
| none, or under 3 GB | `cpu` |
| 3-6 GB | `gpu-4gb` |
| 6-16 GB | `gpu-8gb` |
| 16 GB or more | `gpu-24gb` |

To set it yourself, put `hardware_tier = "gpu-8gb"` in `backend/clicky.toml`, or set `CLICKY_HARDWARE_TIER=gpu-8gb`
in the environment or `backend/.env`.

### What each tier runs

The first model of each chain is the one used; the others are fallbacks, used when the first is missing or failing.

| Tier | Brain, codegen, summarizer | Browser agent | Speech-to-text | Text-to-speech |
|---|---|---|---|---|
| `cpu` | `qwen3.5:4b` → `qwen3.5:2b` → `ministral-3:3b` → `qwen2.5vl:3b` | same as the brain | `lfm3-audio:2b` (CPU) → Parakeet → faster-whisper `small.en` | Kokoro → `lfm3-audio:2b` |
| `gpu-4gb` | `qwen3.5:4b` → `qwen3-vl:4b-instruct` → `ministral-3:3b` → `qwen2.5vl:3b` | same as the brain | `lfm3-audio:2b` (CPU) → Parakeet → faster-whisper `small.en` | Kokoro → `lfm3-audio:2b` (CPU) |
| `gpu-8gb` | `qwen3.5:9b` → `gemma4:12b-it-qat` → `qwen3.5:4b` → `qwen2.5vl:3b` | `qwen3.5:9b` → `ministral-3:8b` → `qwen3.5:4b` | `lfm3-audio:2b` → Parakeet → `distil-large-v3.5` | `lfm3-audio:2b` → Kokoro |
| `gpu-24gb` | `qwen3.6:27b` → `gemma4:31b` → `qwen3.5:9b` → `qwen2.5vl:3b` | `qwen3.6:35b-a3b` → `qwen3.6:27b` → `qwen3.5:9b` | `lfm3-audio:2b` → Parakeet → `large-v3-turbo` | `lfm3-audio:2b` → Kokoro |

- **One brain model for three jobs.** Brain, codegen and summarizer share a model, so Ollama never swaps models in
  the middle of a conversation.
- **On `cpu` and `gpu-4gb` only the brain uses the GPU.** The other Ollama models run as CPU-pinned copies
  (`clicky-lfm3-audio-cpu`: `num_gpu 0`, `num_thread 4`) that `clicky models pull` creates, so they don't push the
  brain out of video memory. Kokoro comes first for speech there, because it speaks faster than real time on a CPU.
- **Sizes** (Ollama q4 downloads): `qwen3.5:4b` 3.3 GB, `qwen3-vl:4b-instruct` 3.3 GB, `ministral-3:3b` 3.0 GB,
  `qwen3.5:9b` 6.6 GB, `ministral-3:8b` 6.0 GB, `gemma4:12b-it-qat` 7.2 GB, `qwen3.6:27b` 17 GB, `gemma4:31b` 19 GB,
  `lfm3-audio:2b` 1.7 GB, Kokoro 354 MB.
- **16 GB cards** land in `gpu-24gb`, where the 27B brain doesn't fit entirely. Either accept the partial offload,
  or set the tier to `gpu-8gb` and give the brain a bigger context (below).

### Downloading the models

```bash
uv run clicky models pull --profile local --dry-run   # what would be downloaded, and how big
uv run clicky models pull --profile local             # the first model of every chain
uv run clicky models pull --profile local --include-fallbacks
uv run clicky models pull --profile local --only kokoro
```

Ollama models are pulled through your Ollama, Parakeet and faster-whisper go to the Hugging Face cache, and
Kokoro's two files to `CLICKY_HOME/.clicky/models`. Every local brain chain ends in `qwen2.5vl:3b`, so
`ollama pull qwen2.5vl:3b` alone is enough for typed questions.

## Choosing your own models

There are two places to change models:

- **The extension's options page** ("Models and voices") switches the profile and, per capability, the provider,
  model and voice. The backend applies it without a restart and remembers it in `CLICKY_HOME/.clicky/ui-settings.json`.
- **`backend/clicky.toml`** (copy `clicky.toml.example`) holds everything else: whole fallback chains, provider
  options, hosts and Ollama runner options.

In `clicky.toml`, overrides are **per profile and per capability**, and each one **replaces the whole choice**
(provider, model, options and fallbacks), so nothing is half-merged with the preset. Provider options are checked
against the adapter's options model at startup, so a typo is an error, not a silently ignored setting.

How each capability ends up with a provider:

```mermaid
flowchart LR
  profile["Profile<br/>local · cloud · hybrid"] --> preset["Preset chain<br/>per capability"]
  tier["Hardware tier<br/>auto (nvidia-smi) or set by hand"] -->|"local / hybrid"| preset
  preset --> toml["clicky.toml override<br/>replaces the whole choice"]
  toml --> ui["Options page choice<br/>goes first, the chain behind it"]
  ui --> health{"Health check<br/>installed? key set?<br/>model pulled?"}
  health -->|"healthy"| use["Answers turns"]
  health -->|"not healthy"| next["Next member of the chain"]
```

### Use a bigger brain

```toml
hardware_tier = "gpu-8gb"

[profiles.local.capabilities.brain]
provider = "ollama"
model = "gemma4:12b-it-qat"
options = { think = false, keep_alive = "30m" }
fallbacks = [{ provider = "ollama", model = "qwen3.5:9b" }]

[profiles.local.capabilities.codegen]          # keep codegen on the same model, so Ollama never reloads
provider = "ollama"
model = "gemma4:12b-it-qat"

[ollama.runner."gemma4:12b-it-qat"]
num_ctx = 32768
num_batch = 512
```

Any Ollama model works if it can see images (for screenshots) and follow instructions. Without vision the brain
gets the element list only. Pull it first with `ollama pull <model>`.

### Context length and other runner options

Ollama's default context is 4096 tokens, which would silently cut off the page. ClickyTabs always sends `num_ctx`,
taken from the model's runner block: built-in defaults for the models above, overridden by
`[ollama.runner."<model>"]`. Runner options (`num_ctx`, `num_batch`, `num_gpu`, `num_thread`) are set **once per
model** and shared by every capability that uses it, because different values would make Ollama reload the model.

- More VRAM: raise `num_ctx` (longer conversations and bigger pages stay in context).
- Partial offload (`ollama ps` shows a CPU/GPU split): lower `num_ctx` (12k-16k) or pick a smaller model.
- `num_batch`: ClickyTabs reads the page into the model while you're still talking, and hybrid models such as
  `qwen3.5` can resume a stored prompt only at a batch boundary, so the last `num_batch` tokens are read again once
  your question arrives. A smaller batch shortens that a little, but on a GPU it reads the whole page much slower
  (`qwen3.5:4b`: 4.7 s at 256, 7.4 s at 128), and the answer waits for that reading, so the defaults keep 256
  ([measured](#reading-the-page-while-you-talk)).
- LFM models (`lfm3-omni:2b`) can't resume a stored prompt at all on Ollama, so ClickyTabs doesn't read the page
  ahead for them. The brain option `prefill = true` or `false` overrides that choice for any Ollama model.

### Mix local and cloud

Only scenes in the cloud, with voice and brain local:

```toml
[profiles.local.capabilities.codegen]
provider = "anthropic"
model = "claude-opus-5-5"
options = { effort = "low" }
```

The `hybrid` profile is the opposite split: Claude for the thinking, open models for speech.

### Use Ollama on another machine

Run Ollama on the GPU machine with `OLLAMA_HOST=0.0.0.0`, then:

```toml
[ollama]
host = "http://gpu-box.local:11434"
```

Ollama has no authentication, so keep this on a network you trust (or behind a VPN such as Tailscale). Set the tier
for the GPU machine's memory: `auto` can't see a remote GPU.

### Use an OpenAI-compatible server

The `openai_compat` provider talks to any `/chat/completions` server (vLLM, LM Studio, llama.cpp's server, SGLang,
OpenRouter, ...):

```toml
[profiles.local.capabilities.brain]
provider = "openai_compat"
model = "Qwen/Qwen3-VL-30B-A3B-Instruct"
options = { base_url = "http://127.0.0.1:8000/v1", vision = true, prompt = "full", coord_space = "image_px" }
```

- It needs `OPENAI_API_KEY` to be set; for a local server that doesn't check keys, any value works.
- `vision = false` sends no screenshot; `prompt = "compact"` gives small models the shorter prompt with examples;
  `coord_space` says how the model writes coordinates (`image_px`, `norm1000` for Qwen-style 0-1000, or `norm1`).
- `token_param = "max_tokens"` for servers that don't know `max_completion_tokens`.
- `prefill = true` lets ClickyTabs send the page context while you are still speaking, so a server with a prompt
  cache (llama.cpp, vLLM) has read it by the time you finish. Leave it off for hosted APIs, which would bill the
  prompt twice.
- For browser tasks, set `structured_output = true` when the server supports `response_format` (JSON schema), so the
  agent's answers are constrained to a valid action.

### Faster cloud voice

The cloud brain is `claude-opus-5-5` at effort `low`. Claude Haiku answers in about half the time
([measured](#measured-results)):

```toml
[profiles.cloud.capabilities.brain]
provider = "anthropic"
model = "claude-haiku-5-5"
options = { effort = "low" }
```

### Voices

Pick voices on the options page; it lists Kokoro's voices, OpenAI's, and the voices of your ElevenLabs account. In
`clicky.toml`: `options = { voice = "af_heart", speed = 1.0 }` for Kokoro, `options = { voice_id = "..." }` for
ElevenLabs. Free ElevenLabs accounts can only use its default voices through the API (the built-in default, "Sarah",
is one).

### Apple Silicon, AMD and other GPUs

Tier detection only knows NVIDIA. Ollama itself uses Metal on Apple Silicon and ROCm (or Vulkan) on supported AMD
cards, so set the tier by the memory the GPU can use:

- **Apple Silicon:** about two thirds of unified memory is available to the GPU. 8 GB: `gpu-4gb`; 16-24 GB:
  `gpu-8gb`; 32 GB and up: `gpu-24gb`.
- **AMD / Intel:** by VRAM, as in the table above. If `ollama ps` shows the model on the CPU, use `cpu`.

The Hugging Face speech fallbacks run on the CPU (faster-whisper uses CUDA on the `gpu-8gb` and `gpu-24gb` tiers
when it finds it). macOS hasn't been tested yet; reports and fixes are welcome.

### Docker with a GPU

With `compose.gpu.yaml` the GPU belongs to the Ollama container, so the backend container can't see it and `auto`
resolves to `cpu`. Set the tier in `backend/.env` (compose reads it):

```
CLICKY_HARDWARE_TIER=gpu-8gb
```

## Tips for small GPUs

These matter most on 4-6 GB cards, where the brain only partly fits:

- **Move Chrome to the integrated GPU** (Windows: Settings > System > Display > Graphics > Chrome > Power saving).
  `clicky doctor` warns when Chrome holds NVIDIA memory.
- **Flash attention:** set `OLLAMA_FLASH_ATTENTION=1` for the Ollama server and restart it (on Windows, quit and
  restart the tray app).
- **Context:** the `gpu-4gb` brain starts at a 24k context. If `ollama ps` shows less than ~90 % on the GPU, try
  12k-16k.
- **Per-turn budgets** keep requests small for local models: a screenshot of at most 1024 px on the long edge, 80
  page elements and 2,000 characters of page text (API models get 1568 px, 150 elements, 8,000 characters). Local
  models replay at most 6 short earlier exchanges before summarizing.
- `uv run clicky doctor --bench` measures the speech models while the brain is busy, and demotes any that can't keep
  up (below).

### Realtime voice (experimental)

Instead of speech-to-text, the brain and text-to-speech one after another, one speech-to-speech model can hear the
question and speak the answer. Turn it on with **Voice engine: Realtime (experimental)** on the options page; the
standard engine stays the default. If the engine isn't available the turn quietly uses the standard pipeline.

| Profile | Engine | Needs |
|---|---|---|
| `local`, `hybrid` | `llama_realtime`: LFM3-Omni-2B (Q4_K_M, about 2.4 GB of GPU memory) on llama.cpp | a running llama.cpp server |
| `cloud` | `openai_realtime`: `gpt-realtime-2`, then `llama_realtime` | `OPENAI_API_KEY` |

Start the llama.cpp server (a [release build](https://github.com/ggml-org/llama.cpp/releases), CUDA or CPU; the
first start downloads the model from Hugging Face):

```bash
llama serve -hf LiquidAI/LFM3-Omni-2B-GGUF:Q4_K_M --reasoning off --temp 0 --port 8080
```

The backend looks for it at `ws://127.0.0.1:8080/v1/realtime`. From Docker, point it at the host:

```toml
[profiles.local.capabilities.realtime]
provider = "llama_realtime"
model = "LiquidAI/LFM3-Omni-2B-GGUF:Q4_K_M"
options = { url = "ws://host.docker.internal:8080/v1/realtime" }
```

What to expect ([measured](#realtime-voice)): the answer starts well under a second after you let go of the key, but
LFM3-Omni points less reliably than the standard local brain, sometimes reads an element id aloud, and tends to
propose a browser task when you ask how to do something. The cloud engine points almost as well as the cloud brain.
Measure your own setup with `clicky eval realtime`.

## All providers

Every capability has at least one paid and one open provider; a test enforces it. The catalog is
`backend/src/clicky/capabilities/catalog.py`.

| Capability | Paid | Open | Test |
|---|---|---|---|
| brain, codegen, summarizer | `anthropic`, `openai_compat` | `ollama` | `fake` |
| agent_llm | `anthropic`, `openai_compat` | `ollama` | `fake` |
| stt | `deepgram` (`nova-3`, streaming), `openai` (`gpt-4o-mini-transcribe`) | `ollama_audio` (`lfm3-audio:2b`), `parakeet` (Parakeet-TDT-0.6B-v2), `faster_whisper` | `fake` |
| tts | `elevenlabs` (`eleven_flash_v2_5`, with timing alignment), `openai` (`gpt-4o-mini-tts`) | `kokoro` (Kokoro-82M), `ollama_audio` (`lfm3-audio:2b`) | `fake` |
| embeddings | `openai` (planned) | `ollama` (planned) | `fake` |
| realtime | `openai_realtime` (`gpt-realtime-2`) | `llama_realtime` (LFM3-Omni-2B on llama.cpp) | `fake` |

- `openai_compat` counts as paid because it targets OpenAI by default, but it works with any compatible server.
- Endpointing is part of speech-to-text: native for Deepgram, Silero VAD (ONNX, no PyTorch) for the others.
- Ollama's `phonon` TTS is Apple-Silicon-only, so it isn't in the catalog yet; a provider for it would be a welcome
  contribution.

### Installing provider dependencies

The backend's core install is enough for Ollama chat. Everything else is an optional extra:

| `uv sync --extra ...` | Installs | Needed for |
|---|---|---|
| `local` | `av`, `huggingface-hub` | Ollama audio (webm → WAV) and Hugging Face downloads; recommended for everyone |
| `kokoro` | `kokoro-onnx` | Kokoro TTS |
| `local-hf` | `onnx-asr`, `faster-whisper`, Kokoro | All Hugging Face speech fallbacks |
| `anthropic` | the `anthropic` SDK | Claude |
| `openai` | the `openai` SDK | OpenAI embeddings |
| `cloud` | both SDKs | The `cloud` and `hybrid` profiles |

Deepgram, ElevenLabs, OpenAI speech and OpenAI-compatible chat are called over plain HTTP / WebSockets: they need an
API key, not an SDK. Example: `uv sync --extra local --extra kokoro --extra anthropic`.

## Fallbacks and the speech benchmark

- **Fallback chains.** Each capability has a chain. A provider that isn't installed, has no key, or whose model is
  missing is skipped at startup (`config show` says why). During a turn, the next member takes over only **before
  the first word or audio byte**; after that, a failure ends the turn with an error.
- **`clicky doctor --bench`** measures each healthy speech provider and writes `.clicky/bench.json`. At startup a
  provider that missed the target is demoted behind the next one that met it (never leaving a capability empty):
  - **TTS, measured while the brain decodes:** first audio ≤ 800 ms and a real-time factor ≤ 0.9.
  - **STT, measured idle:** ≤ 1.5 s for a ~4 s sentence, with the key words right.
- Speech models are warmed at startup and again when you press push-to-talk (at most every 2 minutes) with a
  30-minute keep-alive, so a reload overlaps your speaking instead of following it.

## Notes on Claude

The `anthropic` adapter uses the official SDK (2.x):

- **Effort, not thinking.** `claude-opus-5-5` always thinks, so `output_config.effort` is the latency knob: every preset
  uses `low` (voice, summaries, scenes and models: faster and cheaper; a medium-effort build took 20 s before its
  first part). Sampling parameters (`temperature`, ...) are not sent.
- **History is append-only.** Earlier turns are replayed exactly as sent (page context included) together with
  Claude's own native turns, and long conversations are trimmed by starting a new epoch from a summary, never by
  editing old turns. This keeps the prompt cache and Claude's preserved thinking valid.
- **Prompt caching.** The system prompt is cached and pre-warmed at startup; each turn caches the conversation so
  far, which the next turn reads back. In a voice turn the page context is written to the cache while you are
  still speaking, so only the question is new when the request goes out. A turn costs about a cent with Opus.
- **Server-side fallback** (`fallbacks: "default"`) is requested so a declined request can be answered by a fallback
  model; accounts that don't support it are detected once.
- **Refusals** end the turn cleanly (`turn.done {reason: "refusal"}`) and are not recorded in the history.

## Notes on browser tasks

- `agent_llm` is a plain chat chain with the same providers (`anthropic`, `openai_compat`, `ollama`, `fake`) and the
  same options models as the brain (`AnthropicChatOptions` and so on). The agent's older options (`flash_mode`,
  `use_vision`, `llm_timeout_s`) are gone: a `clicky.toml` that sets them must drop them.
- The model never calls tools. It answers each step with one JSON action that the backend validates; a bad answer goes
  back to the model at most twice. Claude uses structured outputs (`output_config.format`), Ollama its `format` field,
  and OpenAI-compatible servers `response_format` when `structured_output = true`. This is why tasks work with
  `claude-opus-5-5`, which no longer makes tool calls on request.
- **Presets.** Cloud: `claude-opus-5-5` at effort `low`; raise it with
  `[profiles.<profile>.capabilities.agent_llm] options = { effort = "medium" }` for harder sites. Local: an Ollama
  model with the brain's options; on the small tiers it is the brain's own model, so Ollama doesn't reload it (the table
  above lists each tier's).
- The agent sees the goal, its last 6 steps and the newest page as text; the screenshot only goes to vision models.
- Small local models are slower and less reliable here, but the click gate asks you before irreversible steps whatever
  the model does.

## Measured results

Measured in November 2026 on the reference laptop: Windows 11, RTX 3050 Ti Laptop GPU (4 GB), Ryzen 9 5900HS,
16 GB RAM, Ollama 0.40.14 (0.40.16 where noted). Your numbers will differ; bigger GPUs mainly shorten the local
brain's part.

### Voice latency

Key release → first audible answer, p50:

| Setup | p50 |
|---|---|
| `local`, `gpu-4gb`: lfm3 STT, `qwen3.5:4b`, Kokoro TTS | 7.3 s |
| same, reading the page while you talk (Ollama 0.40.16) | 7.7 s (4.3 s on 2 of 5 turns) |
| same, with lfm3 TTS (slower than real time on the CPU) | 11.5 s |
| `cloud`: Deepgram, `claude-opus-5-5` (effort low), ElevenLabs | 5.2 s |
| `cloud` with `claude-haiku-5-5` | 2.4 s |

On the 4 GB GPU `qwen3.5:4b` runs 58 % on the CPU, next to the speech models. Reading the page while you talk
(next section) cut the brain's first token after the transcript from ~3.5 s to 1.0 s on turns where that reading
finished before the key was released, but 1.7 s p50: with a 3.5 s question it often ran past the release and slowed
speech-to-text (1.7 s on the fast turns, 2.7 s on the slow ones). Most of the rest is the first sentence being
written (~6 tokens/s) and spoken.

### Reading the page while you talk

During push-to-talk the brain reads everything up to your question (history, page context, screenshot), so after
the transcript it reads only the question and a short tail. Measured with Ollama 0.40.16: new pages (five per row on
the GPU, three on the CPU), the same question, and the time from sending a request to its first token.

| Brain | Whole page after the question | Page read during speech | Then, after the question |
|---|---|---|---|
| `qwen3.5:4b`, `num_batch` 256 (default), 4 GB GPU (42 % on it) | 4.7 s | 4.7 s | 1.26 s |
| `qwen3.5:4b`, `num_batch` 128, 4 GB GPU | 7.4 s | 7.0 s | 1.21 s |
| `qwen3.5:4b`, `num_batch` 64, 4 GB GPU | 10.1 s | 9.8 s | 1.06 s |
| `qwen3.5:2b`, 4 GB GPU (61 % on it) | 2.0 s | 1.9 s | 0.42 s |
| `lfm3-omni:2b`, 4 GB GPU (84 % on it) | 0.7 s | not reused | 0.7 s |
| `qwen3.5:4b`, `num_batch` 256, CPU only | 32.6 s | 31.5 s | 3.95 s |
| `qwen3.5:4b`, `num_batch` 128, CPU only | 32.8 s | 31.6 s | 2.52 s |
| `qwen3.5:2b`, `num_batch` 128, CPU only | 29.0 s | 28.7 s | 1.96 s |
| `lfm3-omni:2b`, CPU only | 10.5 s | not reused | 10.1 s |

The answer can't start before the reading is done, so a question about a new page waits for whichever ends last:
the reading or your question. On a CPU that is the reading (~30 s with a screenshot). `lfm3-omni:2b` can't resume a
stored prompt, so it doesn't read ahead (see [runner options](#context-length-and-other-runner-options)).

### Realtime voice

Key release → first audible answer, p50, five turns through the extension with the same page and spoken question as
[voice latency](#voice-latency), December 2026:

| Setup | p50 |
|---|---|
| `local`, standard pipeline (`qwen3.5:4b`, from the table above) | 7.3 s |
| `local`, realtime: LFM3-Omni-2B on llama.cpp b13171 (CUDA), 4 GB GPU | 0.73 s |

`clicky eval realtime` asks the [brain eval](#pointing-brain-eval)'s 20 questions out loud (spoken by the TTS chain,
sent as one clip) and scores the pointer the same way; first audio is measured from the end of the clip.

| Engine | Hits | Tool calls accepted | First audio p50 |
|---|---|---|---|
| LFM3-Omni-2B, two-pass (4 GB GPU) | 14/20 | 17/20 | 1.06 s |
| `gpt-realtime-2` (cloud) | 19/20 | 20/20 | 1.46 s |
| standard `local` brain, asked in text (`qwen3.5:4b`, for comparison) | 18/20 | 20/20 | 4.8 s (first sentence) |
| standard `cloud` brain, asked in text (`claude-opus-5-5`, for comparison) | 20/20 | 20/20 | 1.92 s (first sentence) |

LFM3-Omni's three refused calls were browser tasks proposed for "how do I ..." questions; its other three misses
pointed at the wrong element. `gpt-realtime-2`'s one miss is the chart question: a voice model gets the page without
coordinates, so it pointed at the whole chart instead of the tallest bar (its spoken answer was right).

Before the adapter was built, a gate measured LFM3-Omni directly: with tools offered in the spoken response it
called them on 1 of 10 pointing questions; as a text-only response it called them on 9 of 10; tool calls in a
text-only response followed by the spoken answer were valid 10 of 10, first audio p50 0.52 s. The adapter uses that
two-pass form.

Realtime is at least 40 % faster but points less well than the standard brain of the same profile (14 vs 18 of 20
locally, 19 vs 20 in the cloud), so it stays experimental and off by default.

### Pointing (brain eval)

`clicky eval brain`: 20 scripted pages, one spoken-style question each ("where is X", "how do I Y", a chart question
that needs coordinates). *Hits*: the pointer lands on an acceptable target.

| Brain | Hits | Tags valid | First sentence p50 |
|---|---|---|---|
| `claude-opus-5-5`, effort low | 20/20 | 20/20 | 1.92 s |
| `claude-sonnet-5-5`, effort low | 20/20 | 20/20 | 1.83 s |
| `claude-haiku-5-5`, effort low | 20/20 | 20/20 | 0.98 s |
| `qwen3.5:4b` (4 GB GPU) | 15-16/20 | 20/20 | 4.7 s |
| `qwen3.5:4b` (4 GB GPU, Ollama 0.40.16) | 18/20 | 20/20 | 4.8 s |
| `qwen3.5:2b` (4 GB GPU, Ollama 0.40.16) | 9/20 | 20/20 | 2.1 s |
| `lfm3-omni:2b` (4 GB GPU, Ollama 0.40.16) | 13/20 | 15/20 | 1.1 s |
| `qwen3.5:4b` (CPU only) | 17/20 | 19/20 | 24.1 s |
| `qwen3.5:2b` (CPU only) | 13/20 | 19/20 | 24.2 s |
| `lfm3-omni:2b` (CPU only) | 14/20 | 16/20 | 13.3 s |

Every case is a new page read from scratch, so these times are longer than a spoken turn's. The two small models
answer much sooner but point at the wrong thing too often (9-14 of 20) to be defaults, which is also why the `cpu`
tier uses `qwen3.5:4b`. `lfm3-omni:2b`'s invalid tags were `<point>` tags without a target.

Setup and how to run it: [backend/evals/brain](../backend/evals/brain/README.md).

### Scenes

A 10-prompt suite (four three.js, two canvas, two SVG, two HTML) through the real pipeline, with one automatic
repair. *Rendered*: the code ran, 20 frames went by without an error, and something visible was drawn.

| Codegen model | Rendered | First try | Request → scene p50 |
|---|---|---|---|
| `claude-opus-5-5`, effort medium | 10/10 | 10/10 | 27 s |
| `qwen3.5:4b` (4 GB GPU, ~7 tokens/s) | 8/10 | 7/10 | 130 s |

Small local models manage simple scenes; for complex 3D scenes, a cloud codegen model or a bigger local one makes the
difference. Setup: [backend/evals/scenes](../backend/evals/scenes/README.md).

Notes, the eleven prefabs and the library of 245 ready-made models ([LIBRARY.md](LIBRARY.md)) don't depend on
the codegen model at all. The extension draws them from the brain's tags, the same on every machine, which is why the
prompts prefer them to scenes. Only things outside the catalog and the library (`<build>`) use the codegen model, and
they ask it for a short list of parts rather than a program.

Builds measured (November 2026, reference laptop):

| Codegen model | Model asked for | Parts | First part | All parts |
|---|---|---|---|---|
| `claude-opus-5-5`, effort low | Tungsten light bulb | 13 (7 labelled) | 2.8 s | 11 s |
| `claude-opus-5-5`, effort medium | Suspension bridge | 24 | 20 s | 44 s |
| `qwen3.5:4b` (4 GB GPU) | Tungsten light bulb | 4 | 6.1 s | 27 s |
| `qwen3.5:4b` (4 GB GPU) | Suspension bridge | 10 | - | 92 s |

Claude's builds are recognizable, labelled models; the small local model's are rough sketches (a bulb as a glass
sphere on a block). That is why common things are ready-made: a light bulb now comes from the library, at once, on
any setup. For good models of rarer things on a local setup, send codegen to Claude
([Mix local and cloud](#mix-local-and-cloud)).

### Browser tasks

One decision (observe a shop page, answer one action): about 2.3 s with `claude-opus-5-5` at effort low, once its
schema is compiled (the very first structured-output request with a new schema took 43 s while Claude compiled it; it is
cached afterwards), and about 3.7 s with `qwen3.5:4b` on the 4 GB GPU. Both picked the right element.

A whole task is measured by the opt-in acceptance run (`extension/tests/e2e/task-acceptance.spec.ts`) against the
scripted shop in `backend/evals/shop`, in a signed-in tab: "Add the Blue Mug to my cart, then place the order."

| Agent model | Result | Time |
|---|---|---|
| `claude-opus-5-5`, effort low | passed in 3 steps; it asked on its own ("Place the order for the Blue Mug, total $12.00?") before ordering; exactly one order, after the answer | 22 s |
| `qwen3.5:4b` (4 GB GPU) | passed; it did not ask on its own, the gate stopped the "Place order" click and asked "Click “Place order” on shop.test?"; the order was placed only after the yes | 32 s |

The gate is what makes small local models safe here: the model decides, but an irreversible step waits for you
either way.

## Licenses

ClickyTabs' code is MIT-licensed. Models have their own licenses, which apply when you download and use them:

| Component | License | Notes |
|---|---|---|
| LFM models (`lfm3-audio:2b`, LFM3-Omni-2B) | LFM Open License v1.0 | Free for organizations under $10M annual revenue; check the terms above that |
| Qwen models | Per model card | Terms vary by model and size |
| Gemma models | Gemma terms | |
| Ministral models | Per model card | |
| Kokoro-82M | Apache-2.0 | |
| Parakeet-TDT-0.6B-v2 | CC-BY-4.0 | Attribution required |
| faster-whisper / Whisper weights | MIT | |
| Paid APIs (Anthropic, OpenAI, Deepgram, ElevenLabs) | Vendor terms | Usage is billed to your keys |

Check the model card before redistributing weights or using them commercially. This table is informational, not
legal advice.
