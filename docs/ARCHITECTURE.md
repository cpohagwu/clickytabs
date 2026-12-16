# Architecture

ClickyTabs has two halves:

- a **Chrome MV3 extension** (`extension/`): UI, overlay, microphone and speaker, screenshot and DOM capture, and the
  hands of the tab agent (real input through `chrome.debugger`);
- a **self-hosted FastAPI orchestrator** (`backend/`, package `clicky`): speech-to-text, the brain, text-to-speech,
  visuals and the decisions of the browser agent.

They talk over one authenticated WebSocket (`/v1/ws`). The wire protocol is documented in [PROTOCOL.md](PROTOCOL.md);
the security model in [SECURITY.md](SECURITY.md); model choices in [MODELS.md](MODELS.md).

## Component diagram

```mermaid
flowchart TB
  subgraph chrome["Chrome (your browser)"]
    subgraph tab["Each tab"]
      cs["Content script (top frame)<br/>closed shadow root: orb, HUD, overlay canvas<br/>page context: set-of-marks e1…eN, text, selection"]
      sandbox["scene.html sandbox iframe<br/>nonce + MessagePort handshake<br/>three.js / canvas in a Worker"]
      hk["Hotkeys content script, all frames<br/>raw push-to-talk key events"]
      cs --> sandbox
    end
    sw["Service worker (hub)<br/>socket, keepalive, alarm reconnect · PTT state machine<br/>captureVisibleTab · task hub, debugger executor · offscreen lifecycle"]
    off["Offscreen document<br/>MediaRecorder (webm/opus) + gapless player"]
    ext["Extension pages<br/>onboarding · popup · options · consent window · new tab page"]
    cs <-->|"chrome.runtime<br/>(sender rules)"| sw
    hk --> sw
    off <--> sw
    ext <--> sw
  end
  subgraph backend["FastAPI backend"]
    api["TrustedHost · /healthz · /v1/info · WS /v1/ws"]
    session["Session: reader, writer, one turn at a time"]
    turn["Turn: STT → brain stream → reply parser<br/>speech → segmenter → TTS · directives · scenes · tasks"]
    cap["Capability layer<br/>brain · codegen · agent_llm · stt · tts · summarizer · embeddings<br/>catalog · profiles × tiers · health checks + fallback chains"]
    tasks["TaskManager<br/>tab agent: observe, decide, check, command"]
    api --> session --> turn --> cap
    turn --> tasks
    tasks --> cap
  end
  ollama[("Ollama<br/>LLM / VLM, audio")]
  hf[("Hugging Face runtimes<br/>Kokoro, Parakeet, faster-whisper")]
  apis(["Paid APIs<br/>Anthropic, OpenAI, Deepgram, ElevenLabs"])
  sw <==>|"WebSocket /v1/ws + token"| api
  cap --> ollama
  cap --> hf
  cap --> apis
```

## Key decisions

| Area | Decision | Why |
|---|---|---|
| Backend link | One WebSocket in the **service worker**; app `ping` every 20 s; single in-flight `connect()`; backoff ≤ 25 s **plus a `chrome.alarms` reconnect (30 s) while disconnected**; close 4401 → terminal `unauthorized` until re-paired; state in `chrome.storage.session` (`conn`) | SWs die about 30 s after the last event, so timers alone can't reconnect; content-script requests run as the page origin (SOP, page CSP, the Local Network Access prompt in Chrome 142+); `chrome-extension://` counts as loopback, so SW → 127.0.0.1 isn't gated |
| Secrets in the extension | `chrome.storage.local.setAccessLevel('TRUSTED_CONTEXTS')` at SW start; token, backend URL and consent grants live there; content scripts get data only via SW messages; sender rules; backend URL must be `ws(s)://`, default `ws://127.0.0.1:8765/v1/ws`; the token is never sent over non-loopback `ws://` | By default content scripts can read and write `storage.local`, so a buggy or compromised content script could leak the token or redirect the backend |
| Stable extension ID | A committed dev **public key** (`manifest.key`), so dev, prod and e2e share one ID | The backend ID allow-list, mic grant, pairing and e2e all depend on it |
| Mic + speaker | **Offscreen document** created once with `['USER_MEDIA','AUDIO_PLAYBACK']`, `ensureOffscreen()` before each use; mic granted on the onboarding page (extension origin); on `NotAllowedError` → `mic: needs-grant` → reopen `onboarding.html#mic` | Offscreen documents can't show a permission prompt; "Allow this time" grants lapse when the tab closes |
| Push-to-talk | Default **hold Right Ctrl** (modifier-only; 200 ms arm; cancelled by another key or Ctrl+click), configurable; `toggle-listen` command as fallback; hotkey script in all frames incl. about:blank/srcdoc; **the SW owns PTT state** with release on keyup/blur/hidden/pagehide/tab switch/window blur and a 60 s max hold; Orb + `REC` badge while recording | A modifier-only chord collides with nothing on the page; a lost keyup must never leave the mic open |
| Injected UI | WXT `createShadowRootUi` (closed root, host `<clickytabs-ui>`, `isolateEvents` for keys) + full-viewport `pointer-events:none` canvas; `popover="manual"` on an element *inside* the root, re-promoted on `toggle`/`fullscreenchange`; CSS custom properties prefixed `--cc-` | Style isolation; WXT's `:host{all:initial}` would fight a popover on the host itself |
| 3D/diagram scenes | **Sandboxed page** `scene.html` (static, classic IIFE harness, Three.js bundled); web-accessible with `use_dynamic_url`; iframe created on demand inside the shadow root (`sandbox="allow-scripts"`, random `#nonce`); handshake: one `init{nonce}` + transferred `MessagePort`, then port-only, with `event.source` checks; CSP blocks fetch/XHR/WebSocket | The only MV3 context that allows `eval`; classic scripts avoid module-CORS on opaque origins; the handshake stops other pages from driving an embedded sandbox |
| Pointing | **Inline directives** in the spoken stream; element IDs (`to="e17"`) primary, pixel coordinates fallback | Scroll-proof and model-agnostic |
| Actions + consent | Inline `<task start_url="…">goal</task>` → **consent in an extension popup window** (`isTrusted` + arming delay) → the **tab agent** acts in the user's own tab. The sites come from the current tab's registrable domain, never the model; cross-site requests always ask and can't be "Always" | In-page consent can be clickjacked; page text can prompt-inject a model into asking for another site's session |
| Model-agnostic core | **Capability layer**: typed interfaces, a provider **catalog** (kind `paid`/`open`, source `api`/`ollama`/`huggingface`), **profiles** (`local`/`cloud`/`hybrid`/`fake`) × hardware tiers, **atomic per-profile overrides**, **fallback chains with health checks** (fall back only before the first delta/byte), typed per-adapter options (`extra='forbid'`) | Swap any model per task; a test enforces "≥ 1 paid + ≥ 1 open provider per capability" |
| Chat contract | `stream()` yields `TextDelta` and `Finish(stop_reason, refusal_category, usage, native_turn)`; `ModelInfo` says how the model points (`coord_space`), which prompt it gets and how history is replayed (`verbatim` for Claude: append-only, page context kept in the turns that carried it, native turns replayed; `compact` for local models: brief text turns, page context only in the newest); epoch summaries trim both | Preserved thinking breaks if earlier turns are edited; small context windows can't hold old screenshots; refusals and usage must be visible |
| Ollama usage | REST over `httpx`; `think`/`keep_alive` are top-level request fields; **runner options (`num_ctx`, `num_batch`, `num_gpu`, `num_thread`) defined once per model** and shared by every role; brain warmed at startup; one active turn per session | Different runner options make Ollama reload the model; misplaced keys are silently ignored |
| Paid LLM | `claude-opus-5-5` via `anthropic` 2.x: streaming, `output_config.effort` (low for voice), prompt caching, `fallbacks:"default"`, never sampling params | Thinking is always on, so effort is the latency knob |
| Tab agent | The backend decides, the extension acts. `automation/tab_agent.py` loops: observe → ask the agent model for **one JSON action** (validated with pydantic, never a tool call) → gate → `agent.command`. The extension's executor performs it through `chrome.debugger` (CDP `Input` events, so the page sees trusted input) after fixed rules | No second browser, no copied cookies, and the user's real login works; a JSON answer works with every model, including ones that stopped calling tools (Opus 5.5) |
| Backend hardening | `TrustedHostMiddleware` (DNS rebinding); minimal `/v1/info`; capability details only in the authenticated `welcome`; redaction filter on root + uvicorn log handlers; one **`CLICKY_HOME`** for `.env`, `clicky.toml` and the token | Hermetic tests; one token regardless of the working directory |
| Tooling | WXT 0.21.5 + Svelte 5 + TypeScript ~6.0, Vite, web-ext (persistent dev profile), npm | First-class MV3 entrypoints |
| Protocol | Pydantic v2 discriminated unions → committed `protocol.schema.json` → `json-schema-to-typescript` → `protocol.gen.ts` (drift gate in both test suites) | Backend and extension can't drift |

## Backend internals

- **Configuration** (`clicky/config.py`). Resolution order, highest first: init kwargs > `CLICKY_*` environment >
  `CLICKY_HOME/.env` > `CLICKY_HOME/clicky.toml`. `profiles` and `ollama` come only from `clicky.toml`, so an
  environment variable can never half-merge a provider choice. `CLICKY_HOME` defaults to `backend/` when running from
  source, else `%LOCALAPPDATA%\ClickyTabs`.
- **App factory** (`clicky/main.py`). The lifespan configures redacting logs, resolves the token (created once
  under `CLICKY_HOME/.clicky/auth_token`), builds health-checked capability chains, and warms the brain model in the
  background. `clicky serve` passes CLI flags to the factory through `CLICKY_HOST`, `CLICKY_PORT` and
  `CLICKY_PROFILE`, because uvicorn's `factory=True` calls `create_app()` without arguments.
- **Session** (`clicky/session/`). One reader task, one writer task and at most one turn task per connection.
  The turn task converts every exception into `error` + `turn.done`. Provider streams are consumed with
  `contextlib.aclosing()`, so `turn.cancel` closes the upstream HTTP request immediately.
- **Capability layer** (`clicky/capabilities/`). `kinds.py` holds import-free enums; `base.py` the
  Protocols (`ChatModel`, `STTEngine`, `TTSEngine`, `Embedder`, `AgentLLM`); `catalog.py` one row per provider, read
  without importing heavy dependencies. See [MODELS.md](MODELS.md).

## Companion UI and overlay

The companion has two homes: the content script on websites, and ClickyTabs' own new tab page (content scripts
can't run on new tab pages). Both mount `components/Companion.svelte` through `lib/companion-mount.ts` (the
controller, the scene stage, the task tracker and the handler for the worker's messages), in one closed shadow
root (`<clickytabs-ui>`; WXT's `createShadowRootUi` on websites, the same element made by hand on the new tab page):

```
<clickytabs-ui>  :host { all: initial !important }  (beats the page's !important rules on the host)
 └ div.cc-layer  popover="manual", full viewport, pointer-events: none
    ├ canvas.cc-overlay   OverlayRenderer: flights, marks, arrows, paths, spots, labels
    ├ div.cc-bubble       caption while the HUD is closed
    ├ div.cc-hud-anchor   Hud.svelte (beside the orb when docked, bottom-right when following)
    ├ div.cc-orb-anchor   translate3d from a Svelte Spring; button > Orb.svelte (the bubble)
    ├ div.cc-model        ModelFloat.svelte: the kit frame (a sandbox iframe for models), always mounted
    ├ div.cc-notes        NoteBoard.svelte: the sticky notes
    └ ScenePanel / AgentTracker, while open
```

Every direct child of the layer turns invisible during screenshot capture (one global rule, so child components'
roots match too).

- **The bubble.** `Orb.svelte` draws a soap bubble with CSS only: a nearly clear film that blurs the page behind it, an
  iridescent rim (a turning conic gradient masked to the outer ring) that carries the colour on any page, two
  highlights and a slow wobble. States change the rim's speed, the glow and the halo; acting adds an orbiting dot.
  `scripts/gen-icons.mjs` draws the same bubble for the toolbar icons.
- **The new tab page** (`entrypoints/newtab/`) is a search box (`chrome.search`, the user's own search engine) plus
  the companion. It is an extension page, so `tabs.sendMessage` doesn't reach it and it must not listen to
  `runtime.onMessage` (it would also receive requests other pages send to the worker): it keeps a
  `companion-page` port open instead, and the worker's `toTab` sends that tab's messages through it
  (`lib/page-port.ts`). The port is accepted only from `newtab.html` in a tab, and reopened while the page is on
  screen when Chrome stops the worker. Push-to-talk keys are watched by the page itself (`lib/hotkeys.ts`, shared
  with the hotkeys content script); since Chrome keeps the keyboard in the address bar until the page is clicked,
  pressing and holding the bubble also talks there. Turns asked there carry the page's DOM but no screenshot (Chrome
  doesn't let an extension capture `chrome://newtab/`, and the DOM already says everything on it). The `newTabPage`
  setting hands new tabs back to Chrome's own page (`chrome://new-tab-page/`).
- **Top layer.** The layer is a manual popover, re-shown after every page `toggle` event (dialogs, popovers) and
  `fullscreenchange`, so it stays above things the page opens later. Re-showing restores focus to the HUD input.
  Ancestor transforms and filters can't touch it.
- **Isolation.** The closed root keeps page selectors out; WXT's `:host{all:initial !important}` resets inherited
  styles and wins over page `!important` rules aimed at the host. Inline positions are set through CSSOM (`style:`
  directives), never `style="…"` strings. Keys are isolated by WXT; pointer and mouse events stop at the shadow root,
  so the page's "click outside" handlers don't fire on the orb.
- **Trusted Types.** `lib/trusted-types-guard.ts` is the content script's first import. Svelte creates a policy
  (`svelte-trusted-html`) when it loads; on pages that allow-list policy names that throws. The guard probes once and,
  if policies are forbidden, hides `trustedTypes` from the extension's isolated world only (sink enforcement doesn't
  apply there; the page's own factory is untouched).
- **Controller** (`lib/companion-controller.ts`). Owns the page side of a turn: `turn.text` → the worker starts a
  turn tagged with the tab and routes its events back (`turn.event`); deltas become captions, `visual.directive`
  events go to the directive applier, `turn.done` ends it. One turn per tab (a new question replaces the old one);
  Stop sends `turn.stop`. The store keeps the worker-owned orb state (`listening`) separate from the page's own
  activity, and the worker's state wins while active.
- **Directives** (`lib/overlay/directives.ts`). Element refs are registry ids (`e17`; the page's set-of-marks fills the
  registry), or `x,y` screenshot pixels mapped back to the page by `mapPoint`. Points smooth-scroll off-screen targets into
  view first. `scheduler.ts` turns `at_char` offsets into delays (`start + duration × at_char/len`, or exact character
  times from TTS alignment).
- **Renderer** (`lib/overlay/renderer.ts`). One canvas; a rAF loop runs only while shapes exist and re-reads every
  target rect each frame (scroll, resize and layout changes are tracked for free). Text containers are measured by
  the box of their text (a `Range`), so a block heading isn't circled across the whole page. Marks last 14 s, landing
  spots 4.5 s; label pills step clear of each other.
- **Debug probe.** `debug.state` reports the orb's rect, what a click at its center would hit (`orb`, `companion`,
  `page`), whether the layer is in the top layer and the canvas size. The shadow root is closed, so e2e tests rely on
  it plus screenshot pixel checks.

## Page context

A HUD turn carries what the brain needs to answer about the page:

```mermaid
sequenceDiagram
  participant CS as Content script (top frame)
  participant SW as Service worker
  participant BE as Backend
  CS->>SW: turn.text
  Note over SW: budget = welcome.page_budget
  SW->>CS: context.snapshot {budget, hideUi}
  Note over CS: hide the companion, show the sentinel<br/>marks e1..eN (registry reset), visible text,<br/>selection, field boxes
  CS->>SW: snapshot (after two frames + 60 ms)
  Note over SW: captureVisibleTab (at most 2 per second)<br/>sentinel present? else retry, or DOM only<br/>scale to the budget, mask fields,<br/>map boxes from CSS px to image px
  SW->>CS: context.restore {image size}
  Note over CS: show the companion again, keep the<br/>capture geometry for x,y directives
  SW->>BE: turn.start {text, page}
  Note over BE: page_message(): screenshot (vision models)<br/>+ the fenced page_context block
```

- **Budget.** `brain/budget.py` picks `COMPACT` (local models) or `FULL` (API models) and turns the screenshot off for
  models without vision. Worst-case pages stay under 3k / 8k text tokens (tested).
- **Marks.** Candidates come from native queries per priority group (headings, controls, links, media, landmarks)
  over the document and every open shadow root; images and controls inside a link or button belong to it. Then, in
  priority order until the budget is full: `checkVisibility` and a hit test at the visible centre (covered elements
  drop out). Hit tests are time-boxed (8 ms); the text walk too (6 ms). Ids follow reading order.
- **Names.** ARIA (`aria-labelledby`, `aria-label`), then labels / placeholder for fields (never their values), alt
  text for images, visible text otherwise, and the contained image or icon label for image-only links and buttons.
- **Coordinates.** Boxes are clipped to the viewport and scaled by `image width / CSS viewport width`, independent of
  devicePixelRatio and zoom. `imageToPage` maps the brain's pixels back at the capture's scroll position.
- **The brain's message.** `brain/context.py` renders URL, title, viewport, screenshot size, selection, one line per
  mark (`e2 button "Add to cart" (disabled) [16,91,120,32]`) and the visible text inside `<page_context>…</page_context>`,
  with anything that could close the fence defanged, followed by a note that the block is untrusted data. How earlier
  turns' page context is replayed depends on the model (see [Brain](#brain)).

## Voice turn

```mermaid
sequenceDiagram
  actor U as You
  participant TAB as Tab
  participant SW as Service worker
  participant OD as Offscreen document
  participant BE as Backend
  U->>SW: hold Right Ctrl
  SW->>OD: stop playback (barge-in), rec.start
  SW->>TAB: listening, capture the page context
  Note over BE: speech models re-warm in the background
  SW->>BE: turn.start {mode: voice, page}
  Note over BE: the brain prefills its request up to the question<br/>(history, page context, screenshot)
  OD-->>SW: 100 ms webm slices
  SW->>BE: audio.chunk (buffered until turn.start is out)
  U->>SW: release the key
  SW->>OD: rec.stop
  OD-->>SW: last slice, rec.done
  SW->>BE: audio.end
  Note over BE: STT (silence: no call) → transcript.final<br/>brain (+ page) → deltas → segmenter → TTS
  BE->>SW: speech.segment, speech.audio (PCM16, streamed),<br/>speech.segment.end {duration, char times}
  SW->>OD: play, in order
  OD-->>SW: started {inMs}
  SW->>TAB: captions + directives on the audio clock
  SW->>BE: playback.event
  BE->>SW: turn.done
  Note over TAB: the answer ends once every<br/>announced sentence has started playing
```

- **Ordering.** Every command to the offscreen document goes through one queue (a quick tap's `rec.stop` cannot
  overtake its `rec.start`; audio chunks keep their order); the recorder emits `rec.done` only after its last slice.
- **Streaming speech.** Every TTS adapter yields PCM16, so the first sentence plays while it is still being
  synthesised. The player starts a sentence once `buffered ≥ total × (1 - arrival rate) + 200 ms` (gapless; a slow
  synthesiser makes it start later instead of stuttering) and the next one exactly where it ends.
- **Captions and pointers follow the audio.** Text deltas only fill a fallback; the caption reveals each sentence word
  by word from its `started` event (`inMs` ahead), and directives fire at `start + duration × at_char / len` (exact
  character times when the TTS reports alignment). A turn ends when playback is idle and `turn.done` has arrived.
- **Fallbacks.** STT replays the buffered recording to the next healthy member; TTS falls back only before a
  sentence's first audio; if TTS fails mid-answer the captions carry on silently (`tts_unavailable`).
- **Prefill while listening.** Everything in the brain request before the question - system prompt, history, page
  context, screenshot - is known when `turn.start` arrives, so the turn sends it to the brain at once (`prefill`).
  Ollama evaluates it into its KV cache and Claude writes it to the prompt cache, so after the transcript the brain
  only reads the question. The real request waits for a prefill still running: the prefill is reading what the
  request needs anyway, a second request would take another model slot and could not read the cache yet, and models
  that resume only from checkpoints (qwen3.5 and other hybrid models on Ollama) would have to re-read everything. The
  wait is capped at 60 s against a hung prefill. Skipped without a page, or while an epoch summary is being written; a
  failed prefill only costs the speed-up. Ollama models that can't resume a stored prompt at all (lfm: a sliding
  window on top of hybrid memory) don't prefill, since the answer would wait for the reading and then re-read
  everything; the `prefill` brain option overrides that.
- **Latency.** `turn.done.metrics` carries `stt_ms`, `brain_first_token_ms`, `first_audio_ms` and `total_ms` from key
  release, plus `prefill_ms` (how long the prefill took) and `prefill_wait_ms` (how long the request waited for it);
  the SW records release → audible (`debug.voice`). Measured numbers are in [MODELS.md](MODELS.md#measured-results).

### Realtime voice (experimental)

With **Voice engine: Realtime** on the options page, one speech-to-speech model hears the question and speaks the
answer, instead of STT, the brain and TTS one after another (`session/realtime_turn.py`, engines in
`capabilities/realtime/`). The worker uses it only when the setting is on and the backend reports a healthy
`realtime` capability; otherwise the turn is a pipeline turn.

- **Audio in.** The offscreen recorder runs an AudioWorklet (`public/pcm-worklet.js`) on a 24 kHz `AudioContext` and
  sends 40 ms PCM16 frames as `audio.chunk` with mime `audio/pcm;rate=24000` (resampled in the document when Chrome
  won't run the microphone at 24 kHz). `turn.start` carries `voice_engine: "realtime"`, and the worker tells the tab
  first (`voice.engine`), so directives that arrive before the voice are held.
- **A turn.** At `turn.start` the backend opens a session with the realtime prompt (`brain/prompts/realtime.md`), the
  last six exchanges, and tools; sends the page (`render_page_brief`: the same fenced, defanged block without
  coordinates, which a voice model would read aloud) and the screenshot for engines with vision; streams the frames;
  and at `audio.end` commits and asks for the reply. The transcript arrives afterwards and is recorded in the history
  like a pipeline turn's.
- **Visuals are tool calls.** A speech model can't hide tags in its voice, so it calls `point`, `note`,
  `show_model`, `part` and `start_task`. Each call goes through the same `DirectiveValidator` as a written tag and
  becomes a `visual.directive`; the model gets "ok" or why it was refused. LFM3-Omni calls tools reliably only in a
  text-only response, so for it the reply is two responses: tool calls in text, then the spoken answer with tools off.
- **Output.** One streaming segment: `speech.segment {streaming: true, text: ""}` at the first audio, then
  `speech.text` deltas and `speech.audio` as they arrive, then `speech.segment.end`. The player starts it once
  250 ms is buffered and reports its lead (audio scheduled but not yet heard) as `play.lead`; the tab delays captions
  and directives by that lead, so they keep pace with the voice.
- **Fallback.** If the engine can't be opened, or audio arrives in another format, the pipeline answers from the
  audio received so far (wrapped as WAV). Metrics: `first_audio_ms`, `total_ms`, `realtime_fallback`.

**Text turns** skip STT and TTS: the popup's debug text box and the HUD's text box send `turn.start {mode: "text"}`
and render `assistant.text.delta` events as captions; their directives arrive as `visual.directive` events and apply
at once.

## Brain

```mermaid
flowchart LR
  turn["Turn"] --> req["request_for(model)<br/>system prompt: full or compact<br/>+ the model's coordinate rule"]
  req --> hist["messages_for(model)<br/>summary + this epoch's exchanges<br/>(verbatim or brief) + newest turn with the page"]
  hist --> stream["stream_chat<br/>falls back only before the first delta"]
  stream --> parser["ReplyParser<br/>chunk-safe tag parser + validator<br/>(ids of the newest page, coords → screenshot px)"]
  parser -->|"speech text"| speech["assistant.text.delta<br/>sentence segmenter"]
  parser -->|"pointing tags"| dir["directives at character offsets"]
  parser -->|"scene / task blocks"| blocks["SceneRequest / TaskRequest"]
  stream --> rec["record the exchange<br/>raw reply + native turn"]
  rec -->|"epoch over its limit"| sum["summarizer, in the background"]
```

- **Conversations** (`brain/history.py`). One per browser session, stored in the backend's `ConversationStore` (32,
  most recent) and resumed by id: the extension keeps it in `chrome.storage.session` and sends it in `hello`, so a
  reconnect or a service-worker restart continues the conversation; the popup's "New conversation" sends
  `conversation.reset`. A conversation idle for 20 minutes starts afresh. A backend restart forgets them.
- **Replay per model.** Claude (`verbatim`) gets every earlier user turn byte-identical to what was sent - screenshot
  and page block included - and its own native assistant turns with their thinking blocks; nothing earlier is ever
  edited, so its prompt cache and preserved thinking hold. Local models (`compact`) get earlier turns as
  `(earlier turn, on the page "…")\nUser: …` plus the reply, and the page only in the newest turn, which keeps the
  request inside a small context window and the prefix stable for Ollama's KV cache. Native turns are replayed only
  to the provider that produced them.
- **Epochs.** When an epoch passes its limit (Claude 12 exchanges / ~64k tokens; local 6 / ~2.5k), the summarizer
  capability condenses it in the background; the next turn waits up to 3 s for it and then starts the new epoch from
  the summary alone (nothing older is replayed). Exchanges recorded meanwhile survive as text. A failing summarizer
  falls back to the tail of the transcript.
- **What is recorded.** Answers (with their native turn) and replies cut off by barge-in or a failure (as plain text,
  so the history matches what the user heard). Refusals and errors are not recorded.
- **Directive timing in voice turns.** A directive is marked in the sentence segmenter where it was written; the
  sentence carries it (`speech.segment.directives`, `at_char` inside that sentence). Tags after the last word attach to
  the last sentence if its header hasn't gone out, else fire at once; with no voice (TTS failed) they fire at once.
- **Missing words.** When a model writes a tag *instead of* the thing's name ("Click <point label="Close"/>."), the
  reply parser speaks the label (it holds ~24 characters after a labelled tag to decide).
- **Pre-warm.** At startup the brain's system prompt is pre-filled (Ollama: evaluated into the KV cache; Claude:
  written to the prompt cache with a `max_tokens: 0` request). A voice turn with page context then prefills the whole
  request up to the question (see [Voice turn](#voice-turn)); without page context, push-to-talk re-warms Claude's
  system-prompt cache when no request touched it for 4.5 minutes. Ollama is never re-warmed with the system prompt
  alone on push-to-talk (that would replace the conversation's cached prefix).

## Directive grammar

Directives are plain-text tags embedded in the model's spoken stream. Any model can emit them; the parser is
chunk-safe and directives are never spoken. The system prompts (`brain/prompts/full.md`, `compact.md`) teach them;
compact (small local models) teaches only `point`, `mark`, `note`, `w`, `show` and `part`, with few-shot examples.

| Tag | Meaning |
|---|---|
| `<point to="e17" label="Add to cart"/>` | Fly the pointer to element mark `e17` |
| `<point x="812" y="430" label="peak"/>` | Point at screenshot pixel coordinates (converted per the model's coordinate convention) |
| `<mark to="e17" style="circle\|box\|underline\|glow"/>` | Highlight an element |
| `<arrow from="e3" to="e17"/>` | Arrow between elements (wire fields `source` / `target`) |
| `<path points="x,y …"/>` | Freehand path in screenshot pixels |
| `<scroll to="e42"/>` | Scroll an element into view |
| `<clear/>` | Remove all annotations |
| `<note title="Chain rule" near="e17"/>` | Start a sticky note (beside `e17` if given); it becomes the current note |
| `<w>text</w>`, `<w as="title\|math">…</w>` | Write one line on the current note (math: a small TeX subset); with no note open, one starts |
| `<row>A \| B</row>` | A table row; consecutive rows form a table, the first is the header |
| `<flow>Guess -> Check -> Adjust</flow>` | Boxes joined by arrows |
| `<erase/>` | Remove every note and model |
| `<show model="jet-engine"/>` | Show a prefab or a library model; an unknown name becomes a build |
| `<part name="fan"/>`, `<step name="power"/>` | Light up and label a part of the current model; switch it to a stage |
| `<build title="…">brief</build>` | Ask the codegen model to describe a model as kit parts (see below); a title the library knows shows that model instead |
| `<scene kind="three\|canvas\|svg\|html" title="…">brief</scene>` | Ask the codegen model for a scene (see below) |
| `<task start_url="…">goal</task>` | Propose a browser task (consent required) |

Small local models get a compact prompt with few-shot examples. The wire form of each directive is in
[PROTOCOL.md](PROTOCOL.md#directives).

- **Line tags** (`w`, `row`, `flow`) are forgiving: a line ends at its closing tag, a newline, the next known tag,
  300 characters or the end of the reply, so a forgotten `</w>` never swallows the rest of the answer. Their content
  is never spoken.
- **Parts light up by themselves.** While a prefab or library model shows, a part the speech names (its label, its name, a
  synonym from the catalog, or a plural) gets a `part` directive right before the word, tag or no tag: small models
  rarely write `<part>` tags. The parser holds back the last unfinished word (and the first words of a multi-word part
  name) until the next text, so a name split across streamed chunks is still found. Vague words ("cell", "body",
  "core") never count.
- **3D is never code.** `<scene kind="three">` becomes a build, and the prompts send physical things to models or
  builds, so model-written code only draws 2D scenes.
- **Limits per family**: 8 pointer tags, 30 note directives, 12 model directives per reply. Note and model tags work
  without page context (only `near` needs a page).
- **No server-side visual state.** One conversation spans every tab, but notes and models belong to one tab, so each
  turn reads what is showing from its page context (`notes`, `model`; the newest note is the current one) and names
  new ones after the turn (`{turn}-n1`, `{turn}-m1`).

## Notes and models

Notes and models are drawn by the extension's own renderers from data: no model writes code for them, so they
appear the moment the voice reaches their tag and look the same every time.

- **Notes** (`lib/notes/`, `components/Note.svelte`, `NoteBoard.svelte`, in the companion's shadow root): paper made
  with CSS gradients, a handwriting font stack (no font file, so no page CSP issue), colors cycling yellow, blue,
  green, pink. Each line is revealed left to right (about 28 ms per character, at most 1.2 s), after the line before
  it finishes, so a burst of lines (a typed turn) still writes out. Formulas go through `texlite.ts` (a TeX subset to
  MathML, built with `createElementNS`); flows are boxes with hand-drawn arrows (`rough.ts`, seeded). `layout.ts`
  places a note in a column from the right edge, clear of the bubble, the panel and the model; when nothing fits, the
  oldest unpinned note goes. Drag, pin and close on hover; Esc closes the newest.
- **Models** (`lib/kit/`): `catalog.gen.ts` (generated from `backend/src/clicky/kit/catalog.py` through
  `backend/kit.catalog.json`) lists the prefabs with their parts and stages; `prefabs/*.ts` builds each from three.js
  geometry (a unit test checks they match the catalog). `<show>` sends `kit.show` to the **kit frame**: one sandboxed
  `scene.html` frame per tab, created at the first use of the companion and never moved in the DOM (moving an iframe
  reloads it). Its Worker (`lib/scene/worker.ts`, init kind `kit`, running `lib/kit/runtime.ts`) is long-lived:
  shaders are compiled at start, so a model draws within a frame or two (measured: ~0.2-0.35 s for the first model in
  a tab, ~20 ms after). `<part>` lights the part up, fades the rest and numbers its label; labels are DOM chips in the
  sandbox page, placed from points the Worker projects (`labels.ts`). `ModelFloat.svelte` frames it right of center
  with no background; the page stays clickable through it.
- **The library** (`backend/src/clicky/kit/library/`, one JSON file per model, 245 everyday things): ready-made
  models kept as kit parts, written by hand and checked by rendering ([LIBRARY.md](LIBRARY.md)). `find_model` looks
  a name up among prefabs and library models (case, punctuation, a leading article and a plural don't matter, and
  "old tungsten light bulb" finds the light bulb). On a match `<show>` or `<build>` becomes a `model` directive
  that carries the parts, timed like any tag. The kit assembles them in one frame, and the labelled parts light up
  as they are named. Local and cloud brains get the same model, instantly and offline, so only rarer things are
  built.
- **Builds** (`brain/builds.py`): a model neither the prefabs nor the library has is described by the codegen chain as JSON lines, one kit
  part each (a shape, a size, a position, a material, an optional label and motion; `prompts/build_*.md`). Each line
  is validated and clamped as a `PartSpec` and sent at once as `model.part`, so the model assembles while the voice
  talks; `model.done` / `model.failed` close it. Invalid lines are skipped and counted; no valid part is a failure.
  When it is done, the parts the codegen model labelled get numbered labels (at most 10), like a labelled diagram.
- **Not in screenshots.** Notes and the model hide with the rest of the companion during capture; the next turn's
  page context lists them instead, so "add the product rule" writes on the same note.

## Scenes

```mermaid
flowchart TD
  reply["Brain reply with a scene block<br/>(kind, title, brief), never spoken"] --> mgr["SceneManager, one per session<br/>scene.building: the stage opens"]
  mgr --> codegen["codegen capability<br/>codegen prompt + kind, title, brief, what the user said<br/>(+ the code on screen, so follow-ups edit it)"]
  codegen --> render["scene.render {code, attempt}"]
  render --> host["service worker → content script<br/>StageController → SceneHost (MessagePort)"]
  host --> sandbox{"sandbox page scene.html<br/>opaque origin, connect-src 'none'"}
  sandbox -->|"three / canvas"| worker["blob: Worker on an OffscreenCanvas<br/>three.js inside, heartbeats watched"]
  sandbox -->|"svg / html"| sanitize["allowlist sanitizer<br/>adopted into the page"]
  worker --> result{"scene.result"}
  sanitize --> result
  result -->|"ok"| shown["shown on the stage"]
  result -->|"error, first attempt"| repair["one repair turn:<br/>code + error back to codegen"]
  repair -->|"attempt 2"| render
  result -->|"still failing"| failed["scene.failed"]
```

- **Why a separate codegen model.** The brain writes a brief, never code: its prompt stays short and cacheable, its
  effort stays low for the voice, and the speech isn't held up behind a long code block. The codegen capability has
  its own chain (cloud: `claude-opus-5-5` at effort low; local: the brain's own `qwen3.5:4b`, so no reload) and
  prompt variant (full for API and big models, compact with three short examples for small ones).
- **Runtime API.** three: `THREE`, `scene` (transparent background, hemisphere + key light), `camera` (fov 50 at
  6,4,8), `renderer`, `controls` (OrbitControls with damping, driven through an element proxy), `onFrame(dt, t)`,
  `addLabel(text, position)` (camera-facing sprite), `width`, `height`. canvas: `canvas`, `g` (2D context in CSS
  pixels), `onFrame`, `pointer`, `width`, `height` (a fixed logical size; stage resizes scale it). Every name is also
  on `ctx`.
- **Web-page habits** (`lib/scene/compat.ts`; small models write scenes like pages). The code runs in an inner async
  function, so `const g = canvas.getContext('2d')` or `const scene = new THREE.Scene()` shadows the API instead of
  failing; a SyntaxError is retried once with fences, curly quotes and prose cleaned up; a never-called `run()` /
  `main()` / `init()` is called; `window` and `document` are inert stand-ins (sizes, resize/load events, canvases);
  `THREE.WebGLRenderer` returns the runtime's renderer, a Scene or camera the code makes itself is adopted when the
  provided one stays empty, and missing addons (`TextGeometry`, loaders) fail with a hint (`use addLabel`). For 2D
  scenes `ctx` also works as the drawing context.
- **What "rendered" means.** The code finished within 10 s, 20 frames ran without an error, and something visible was
  drawn: three counts meshes/lines/points and reads back the frame (objects all outside the camera fail as blank);
  canvas checks for painted pixels; svg/html check for a non-empty box. Errors carry the line inside the scene code
  (`TypeError: cube.spin is not a function (line 4: cube.spin();)`), which is what the repair prompt gets.
- **Containment.** The Worker has no DOM, so scene code can't navigate the sandbox frame or draw outside its canvas;
  the inherited CSP blocks fetch, XHR and WebSockets. A Worker that stops sending heartbeats for 4 s while visible
  (an endless loop) is terminated. Runtime messages carry a random token the scene code never sees, so it can't
  report its own success. svg/html markup is allowlisted: no scripts, handlers, links, forms, frames, meta/base,
  foreignObject or outside references (fragment `#id` references and `data:` images stay).
- **Stage.** `ScenePanel.svelte`: a paper card in front of the page (scenes are drawn in dark ink on it, as the
  codegen prompts say), with the title and a status line; drag the header to move it, the corner to resize, pin it to the side, close it (Esc). Closing it while
  a scene is still being written turns that scene down (no repair). It hides with the rest of the companion during
  screenshot capture; the next turn's page context names the open scene instead.
- **One job per session.** A new scene replaces the one being built; "New conversation" cancels it. The code of the
  last 8 shown scenes is kept for follow-up edits.

## Browser tasks

The companion acts in the user's own tab, signed in as the user. The backend decides each step; the extension performs
it with real input events through Chrome's debugger.

```mermaid
sequenceDiagram
  participant B as Brain
  participant TM as TaskManager and tab agent (backend)
  participant SW as Service worker (task hub, executor)
  participant C as Consent window
  participant P as Task tab
  participant T as Tracker (tab)
  B->>TM: task block: goal (+ start URL)
  TM->>SW: consent.request
  Note over SW: sites from the real tab URL (tldts)<br/>not a website? new tab at the start URL, or refused at once
  alt an "Always" grant covers it
    Note over SW: allowed without asking (the tracker says so)
  else otherwise
    SW->>C: goal word for word, sites
    C-->>SW: allow once, always, or no (buttons arm after 1.5 s)
  end
  SW->>TM: consent.response (sites, tab URL, tab id)
  SW->>P: attach chrome.debugger, add to the ClickyTabs tab group
  SW-->>T: task.started
  loop one action per step
    TM->>SW: agent.command observe
    SW-->>TM: agent.result (page, focus, tabs)
    Note over TM: agent model answers one JSON action<br/>the gate checks it
    TM->>SW: agent.command (click, type, ...)
    SW->>P: CDP Input events, after the executor's rules
    SW-->>T: task.step (what it did, thumbnail)
  end
  TM-->>T: task.confirm.request before irreversible steps
  T-->>TM: approve or decline
  TM-->>T: task.done (summary, last URL)
```

- **Who decides what.** The model writes the goal and, at most, a start URL. Everything that grants access is
  decided outside it: the extension works out the sites from the tab Chrome reports, the user approves them in a
  window the page can't reach, and the executor refuses to navigate, open or observe anything off those sites. A tab
  that isn't a website (the new tab page, `chrome://`) gets a new tab at the start URL after consent; without a start
  URL the task is refused at once and the user hears "Tell me which website to do that on".
- **The loop** (`automation/tab_agent.py`, at most 30 steps and 15 minutes per task). The agent observes the page
  (`agent.command {op: observe}`, answered by `agent.result`), asks the agent model for ONE action
  (`automation/actions.py`: click, type, key, scroll, select, hover, navigate, back, open_tab, switch_tab, wait,
  ask_user, done, each with a short "why" the tracker shows), checks it and sends it. The model sees the goal, its last
  6 steps as one line each and the newest page, fenced as untrusted data like every page; the screenshot only for
  vision models.
- **Agent model.** The `agent_llm` capability is a plain chat chain with the brain's providers and options (cloud:
  `claude-opus-5-5`, effort low; local: the brain's Ollama model, so the small tiers don't reload it). The model never
  calls tools: it answers with JSON that the backend validates (Claude structured outputs, Ollama `format`,
  OpenAI-compatible `response_format`), and a bad answer goes back to the model at most twice.
- **Asking first, enforced.** The gate (`automation/gate.py`) runs in the backend, whatever the model does. It asks in
  the tracker (`task.confirm.request`) before a click whose element name reads as irreversible (place order, pay, buy,
  send, delete, book, subscribe ...) and before Enter in a field whose form's submit button reads that way, or in a
  message box. Typing with Enter is split: type first, then judge Enter on the field it landed in. An approved
  `ask_user` from the agent covers the next gated step once, and a click into an embedded frame is asked about first.
  Questions wait up to 2 minutes; no answer is "no". Stop works at any time, including while the consent window is open.
- **The executor** (`extension/src/lib/agent/`: `executor.ts`, `debugger.ts`, `rules.ts`, `page.ts`, `group.ts`)
  attaches `chrome.debugger` (protocol 1.3) to the task tab (http(s) only) and sends CDP `Input.dispatchMouseEvent`,
  `Input.insertText` and `Input.dispatchKeyEvent`. Before a click it locates the element in the content script, scrolls
  it into view and checks its name still matches what the agent saw (`target_changed`; a ref from an older observation
  is `stale_ref`); the companion's pointer flies to it. After each action it waits for the page to settle (load, then
  400 ms without DOM changes, at most 3 s) and observes again. Each agent observation has its own element registry,
  separate from the one brain turns use. JavaScript dialogs are reported and left to the user (the agent waits up to
  60 s). Screenshots of a task tab come from `Page.captureScreenshot`.
- **Eight rules**, in `rules.ts` and unit-tested, whatever the model asks: (1) navigate and open tabs only to http(s)
  URLs on approved sites (`site_not_allowed`, host only); (2) never observe an unapproved site (`left_approved_sites`,
  host only, no content); (3) act only on task tabs and close only tabs the task opened; (4) no input while a question
  or site request is pending; (5) never click the companion's own UI or send keys while focus is in it; (6) no click
  into a frame unless the user approved it (`allow_frame`); (7) never type into password fields or operate file inputs;
  (8) only the CDP `Input` domain, `Page.captureScreenshot` and `Page` dialog events: never `Runtime.evaluate` with model
  text, nothing from `Network` or `Storage`, no cookies.
- **Site errors become a question.** When the agent hits a site that isn't approved, the backend sends
  `task.site.request`; the consent window opens in an "add a site" mode and answers with `task.site.response`. If the
  user says no after a redirect, the agent goes back.
- **State and the end.** The tab joins the "ClickyTabs" tab group (setting `groupTabs`, default on), the tracker shows
  each step, and a soft glow frames the viewport while the agent acts. Task state lives in `chrome.storage.session`,
  so the tracker survives navigation (each companion asks for it on mount with `task.sync`). Tabs a page opens itself
  join the task only on an approved site. Stop, closing Chrome's debugging bar or closing the last task tab sends
  `task.cancel`. The debugger is detached when the task ends, on Stop, when the socket to the backend is lost, and at
  service-worker start for anything left.
- **Narration** is the "why" the agent gives per step, not extra model calls. The result appears in the tracker; it is
  not spoken.
- **Cookies.** ClickyTabs never reads or exports them: the manifest has no `cookies` permission (the manifest check
  fails the build if it appears). The tab already has the user's login.

## Runtime configuration, recovery and packaging

- **Runtime configuration.** The options page asks the service worker for `config.get` / `config.set`, which it
  relays over the socket. `ConfigService` (session/config_service.py) answers with every capability's active provider,
  health and chain, the providers it could switch to (installed? key set?), local Ollama models and the TTS voices
  (`voices()` on Kokoro, OpenAI, ElevenLabs and the fake TTS). A change is validated against the catalog and the
  adapter's options model, applied by `Capabilities.reconfigure()` (unchanged chains keep their providers and loaded
  models; replaced providers close 10 minutes later, so a turn using them can finish), then saved to
  `.clicky/ui-settings.json` and pushed to every session (the page budget follows the brain). Only provider, model,
  voice, effort and speed can be set this way; `CLICKY_PROFILE` pins the profile.
- **Token rotation** takes effect on a running backend: `TokenStore` re-reads the token file when it changes, and a
  2 s watcher redacts the new token and closes every session with 4401.
- **Recovery from MV3 lifetimes.** The offscreen document holds a lifeline port to the worker. If the worker stops,
  the document drops the recording and playback and reconnects, which starts a new worker that reconnects to the
  backend and broadcasts `worker.started`: tabs end a turn in flight with a message and mark a running task stopped.
  If the document stops, the worker ends the voice turn it was recording or speaking. The 30 s alarm runs while
  connected too, so a stopped worker comes back without user action. `resilience.spec.ts` stops the worker and the
  document mid-turn.
- **Packaging.** `compose.yaml` builds and runs three services:
  - the backend image: python 3.12 slim, non-root, a `/data` volume;
  - Ollama, with no published port, on the CPU by default (`compose.gpu.yaml` adds the NVIDIA GPU);
  - a one-off Node build of the extension, copied to `extension/dist` for **Load unpacked**.

  The `remote` profile adds Caddy for TLS. The product name, ClickyTabs, lives in one constant (`src/lib/brand.ts`).

## Testing

- **The fake profile.** Every capability has a deterministic `fake` provider, so the backend runs with no models and
  no keys. The fake brain reacts to markers in the question or the page text (`[point]`, `[scene:svg|Title]`,
  `[task]`, `[page]`, `[history]`; see `capabilities/fake.py`), and the fake microphone always says the same sentence,
  so end-to-end tests can drive every feature deterministically.
- **Journeys.** `extension/tests/e2e/journeys.spec.ts` runs the three things ClickyTabs is for, by voice:
  - pairing on the welcome page, then a spoken question answered aloud with the pointer on the named element;
  - a spoken request that ends with a scene on the stage;
  - a spoken request that goes through consent, the scripted agent's steps and its question, to the result.

  Other specs cover a hostile fixture page (CSS resets, strict CSP, Trusted Types, dialogs, fullscreen), page
  context at several device pixel ratios, scenes, browser tasks, and recovery when Chrome stops the service worker or
  the offscreen document mid-turn (`resilience.spec.ts`). Opt-in specs run against real models and real sites.
- **CI.** `scripts/ci.ps1` runs every check in order: backend lint, tests, protocol schema and lock files; extension
  types, unit tests, build, manifest, store package and the Playwright suite. `.github/workflows/ci.yml` runs the
  same on Linux.
- **Latency timeline.** With the developer option on (options page), the HUD shows where the last answer's time went:
  - voice turns count from the key release, using the backend's `turn.done.metrics` (transcript, first words, audio
    sent, done) plus the moment the page heard the first audio;
  - typed turns count from Enter (first words, done).

  `lib/timeline.ts` builds it.

## Known limitations

- A page's modal `<dialog>` and element fullscreen make everything outside them inert, including the companion. It is
  re-promoted above both and keeps painting (overlay, captions, orb), but clicks don't reach the orb or the HUD.
  Push-to-talk keeps working (it's keyboard-driven). Re-parenting the host into the page's fullscreen element would
  lift this but risks breaking page frameworks; not done.
- Follow mode ignores the pointer by design; open the HUD from dock mode (switch in the popup, options or the HUD).
- The overlay draws on the top document only; elements inside cross-origin iframes can't be targeted (page context
  is top-frame only).
- The demo picks elements with simple heuristics (first visible heading, action, prose paragraph, image). It skips a
  step when nothing fits. The backend's voice says it (a `speak` turn: the TTS chain only) and each pointer lands as
  its words play; with no backend, or no voice, it plays silently with captions.
- The screenshot needs the turn's tab to be the visible tab of its window (`captureVisibleTab`); otherwise the turn
  goes DOM-only. During the capture (about 0.2 s) the companion blinks out and a 16 px colour square shows in the
  top-left corner.
- Page context covers the top document and open shadow roots; iframes (including same-origin ones) and closed shadow
  roots are not read.
- Conversations live in the backend's memory: restarting the backend forgets them (the extension then starts a new
  one under the same id).
- On a 4 GB GPU the brain runs mostly on the CPU, so spoken answers start ~7 s after the key is released (measured
  p50 with Kokoro TTS; 11.5 s with lfm3 TTS, whose speech is slower than real time while the brain decodes). Most
  of it was the brain's first token (~3.5 s after the transcript). Reading the page while the user speaks brings
  that to 1.0-1.7 s, but the brain runs mostly on the CPU there, so that reading competes with speech-to-text (7.7 s
  p50, 4.3 s on the turns where it finished first). Without a working GPU, reading a new page with a screenshot takes
  ~30 s, and the answer waits for it.
- In the cloud profile the default brain (`claude-opus-5-5`) answers in 5.2 s p50 from key release, with a long
  tail; `claude-haiku-5-5` gets 2.4 s (MODELS.md).
- Small local models point less reliably (15-18 of 20 eval pages) and sometimes say less than they point at.
- Browser tasks need a website tab: not on `chrome://` pages, IP addresses or `localhost` (no registrable domain). On
  the new tab page they need a start URL. One task per session at a time.
- Elements inside iframes aren't in the page context, so the agent asks before clicking into one and can't fill
  embedded forms.
- Chrome's "is debugging this browser" bar is visible while a task runs; closing it stops the task.
- A page the companion is turned off on can't be read by the agent, and the agent never types passwords: the user does.
- The task result is shown in the tracker, not spoken. Small local agent models are slower and less reliable (MODELS.md).
- Scenes take a while: the codegen model writes 100-200 lines (cloud ~20-40 s; local much longer, see MODELS.md).
  The stage shows the time spent. Scenes are only built for turns from a tab, not the popup's debug box.
- A scene still being written is lost when the extension's connection to the backend drops (service-worker or
  backend restart): the backend cancels a session's scene job with the session, and the stage says so at once.
- Scene code runs in the Worker with three.js and nothing else: no loaders, textures from files, fonts or models;
  labels are sprites drawn with the system font. Animation stops while the tab is hidden.
- Typed HUD questions are answered in text only; only push-to-talk answers are spoken.
- The microphone indicator shows while the key is held; Chrome may close the offscreen document after ~30 s of
  silence, which costs the next turn ~100 ms to reopen it.
- Content scripts don't run on `chrome://` pages, the Chrome Web Store or the PDF viewer (new tabs have ClickyTabs'
  own page with the companion, unless turned off in the options); the
  `toggle-listen` command still works there.
- MV3 can stop the service worker and the offscreen document at any time. A turn, recording or task in flight then
  ends with a message (it can't be resumed: the backend session closed with the worker's socket); the next one works. Without an offscreen document to wake it, a stopped worker comes back on the next message or within 30 s.
- Runtime switching covers the profile and one provider per capability (model, voice); fallback chains, hosts, base
  URLs and runner options are still edited in `clicky.toml`. Embeddings are not used yet.
