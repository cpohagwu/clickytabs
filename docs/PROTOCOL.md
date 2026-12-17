# Protocol

This document describes every channel between ClickyTabs's parts:

1. [WebSocket wire protocol](#websocket-wire-protocol): extension service worker <-> backend.
2. [Scene sandbox handshake](#scene-sandbox-handshake): content script <-> `scene.html` iframe.
3. [Extension-internal messages](#extension-internal-messages): pages and content scripts <-> service worker.

**Source of truth.** The wire protocol is made of Pydantic v2 models:

- `backend/src/clicky/protocol/events.py` — client and server events, directives;
- `backend/src/clicky/protocol/page.py` — page context;
- `backend/src/clicky/protocol/agent.py` — the tab agent's commands and observations.

If this document and the models disagree, the models win; fix the document. See [Schema drift gate](#schema-drift-gate).

## WebSocket wire protocol

### Transport

- **Endpoint:** `ws://127.0.0.1:8765/v1/ws` by default (host and port from `CLICKY_HOST` / `CLICKY_PORT`).
- **Client:** only the extension's **service worker** connects. Content scripts never talk to the backend.
- **Frames:** JSON **text** frames, one event per frame, UTF-8. Binary frames are a protocol error.
- **Discriminators:** every event has a `type` field; every directive has a `kind` field. They are required on the
  wire.
- **Strictness:** all models use `extra="forbid"`; unknown fields or unknown `type` values fail validation.
- **Keepalive:** the client sends an application `ping` every 20 s (this also keeps the MV3 service worker alive);
  the server answers `pong`. uvicorn additionally sends protocol-level pings every 20 s.
- **HTTP endpoints:** `GET /healthz` (liveness, no auth) and `GET /v1/info` (minimal, no capability details).
  Capability details are only sent in the authenticated `welcome`.

### Handshake and authentication

```mermaid
sequenceDiagram
  participant SW as Service worker
  participant BE as Backend
  SW->>BE: HTTP upgrade (Host, Origin)
  Note right of BE: Host in trusted_hosts? else 400<br/>Origin is chrome-extension:// + an allowed ID? else 403
  BE-->>SW: 101 accepted
  SW->>BE: hello {token, client_version, extension_id, features}
  Note right of BE: within hello_timeout_s (5 s)? else 4401<br/>a text frame? else 4400<br/>a valid event of type hello? else 4400 / 4401<br/>token matches (constant time)? else 4401<br/>extension_id matches the Origin? else 4401
  BE-->>SW: welcome {session_id, server_version, profile, capabilities, page_budget}
  SW->>BE: ping, turn.start, ...
  BE-->>SW: pong, turn events, ...
```

Authentication has three parts, all required:

| Check | Where | Detail |
|---|---|---|
| Host header | `TrustedHostMiddleware` | `trusted_hosts`, default `127.0.0.1`, `localhost`. Blocks DNS rebinding. |
| Origin | before `accept()` | Must be `chrome-extension://<id>` with `<id>` in `allowed_extension_ids` (default: the pinned dev ID from `extension/keys/dev-extension-id.txt`). |
| Pairing token | first frame (`hello.token`) | Compared with `hmac.compare_digest`. Stored in `CLICKY_HOME/.clicky/auth_token`, or `CLICKY_AUTH_TOKEN`. Shown by `clicky token show`, rotated by `clicky token rotate`. |
| Extension ID | first frame (`hello.extension_id`) | Must match the ID in the Origin. |

### Close codes

| Code | Meaning | Extension behavior |
|---|---|---|
| 4401 | Unauthorized: bad token, extension ID mismatch, first event not `hello`, or `hello` missing/late (`hello_timeout_s`); also sent to every open session when the pairing token is rotated on a running backend | **Terminal** state `unauthorized`: no reconnects until the user re-pairs (onboarding or popup Re-pair). |
| 4400 | Protocol error: binary first frame or malformed `hello` | Treated as an error; reconnects with backoff. |
| 1006 (observed) | The server rejected the Origin before accepting (HTTP 403 at the upgrade; the server code is 4403). Browsers report only 1006. | The SW probes `GET /healthz`. If it succeeds, the state becomes `rejected` with the hint "backend reachable but handshake rejected — extension ID not allowed?"; otherwise `disconnected`. |
| 1000 / 1001 | Normal close / server going away | Reconnect with backoff (≤ 25 s) plus a 30 s `chrome.alarms` reconnect; the alarm also runs while connected, as a watchdog that restarts a stopped service worker. |

### Client -> server events

| `type` | Fields | Purpose |
|---|---|---|
| `hello` | `token: str`, `client_version: str`, `extension_id: str`, `features: str[] = []`, `conversation_id: str?` (`^[A-Za-z0-9_-]{8,64}$`) | First frame; authenticates the session and names the conversation to continue (an unknown id starts a new one with that id) |
| `ping` | `t: float?` | Keepalive; echoed in `pong.t` |
| `turn.start` | `turn_id: str`, `mode: "text" \| "voice" \| "speak"`, `text: str?`, `tab_id: int?`, `page: PageContext?`, `voice_engine: "pipeline" \| "realtime"?`, `lines: str[]?` | Starts a turn. Text mode carries `text`; voice mode is followed by `audio.chunk`s. `voice_engine: "realtime"` asks for the speech-to-speech engine (the backend falls back to the pipeline when it can't). Speak mode carries `lines` (1-12, each ≤ 300 chars): the TTS chain says each as one segment (`seq` = the line's index), with no brain and no history; without any voice it ends with `turn.done {reason: "error", detail: "tts_unavailable"}` |
| `turn.cancel` | `turn_id: str` | Cancels the active turn (also used for barge-in) |
| `audio.chunk` | `turn_id: str`, `seq: int ≥ 0`, `data_b64: str`, `mime: str = "audio/webm;codecs=opus"` | Microphone audio, 100 ms chunks; realtime turns send 40 ms raw frames, `audio/pcm;rate=24000` (PCM16 mono) |
| `audio.end` | `turn_id: str` | PTT released; no more audio |
| `playback.event` | `turn_id: str`, `seq: int`, `state: "started" \| "ended" \| "interrupted"`, `at_ms: float` | Playback progress of a `speech.segment` (drives directive timing) |
| `scene.result` | `scene_id: str` (`^[A-Za-z0-9_-]{8,64}$`), `attempt: int = 1`, `ok: bool`, `error: str? ≤ 2000`, `unavailable: bool = false` | The sandbox ran a `scene.render`: drawn, or why not (with the failing line). A failure gets one repair; `unavailable` (no stage, closed by the user, no answer) never does |
| `consent.response` | `task_id: str`, `decision: "allow_once" \| "always" \| "deny"`, `sites: str[] ≤ 4` (registrable domains, lowercase), `tab_url: str?`, `tab_id: int?`, `reason: "no_site"?` | The user's answer in the consent window (or an "Always" grant). `sites` are what the extension worked out from the real tab URL and the start URL: the tab's site, plus the task's for a cross-site task. `always` is never sent for cross-site. `tab_id` is the task tab: the one asked from, or a new one opened at the start URL when the tab wasn't a website. `reason: "no_site"` goes with `deny` when there was no website to act on and no start URL |
| `agent.result` | `task_id: str`, `command_id: str`, `ok: bool`, `error: AgentError?`, `detail: str? ≤ 300`, `host: str?`, `observation: Observation?` | What one `agent.command` did, and the page afterwards. `host` names the site a `site_not_allowed` or `left_approved_sites` error is about (the host only, never the URL or any page content) |
| `task.site.response` | `task_id: str`, `site: str`, `allowed: bool` | The user's answer to `task.site.request`: one more site for a running task |
| `task.confirm.response` | `task_id: str`, `request_id: str`, `approved: bool`, `note: str?` | Answer to `task.confirm.request` |
| `task.cancel` | `task_id: str` | Stops a running browser task |
| `conversation.reset` | — | Forget the conversation so far (a running turn is cancelled); answered by `conversation.started` |
| `config.get` | `request_id: str` (`^[A-Za-z0-9_-]{8,64}$`) | The options page asks for the runtime configuration; answered by `config.state` with the same `request_id` |
| `config.set` | `request_id: str`, `profile: "local" \| "cloud" \| "hybrid"?`, `capability: str?`, `choice: ProviderChoiceWire?`, `reset: bool = false` | Switch the profile and/or one capability's provider for the then-active profile, without a restart; `reset` drops the page's choice for `capability`. Answered by `config.state` (with `error` when refused: nothing changed) and broadcast to every session |

`?` = optional (nullable, default `null`).

**`ProviderChoiceWire`**: `provider: str` (`^[a-z][a-z0-9_]{0,31}$`), `model: str? ≤ 200`,
`options: {str: str | float | bool}` with keys from `voice`, `voice_id`, `effort`, `speed` only (string values ≤ 200).
Base URLs, hosts and keys can't be set over the socket (`clicky.toml` / `.env` only).

**`Observation`** (`agent.py`): `obs_id: str`, `tab_id: int`, `page: PageContext`, `focus: FocusInfo`, `tabs: TabRef[] ≤ 20`
(the task's tabs), `dialog: {type, message}?` (a JavaScript dialog waiting for the user), `thumb_b64: str?` (a small
JPEG for the tracker). `FocusInfo`: `ref: str?`, `kind: "none" | "field" | "search" | "message" | "password"`,
`form_submit_labels: str[] ≤ 8` (what a key press would act on; the gate reads it). Element refs belong to one
observation (`obs_id`).

**`AgentError`** (`agent.py`): `stale_ref`, `target_changed`, `not_found`, `covered`, `site_not_allowed`,
`left_approved_sites`, `not_task_tab`, `refused`, `dialog_open`, `detached`, `timeout`, `failed`.

#### Page context (`page.py`)

| Model | Fields |
|---|---|
| `PageContext` | `url: str ≤ 4096` (fragment dropped, secret-looking parameters redacted), `title: str ≤ 500`, `viewport: Viewport`, `screenshot: Screenshot?`, `elements: ElementMark[] ≤ 400`, `tabs: TabRef[] ≤ 20` (the ClickyTabs tab group's tabs, so the brain can talk about open tabs), `selection: str? ≤ 4000`, `text_excerpt: str? ≤ 20000` (budgeted visible text), `scene: OpenScene?`, `notes: OpenNote[] ≤ 6`, `model: OpenModel?`. All of it is **untrusted** |
| `OpenScene` | `scene_id: str`, `title: str ≤ 200`: the scene the stage is showing, so a follow-up ("make it spin faster") edits it |
| `OpenNote` | `note_id: str`, `title: str ≤ 80`, `text: str ≤ 300` (its lines, joined): a note the companion wrote in this tab, oldest first; the last is the current note |
| `OpenModel` | `model_id: str`, `prefab: str?` (null for a build), `title: str ≤ 80`: the model floating in front of the page |
| `TabRef` | `tab_id: int`, `url: str ≤ 4096` (redacted like the page URL), `title: str ≤ 200`, `active: bool`: one tab of the group |
| `Viewport` | `width: int ≥ 1`, `height: int ≥ 1` (CSS px), `dpr: float > 0 = 1.0`, `scroll_x = 0`, `scroll_y = 0` |
| `Screenshot` | `data_b64: str` (≤ 6 MB of base64; already resized to the model's budget; text fields masked), `mime: "image/jpeg" \| "image/png" \| "image/webp"`, `width`, `height` ≤ 8192 (pixel size of this image; element boxes and directive coordinates refer to it) |
| `ElementMark` | `id: "e1"…"e9999"` (stable for the turn), `role: str`, `name: str ≤ 200` (accessible name; never input values), `tag: str` (`input:<type>` for inputs), `level: 1–6?` (headings), `states: ("disabled" \| "checked" \| "mixed" \| "selected" \| "expanded" \| "collapsed" \| "pressed" \| "required" \| "readonly" \| "current")[] ≤ 10`, `bbox: [x, y, w, h]` in screenshot pixels (CSS px when there is no screenshot) |
| `PageBudget` | `vision: bool`, `image_long_edge`, `image_max_pixels`, `jpeg_quality`, `max_elements`, `max_text_chars`, `max_name_chars`: what the active brain gets; sent in `welcome` |

### Server -> client events

| `type` | Fields | Purpose |
|---|---|---|
| `welcome` | `session_id: str`, `server_version: str`, `profile: str`, `capabilities: CapabilityStatus[]`, `page_budget: PageBudget?`, `conversation_id: str?`, `conversation_turns: int = 0` | Handshake accepted; effective provider chain + health per capability; how much page context to capture; the conversation this session continues (the client stores its id for the next `hello`) |
| `pong` | `t: float?` | Reply to `ping` |
| `error` | `code: str`, `message: str`, `turn_id: str?`, `retryable: bool = false` | Codes include `bad_request`, `unsupported`, `provider_error`, `provider_unavailable`, `internal_error` |
| `turn.state` | `turn_id: str`, `state: "listening" \| "transcribing" \| "thinking" \| "speaking" \| "acting" \| "idle"` | Drives the Orb |
| `assistant.text.delta` | `turn_id: str`, `delta: str` | Streaming assistant text |
| `turn.done` | `turn_id: str`, `reason: "end" \| "cancelled" \| "error" \| "refusal" \| "max_tokens"`, `detail: str?`, `metrics: {str: float}?` | Exactly one per accepted turn. Voice turns report `stt_ms`, `brain_first_token_ms`, `first_audio_ms`, `total_ms` (from key release), and, when the brain was prefilled while the user spoke, `prefill_ms` and `prefill_wait_ms` |
| `capability.status` | `status: CapabilityStatus` | Health change of one capability |
| `transcript.partial` | `turn_id: str`, `text: str` | Live STT text |
| `transcript.final` | `turn_id: str`, `text: str` | Final transcript |
| `speech.segment` | `turn_id: str`, `seq: int ≥ 0`, `text: str`, `mime: str` (`audio/pcm` = PCM16 mono, streamed), `sample_rate: int?`, `directives: TimedDirective[]`, `streaming: bool = false` | Announces one spoken sentence with the directives written in it; its audio follows. A realtime turn's answer is one `streaming` segment: `text` is empty and arrives as `speech.text` |
| `speech.text` | `turn_id: str`, `seq: int ≥ 0`, `delta: str` (≤ 4000) | More words of a streaming segment, as the voice says them |
| `speech.audio` | `turn_id: str`, `seq: int ≥ 0` (the sentence), `index: int ≥ 0`, `data_b64: str` | One chunk of the sentence's audio, in order |
| `speech.segment.end` | `turn_id: str`, `seq: int ≥ 0`, `duration_ms: float`, `char_times_ms: float[]?` | No more audio for the sentence; exact per-character times when the TTS reports alignment |
| `visual.directive` | `turn_id: str`, `directive: Directive` | An untimed directive, applied at once: every directive of a text turn; in a voice turn, one written after the last spoken sentence started, or any when there is no voice |
| `scene.building` | `turn_id: str`, `scene_id: str`, `kind: "three" \| "canvas" \| "svg" \| "html"`, `title: str = ""` | The brain asked for a scene and the codegen model is writing it: the stage opens with a placeholder. Scene events outlive their turn |
| `scene.render` | `turn_id: str`, `scene_id: str`, `kind`, `title: str = ""`, `code: str`, `attempt: int = 1`, `codegen_ms: float?` | Code for the scene sandbox; `attempt` 2 is the automatic repair |
| `scene.failed` | `turn_id: str`, `scene_id: str`, `error: str` | No scene this time: codegen failed, or the repaired code still didn't render |
| `model.building` | `turn_id: str`, `model_id: str`, `title: str ≤ 80` | The brain asked for a model the catalog lacks; the codegen model is describing it as kit parts. Model events outlive their turn |
| `model.part` | `turn_id: str`, `model_id: str`, `part: PartSpec` | One validated part, sent as soon as it is written |
| `model.done` | `turn_id: str`, `model_id: str`, `parts: int`, `skipped: int = 0`, `ms: float?` | Every part is in (`skipped`: lines that weren't valid parts) |
| `model.failed` | `turn_id: str`, `model_id: str`, `error: str ≤ 500` | No usable part, a timeout, or a provider error |
| `consent.request` | `turn_id: str`, `task_id: str`, `goal: str`, `start_url: str?` (validated http(s)) | The brain proposed a browser task. Sent before the turn's `turn.done`. The extension works out the sites itself from the turn's tab (registrable domain, never the model's) and opens the consent window, or allows it at once under an "Always" grant |
| `task.started` | `task_id: str`, `goal: str`, `sites: str[]` | The task was allowed and the extension attached to its tab; the tracker opens |
| `agent.command` | `task_id: str`, `command_id: str`, `command: AgentCommandBody` | One step for the extension's executor, performed in the user's tab. `op` is one of `observe`, `click`, `type`, `key`, `scroll`, `select`, `hover`, `navigate`, `back`, `open_tab`, `switch_tab`, `close_tab`, `wait`. Answered by `agent.result` with the same `command_id` |
| `task.site.request` | `task_id: str`, `site: str` | The agent needs one more site; the consent window opens in an "add a site" mode. Answered by `task.site.response` |
| `task.step` | `task_id: str`, `n: int`, `action_text: str`, `url: str?`, `thumb_b64: str?` | Progress for the tracker |
| `task.confirm.request` | `task_id: str`, `request_id: str`, `question: str` | Pause before an irreversible step |
| `task.done` | `task_id: str`, `success: bool`, `summary: str`, `final_url: str?` | Task finished |
| `setup.progress` | `item: str` (e.g. `ollama:qwen3.5:4b`), `status: str`, `completed: int?`, `total: int?` | Model download progress. Reserved: not sent yet (models are pulled with `clicky models pull`, which shows its own progress) |
| `config.state` | `request_id: str?`, `profile: str`, `profile_pinned: bool`, `profiles: str[]`, `tier: str`, `capabilities: CapabilityConfig[]`, `page_budget: PageBudget?`, `error: str?` | The runtime configuration: the answer to `config.get` / `config.set`, and pushed (without `request_id`) to every session after a change. The extension applies `page_budget` (the brain may have changed) |
| `conversation.started` | `conversation_id: str` | After `conversation.reset`: the new conversation (the client stores its id) |

**`CapabilityStatus`**: `capability: str`, `provider: str`, `model: str?`, `kind: "paid" | "open" | "test"`,
`source: "api" | "ollama" | "huggingface" | "local"`, `ok: bool`, `reason: str = ""`, `hint: str = ""`,
`chain: str[]` (`"provider:model"` in fallback order, active first).

**`CapabilityConfig`**: `capability: str`, `status: CapabilityStatus`, `choice: ProviderChoiceWire?` (what the
options page set; null = `clicky.toml` or the preset), `providers: ProviderOption[]`, `voices: VoiceOption[]` (TTS:
the active provider's voices), `voice_key: str?` (`voice` or `voice_id`). **`ProviderOption`**: `name`, `kind`,
`source`, `available: bool` (package installed and API key set), `reason`, `default_model`, `needs_model`,
`models: str[]` (local Ollama models, for Ollama providers). **`VoiceOption`**: `id`, `name`.

The backend saves the page's choices in `CLICKY_HOME/.clicky/ui-settings.json` (owner-only). Precedence: the profile
from `CLICKY_PROFILE` (or `clicky serve --profile`) pins it (`profile_pinned`), else the page's choice, else
`clicky.toml` / `.env`; a capability's provider from the page goes first, with the `clicky.toml` override or the preset
chain behind it as fallbacks.

### Directives

Directives are discriminated by `kind`. The brain writes them as inline tags (see
[ARCHITECTURE.md](ARCHITECTURE.md#directive-grammar)); the backend parses them into these models.

| `kind` | Fields | Notes |
|---|---|---|
| `point` | `to: str?`, `x: float?`, `y: float?`, `label: str?` | `to` (element mark id) preferred; `x`/`y` in screenshot px as fallback |
| `mark` | `to: str`, `style: "circle" \| "box" \| "underline" \| "glow" = "circle"`, `label: str?` | |
| `arrow` | `source: str`, `target: str`, `label: str?` | Element id or `"x,y"`. The tag uses `from`/`to`; the wire uses `source`/`target` |
| `path` | `points: [float, float][]`, `label: str?` | Screenshot px |
| `scroll` | `to: str` | Element id |
| `clear` | — | Removes all annotations |
| `note` | `note_id: str`, `title: str? ≤ 80`, `near: str?` | Starts a sticky note (beside element `near`); it becomes the current note |
| `write` | `note_id: str`, `style: "text" \| "title" \| "math" \| "row" \| "flow" = "text"`, `text: str ≤ 300`, `cells: str[]? ≤ 8` | One line on a note. `math` is a TeX subset; `row` and `flow` carry their cells (table cells, flow boxes) |
| `erase` | — | Removes every note and model the companion made in the tab |
| `model` | `model_id: str`, `prefab: str`, `title: str?`, `parts: PartSpec[]?` | Shows a prefab (`backend/kit.catalog.json`), or a library model whose parts (at most 40) come with it and are drawn at once |
| `part` | `model_id: str`, `name: str`, `label: str` | Lights up and labels one part of the current model (names from the catalog) |
| `step` | `model_id: str`, `name: str` | Switches the current model to one of its stages |

**`PartSpec`** (`model.part`): `name: str` (`^[a-z0-9][a-z0-9-]{0,39}$`), `shape` (box, sphere, cylinder, cone, torus,
ring, disc, capsule, tube, lathe, gear, blades, helix, arrow), `size: float[1..3]`, `points: [x, y, z][2..32]?` (tube
path, lathe profile), `at: [x, y, z]`, `rotate: [x, y, z]` (degrees), `material` (one of 16 presets), `label: str? ≤ 40`,
`motion: {type: spin|oscillate|swing|orbit|pulse|flow, axis, speed, amount, phase}?`, `parent: str?` (an earlier
part). Positions are clamped to ±10 units and sizes to 0.01-10 before sending.

**`TimedDirective`**: `at_char: int ≥ 0` (offset into the segment's spoken `text`: where the tag was written, i.e. the
start of the words that name its target), `directive: Directive`. The content script fires it at
`segment_start + duration_ms × at_char / len(text)`, or at the exact character time when the TTS reports alignment.

The backend validates every directive before sending it: element ids must exist in the turn's page, coordinates are
converted from the model's convention to screenshot pixels and must lie on the screenshot. Per reply: at most 8
pointer directives, 30 note directives and 12 model directives. Note and model ids are made by the backend from the
turn id (`{turn}-n1`, `{turn}-m1`); `<show>` of a model the catalog lacks, `<build>`, and `<scene kind="three">`
start a build (`model.building` → `model.part`… → `model.done`). While a catalog model shows, the backend also sends a
`part` directive for every part the speech names without a tag (timed at the word).
A `<scene kind title>brief</scene>` block becomes a scene job (`scene.building` → `scene.render` → `scene.result`,
see [ARCHITECTURE.md](ARCHITECTURE.md#scenes)) when the turn came from a tab; its brief is never spoken. `<task>`
tags start the consent flow (`consent.request`, see Browser tasks below).

### Browser tasks

```mermaid
sequenceDiagram
  participant EXT as Extension
  participant BE as Backend
  BE->>EXT: consent.request {turn_id, task_id, goal, start_url?}
  Note over EXT: sites from the real tab (tldts)<br/>an "Always" grant for this site? allow<br/>else the consent window (extension popup)
  EXT->>BE: consent.response {decision, sites, tab_url, tab_id}
  Note over BE: the start URL must be on an approved site
  BE->>EXT: task.started {sites}
  loop every step
    BE->>EXT: agent.command {observe}
    EXT->>BE: agent.result {observation}
    BE->>EXT: agent.command {click, type, ...}
    EXT->>BE: agent.result {ok, error?, observation}
    BE->>EXT: task.step (+ thumbnail)
  end
  BE->>EXT: task.confirm.request
  EXT->>BE: task.confirm.response
  BE->>EXT: task.done
  Note over EXT,BE: task.cancel works at any time, before consent too.<br/>task.site.request / task.site.response when a site is missing.
```

The backend decides each step (the agent model answers one action); the extension performs it in the user's own tab
through `chrome.debugger` after its own rules (see [SECURITY.md](SECURITY.md#threats-and-mitigations)). A task is at most 30 steps
and 15 minutes. Without a website to act on and no start URL the extension answers `consent.response {decision:
"deny", reason: "no_site"}` at once.

One task per session at a time (a second one is answered `task.done {success: false}` at once). No answer to the
consent request within 3 minutes (the window gives up after 2.5) is a refusal; so is closing the window. Closing the
session ends the task, and the extension detaches the debugger when the socket is lost.

### Conversations

A session continues one conversation. The extension stores `welcome.conversation_id` in `chrome.storage.session` and
sends it in every `hello`, so reconnects and service-worker restarts keep the history; the server keeps conversations
in memory (a backend restart forgets them; an unknown id starts a new conversation with that id). Answered turns are
recorded, including replies cut off by barge-in (as far as they got); refused and failed turns are not.
`conversation.reset` cancels any running turn and starts a new conversation (`conversation.started`). A conversation
idle for 20 minutes starts afresh on its next turn.

### Turn lifecycle

At most **one turn per session** is active. A `turn.start` while a turn is running **barges in**: the running turn
is cancelled (it ends with `turn.done {reason: "cancelled"}`) and the new turn starts. Every accepted turn ends with
exactly one `turn.done`. A `turn.start` that fails validation (for example an oversized page) but has a usable
`turn_id` gets `error {code: "bad_request", turn_id}` and `turn.done {reason: "error"}` too, so clients never wait on it
.

**Text turn:**

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: turn.start {turn_id, mode: "text", text}
  S-->>C: turn.state {thinking}
  loop while the answer streams
    S-->>C: assistant.text.delta {delta} (tags removed)
    S-->>C: visual.directive {directive} (as each tag is parsed)
  end
  S-->>C: turn.done {reason: "end"} (or refusal, max_tokens, error)
```

Errors inside the turn produce `error {turn_id, ...}` followed by `turn.done {reason: "error"}`.

**Voice turn:**

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: turn.start {mode: "voice", page}
  S-->>C: turn.state {listening}
  loop while the key is held
    C->>S: audio.chunk {seq}
    S-->>C: transcript.partial
  end
  C->>S: audio.end
  S-->>C: turn.state {transcribing}
  S-->>C: transcript.final
  S-->>C: turn.state {thinking}
  S-->>C: speech.segment {seq 0, directives}
  S-->>C: speech.audio (streamed), speech.segment.end
  S-->>C: turn.state {speaking}
  C->>S: playback.event {seq 0, started}
  S-->>C: speech.segment {seq 1, ...}
  C->>S: playback.event {seq 0, ended}
  S-->>C: turn.done {reason: "end"}
```

### Cancellation and barge-in

- `turn.cancel {turn_id}` cancels the turn task. Provider streams are consumed with `contextlib.aclosing()`, so the
  upstream HTTP request (Ollama, Anthropic, ...) is closed immediately. The server answers
  `turn.done {reason: "cancelled"}`.
- **Barge-in:** pressing PTT while the assistant speaks makes the SW stop playback (the offscreen player reports
  `playback.event {state: "interrupted"}`), send `turn.cancel` for the old turn, and start a new `turn.start`.
- A cancel whose `turn_id` is not the active turn does not affect the active turn.
- Fallback providers only take over before the first delta or audio byte; afterwards a failure ends the turn.

## Scene sandbox handshake

`scene.html` is an extension **sandbox page** (opaque origin, may `eval`, CSP `connect-src 'none'`, workers only
from `blob:`). It is web accessible with `use_dynamic_url`, so its URL changes per session and can't be guessed by
pages.

```mermaid
sequenceDiagram
  participant CS as Content script (shadow root)
  participant SB as scene.html iframe
  Note over CS: nonce = crypto.randomUUID()
  CS->>SB: iframe sandbox="allow-scripts", the nonce in the URL hash
  Note over SB: reads the nonce from location.hash
  CS->>SB: on load: window message init {nonce} + transferred port2
  Note over SB: accepts exactly one window message:<br/>source is window.parent, type init, matching nonce.<br/>Keeps the port, removes the listener.
  CS->>SB: port: ping {id}
  SB-->>CS: port: pong {id}
  Note over CS,SB: port-only from here: render, result, late-error, dispose<br/>(the kit frame: kit.start, kit.op -> kit.ready, kit.parts, kit.error)
```

Rules:

- The nonce travels only in the URL hash and the single `init` message.
- `targetOrigin` must be `"*"` because the sandbox origin is opaque; security comes from the nonce, the transferred
  port and the `event.source` checks on both sides (the content script only accepts messages whose
  `event.source === iframe.contentWindow`).
- After `init`, the window `message` listener is removed. All traffic goes over the `MessagePort`; window messages
  are ignored.
- No conversation data or tokens are ever sent into the sandbox.

Port messages (`lib/scene/types.ts`):

| Message | Direction | Meaning |
|---|---|---|
| `ping` → `pong {at}` | content ⇄ sandbox | Liveness |
| `render {sceneId, attempt, kind, code}` | content → sandbox | Run a scene, replacing the one showing (≤ 60 000 characters of code) |
| `result {sceneId, attempt, ok, error?, stats?}` | sandbox → content | Exactly one per render: drawn (`stats`: objects, painted share, removed markup) or why not. The stage forwards it as `scene.result` |
| `late-error {sceneId, error}` | sandbox → content | A scene that had rendered broke later (shown on the stage; no repair) |
| `dispose` | content → sandbox | Stop the Worker and clear the page |

Inside the sandbox, three/canvas scenes run in a `blob:` Worker: `init {token, kind, canvas (transferred
OffscreenCanvas), width, height, dpr, code}`, then `resize` and forwarded `event`s; the Worker answers `heartbeat`,
`ready {stats}`, `error {phase, message}` and `cursor`, each carrying the init `token`. Messages without it (scene code
calling `postMessage` itself) are ignored.

## Extension-internal messages

Typed in `extension/src/lib/messages.ts`; sent with `chrome.runtime.sendMessage` (or a `chrome.runtime.Port`) and
validated by the service worker's sender rules:

- `sender.id` must equal the extension's own ID.
- Page data and consent are accepted only from **frameId 0 of the turn's tab**.
- Hotkey frames (all frames, including about:blank and srcdoc) may send **only** `ptt.*`.
- HUD turns (`turn.text`, `turn.stop`) are accepted only from the **top frame** of a tab; the worker routes a turn's
  events back to that tab only.
- Settings writes are accepted only from extension pages (onboarding, popup, options), never from content scripts.

| Message | Direction | Sender | Purpose |
|---|---|---|---|
| `ptt.down` / `ptt.up` | content (hotkeys) -> SW | any frame of a tab | Raw push-to-talk key events; the SW owns the PTT state machine |
| `status.get` | content -> SW | any frame | Connection state + this tab's Orb state (`PublicStatus`) |
| `status.changed` / `orb.state` / `ptt.state` / `orb.toggle` / `prefs.changed` | SW -> content | SW | Pushed on change (`prefs.changed` reaches every frame) |
| `settings.get` | content -> SW | any frame | Non-sensitive prefs only: PTT chord, orb mode (`dock`/`follow`) and whether this site is disabled |
| `settings.read` / `settings.set` | pages -> SW | extension pages only | Read (token never echoed, only `hasToken`) / validated write of backend URL, token, chord, orb mode, disabled sites, the developer latency timeline |
| `turn.text` | content -> SW | top frame | HUD text turn (trimmed, ≤ 4000 chars). The SW sends `turn.start{mode:"text", tab_id}` and replies `{ok, turn_id}` or `{ok:false, error}`; a new turn replaces the tab's previous one |
| `turn.speak` | content -> SW | top frame | The page tour's lines (1-12, each ≤ 300 chars). The SW sends `turn.start{mode:"speak", lines, tab_id}`, plays the speech like a voice turn's answer and replies `{ok, turn_id}` or `{ok:false, error}`; the tab keeps the tour's directives and times them to each line's audio |
| `turn.stop` | content -> SW | top frame | Cancels this tab's turns (`turn.cancel` upstream) and silences the tab's answer |
| `turn.event` | SW -> content | SW | `turn.state`, `assistant.text.delta`, `visual.directive`, `error`, `turn.done` of a turn this tab started. Tab close or navigation cancels the turn; a lost connection ends it with `turn.done{error}` |
| `demo.run` | page -> SW -> content | extension pages | Plays the page tour on that tab: said by the backend's voice (`turn.speak`), or silently without a backend or a voice |
| `context.snapshot` / `context.restore` | SW -> content | SW | DOM snapshot for a turn under the budget (hiding the companion and showing the capture sentinel when `hideUi`), plus the open scene; then show it again, with the screenshot size for mapping `x,y` directives |
| `debug.pageContext` | page -> SW -> content | extension pages | The page context a turn would send now, with snapshot phases, total time and capture health (attempts, stale frames, error); optional `budget: "full" \| "compact"` captures at that named budget instead of the active brain's |
| `conversation.reset` | page -> SW | extension pages | The popup's "New conversation": sends `conversation.reset` upstream; `{ok:false}` when not connected |
| `debug.marks` | page -> SW -> content | extension pages | Outlines every mark with its id on the page ("Show what the brain sees") |
| `rec.start` / `rec.stop` / `rec.cancel` | SW -> offscreen | SW | Push-to-talk recorder (ordered queue); `rec.start {format: 'pcm'}` records raw 24 kHz PCM for a realtime turn and answers with the format really recorded (opus when the worklet can't start) |
| `rec.chunk` / `rec.level` / `rec.done` | offscreen -> SW | offscreen | 100 ms webm/opus slices (≤ 1 MB each), mic level, end of recording (after the last slice) |
| `play.segment` / `play.audio` / `play.end` / `play.stop` | SW -> offscreen | SW | Speech for the player, in order; `play.stop` = barge-in |
| `play.event` / `play.level` | offscreen -> SW | offscreen | A sentence `started` (audible in `inMs`), `ended`, `interrupted`, or all audio so far finished (`idle`); speech level |
| `play.lead` | offscreen -> SW | extension pages | A streaming segment's lead: audio scheduled but not yet heard (at most every 100 ms); forwarded to the tab as `speech.lead` |
| `voice.engine` / `speech.lead` | SW -> content | SW | The engine of the push-to-talk turn about to start (`pipeline` or `realtime`), sent before `turn.start`; the player's lead, which delays a streaming turn's captions and directives |
| `voice.turn` / `voice.error` / `voice.level` / `speech.playback` | SW -> content | SW | A push-to-talk turn started here / could not start (no backend, no mic) / mic or speech level / playback progress |
| `debug.voice` | page -> SW | extension pages | Recent push-to-talk turns: key down/release, first audible answer, release → audible latency, mic start time, chunks, transcript, outcome, backend metrics |
| `debug.state` | page -> SW -> content | extension pages | Orb state, visibility, connection, whether `storage.local` is locked, orb mode, HUD open, annotation count, the latest directive and the text of its target, caption, a layout probe (orb rect, hit-test at the orb, top-layer state, canvas size) and the scene stage (status, attempt, error, codegen time, render stats). the error, whether a turn is in flight, the last turn's latency timeline. The shadow root is closed, so tests ask |
| `debug.scenePing` | page -> SW -> content | extension pages | Round-trips a ping through the scene sandbox handshake |
| `scene.event` | SW -> content | SW | `scene.building` / `scene.render` / `scene.failed` of a scene this tab's turn asked for (the SW maps scene id → tab; a render no tab acknowledges is answered `unavailable`) |
| `model.event` | SW -> content | SW | `model.building` / `model.part` / `model.done` / `model.failed` of a build this tab's turn asked for (the SW maps model id → tab) |
| `scene.result` | content -> SW | top frame of the tab that owns the scene | The stage's verdict on a render, forwarded upstream as `scene.result` |
| `debug.sceneRender` / `debug.sceneClose` | page -> SW -> content | extension pages | Render code straight into a tab's stage without the backend (sandbox tests); close the stage |
| `task.event` | SW -> content | SW | A browser task this tab asked for: `task.consent` (the sites, waiting for the window or allowed by an "Always" grant), `task.started`, `task.step`, `task.confirm.request`, `task.done` |
| `task.sync` / `task.view` | content -> SW, SW -> content | top frame of a task tab | A companion that just loaded asks for its tab's task, and the worker answers with the tracker's state (or none), so the tracker survives navigation. State lives in `chrome.storage.session` |
| `agent.observe` / `agent.locate` / `agent.focus` / `agent.focusState` / `agent.select` / `agent.scroll` / `agent.settle` | SW -> content | SW | The executor's questions to the page of a task tab: a snapshot with its own element registry, check and scroll to an element (the pointer flies there), focus state before a key, select an option, scroll into view, wait for the DOM to be quiet. The input itself is dispatched by the SW over `chrome.debugger`, not by the page |
| `consent.get` / `consent.decide` | consent window -> SW | the consent window the SW opened for that task (extension page, same window id, `consent.html`) | What to show (worked out by the SW, never by the model) / the user's real-click answer: `allow_once`, `always` (same-site only), `deny` |
| `task.stop` / `task.answer` / `task.close` | content -> SW | top frame of the tab that owns the task | The tracker: stop the task (also before consent), answer the agent's question, dismiss the finished tracker |
| `grants.list` / `grants.remove` / `grants.clear` | options -> SW | extension pages | The sites a task may use without the consent window ("Always"); forget all. Grants lapse 90 days after their last use, are capped at 50, and are cleared when the backend URL changes |
| `config.get` / `config.set` | options -> SW -> backend | extension pages | The runtime configuration (`config.state`, or `{ok:false, error}` when not connected or no answer within 45 s); `config.set` takes `{profile?, capability?, choice?, reset?}`, validated like the wire event |
| `worker.started` | SW -> content | SW | A new service worker started: the content script ends a turn in flight ("the connection to the backend was interrupted"), clears push-to-talk, marks a running task stopped and tells the scene stage the connection was lost |
| `debug.taskAnswer` | page -> SW -> content | extension pages | Tests: answer the tracker's question (its buttons are in the closed shadow root) |
| `debug.offscreenPing` / `debug.micProbe` | page -> SW -> offscreen | extension pages | Offscreen liveness; 1 s background `getUserMedia` probe (records `mic` in `storage.session`) |
| `debug-turn` (Port) | popup <-> SW | popup | Long-lived port for the popup's debug text turn: start, streaming deltas, cancel, done |
| `companion-page` (Port) | new tab page <-> SW | `newtab.html` in a tab | The new tab page's tab messages: the worker sends `{id, message}` (any tab message above) and the page answers every frame with `{id, reply}` (`undefined` when there is nothing to answer). The page never listens to `runtime.onMessage`. Reopened while the page is on screen after the worker stops |
| `offscreen-lifeline` (Port) | offscreen <-> SW | offscreen document | Held open by the offscreen document. Worker gone: the document cancels the recording and playback, then reconnects (starting a new worker). Document gone: the worker ends the voice turn it was recording or speaking. `rec.chunk` for a turn the worker doesn't know is answered `{ok:false}`, and the recorder stops |

Connection state lives in `chrome.storage.session` under `conn` (`unpaired`, `connecting`, `connected`,
`disconnected`, `unauthorized`, `rejected`); the conversation id under `conversation`. Secrets (token, backend URL, consent grants under `taskGrants`) live in
`chrome.storage.local` with access level `TRUSTED_CONTEXTS`, so content scripts can't read them.

## Schema drift gate

```mermaid
flowchart TD
  py["events.py · page.py · agent.py"] -->|"uv run clicky schema export"| schema["backend/protocol.schema.json<br/>committed"]
  schema -->|"npm run gen:protocol<br/>(json-schema-to-typescript)"| ts["extension/src/lib/protocol.gen.ts<br/>committed, generated: never edit by hand"]
```

- `scripts/gen-protocol.ps1` runs both steps.
- `uv run python -m clicky.protocol.export --check` exits 1 if the committed schema is stale; the backend test suite
  runs the same check.
- The extension suite fails if `npm run gen:protocol` would change `protocol.gen.ts`.
- Changes must stay backward compatible within a release: add optional fields, don't rename or remove. One
  deliberate exception: when browser tasks moved into the user's own tab, `session.bundle` (with its cookie and
  storage records), `consent.request.session` and `task.started.cookies` were removed, because ClickyTabs no longer
  exports cookies at all. Update the backend and the extension together across that change.
