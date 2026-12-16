<p align="center">
  <img src="docs/assets/logo.svg" width="112" alt="">
</p>

<h1 align="center">ClickyTabs</h1>

<p align="center">
  <strong>A voice companion that lives in your Chrome tab.</strong><br>
  Hold a key and ask about the page you're on. It answers out loud and shows you what it means: it points, writes
  notes, builds 3D models and animations, and does things on the site while you watch.
</p>

<p align="center">
  <a href="https://github.com/cpohagwu/clickytabs/actions/workflows/ci.yml"><img src="https://github.com/cpohagwu/clickytabs/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/Chrome-MV3-4285F4?logo=googlechrome&logoColor=white" alt="Chrome extension, Manifest V3">
  <img src="https://img.shields.io/badge/python-3.12-3776AB?logo=python&logoColor=white" alt="Python 3.12">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#what-it-can-do">What it can do</a> ·
  <a href="docs/MODELS.md">Models</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src="docs/assets/demo/hero.gif" width="800" alt="Six moments with ClickyTabs: it points at GitHub's Code button, writes the chain rule on a sticky note, labels the parts of a 3D jet engine, animates the TCP handshake, filters GitHub issues in the user's own tab, and asks before placing an order">
</p>

It runs on your own machine. Use open models through [Ollama](https://ollama.com) with no API keys at all, plug in
Claude, Deepgram and ElevenLabs, or mix the two. Every model can be swapped.

ClickyTabs is inspired by [Clicky](https://github.com/farzaa/clicky), Farza's AI buddy that lives next to your cursor
on macOS. It's an independent implementation for Chrome, with its own architecture: an MV3 extension plus a
self-hosted Python backend.

## What it can do

The recordings below are real, unscripted answers from the `cloud` profile: Claude Opus 5.5 thinking, Deepgram
listening and ElevenLabs speaking. Long waits are sped up (each one is marked), and the consent window, which opens as
a small window of its own, is shown on top of the page.

### Ask about any page

> 🎙️ *"How do I download this project to my computer?"* on github.com/microsoft/vscode

Each question carries a screenshot and a map of the page's elements. The answer is spoken and captioned, and the
pointer lands on the thing the voice is talking about, here the green **Code** button.

![On the VS Code repository, ClickyTabs answers the spoken question while its pointer flies to the green Code button](docs/assets/demo/point.gif)

### It writes it down

> 🎙️ *"Can you explain the chain rule with a simple example?"* on Wikipedia

It writes on a sticky note in front of the page while it talks, line by line as the voice gets there: short lines,
formulas, small tables, and steps joined by arrows. It still points at the page too, here at the formula in the
article.

![On Wikipedia's Chain rule article, a yellow sticky note fills with a worked example while the answer is spoken](docs/assets/demo/note.gif)

### It shows how things work, in 3D

> 🎙️ *"How does a jet engine work?"* on Wikipedia

A 3D model floats beside the page at once, and each part lights up with a numbered label as the voice names it.
256 models are ready, in local and cloud mode alike: machines, appliances, vehicles, buildings, the body, cells and
molecules, animals and plants, weather, space and lab equipment ([docs/LIBRARY.md](docs/LIBRARY.md)). Anything else
is assembled from simple parts while it talks.

![A 3D jet engine floats over Wikipedia's Jet engine article; fan, compressor, combustion chamber, turbine, shaft and nozzle get numbered labels as the voice names them](docs/assets/demo/model.gif)

### It animates ideas

> 🎙️ *"Can you animate the TCP three-way handshake for me?"* on Wikipedia

A separate code model writes a canvas, SVG or HTML scene that runs in a sandbox, on a card in front of the page.
Writing it takes a little while (sped up here); follow-ups edit it ("make it slower"). Anything
physical is shown as a 3D model instead.

![While the answer is spoken, a scene card appears and animates the SYN, SYN-ACK and ACK messages between client and server](docs/assets/demo/scene.gif)

### It does things in your tab

> 🎙️ *"Find the open issues labelled good first issue for me."* on github.com/microsoft/vscode

A consent window shows the task word for word and the site it would work on. Once you allow it, the companion clicks
and types in your own tab, signed in as you, with its pointer showing where and a tracker listing each step. It never
leaves the sites you allowed.

![After the user allows the task, ClickyTabs opens the Issues tab and filters it to open good first issues, step by step](docs/assets/demo/task.gif)

### And asks before anything final

> 🎙️ *"Add the blue mug to my cart, then place the order."* on a demo shop ([backend/evals/shop](backend/evals/shop))

Before ordering, paying, sending, booking or deleting, it stops and asks. That check is code in the backend, not a
line in a prompt, so the model can't talk its way past it.

![In a demo shop, ClickyTabs adds the blue mug to the cart, asks "Place the order for the Blue Mug, total $12.00, as alice?", and places it after the user approves](docs/assets/demo/order.gif)

### And also

- **It keeps the conversation.** Follow-up questions continue where you left off, across tabs.
- **It's there from the first tab.** New tabs open ClickyTabs' own page: a search box (your usual search engine) and
  the companion, so you can ask before you've opened a site. One switch on the options page brings Chrome's back.
- **It fits your hardware.** From a 4 GB laptop GPU to a 24 GB card or a GPU server, with presets per hardware tier
  and per-capability overrides. See [docs/MODELS.md](docs/MODELS.md).
- **It can answer almost at once** with an experimental speech-to-speech engine: LFM3-Omni on llama.cpp starts
  speaking 0.7 s after you let go of the key on a 4 GB GPU, and OpenAI realtime does the same in the cloud. See
  [Realtime voice](docs/MODELS.md#realtime-voice-experimental).

## Get started with Claude Code

The fastest way to get it running is with [Claude Code](https://docs.anthropic.com/en/docs/claude-code). Paste this:

```
Hi Claude.

Clone https://github.com/cpohagwu/clickytabs.git into my current directory.

Then read AGENTS.md and docs/RUNNING.md. I want to run ClickyTabs on this machine with Docker.

Look at my hardware, recommend a profile and models for it (docs/MODELS.md), then help me start it with
docker compose, load the extension in Chrome and pair it. Walk me through it.
```

It reads the docs, checks your machine and walks you through the setup. Once it's running you can keep going: build
features, fix bugs, swap models.

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) (Docker Desktop on Windows and macOS) and Google Chrome 120+.
Docker builds everything else: the backend, its own Ollama and the extension.

**1. Clone and start it**

```bash
git clone https://github.com/cpohagwu/clickytabs.git
cd clickytabs
docker compose up -d --build
```

The first build takes a few minutes. It starts the backend on `127.0.0.1:8765` with its own Ollama, and writes the
Chrome extension to `extension/dist`.

**2. Get models, or use API keys**

- **Local models (no keys):** `docker compose exec backend clicky models pull --profile local` downloads the models
  for your hardware tier (several GB, once). With an NVIDIA GPU, start with the GPU file and set your tier first:
  see [GPU and models](#gpu-and-models) below.
- **Cloud:** create `backend/.env` from `backend/.env.example`, add your keys (Anthropic for the brain, Deepgram and
  ElevenLabs for speech), run `docker compose up -d` again, and once paired pick the `cloud` or `hybrid` profile on
  the extension's options page.

**3. Load the extension**

1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension/dist`
   folder.
2. The welcome page opens. Paste the backend URL, `ws://127.0.0.1:8765/v1/ws`, and the token that
   `docker compose exec backend clicky token show` prints. Save.
3. Allow the microphone and choose **Allow on every visit**.

**4. Talk to it**

Open any website and **hold Right Ctrl** while you ask, then let go.

- The bubble shows what it's doing: listening, thinking, speaking. Press the key again while it talks to cut it off.
- Click the bubble for the panel: type a question (Enter sends), or play **Tour**: it says what it can do while it
  points (silently, with captions, when no backend is running).
- The toolbar popup shows the connection, starts a **New conversation** and has a debug text box.
- The **options page** holds models and voices (switched live), the push-to-talk key, sites where ClickyTabs stays
  off, and the sites you've allowed browser tasks on.
- **Voice engine: Realtime (experimental)** on the options page lets one speech-to-speech model hear you and answer
  (LFM3-Omni on llama.cpp locally, OpenAI realtime in the cloud). The answer starts in about a second instead of
  several, but it points less reliably; see [docs/MODELS.md](docs/MODELS.md#realtime-voice-experimental).

The microphone is only open while you hold the key. What you say and the pages you ask about go to your own
backend, and from there only to the model providers your profile uses: with the `local` profile, they stay on your
machine.

## GPU and models

Pick a **profile** on the options page ("Models and voices"):

| Profile | Uses | Keys |
|---|---|---|
| `local` (default) | Ollama models picked for your hardware, plus Kokoro / Parakeet speech | none |
| `cloud` | Claude, Deepgram, ElevenLabs (OpenAI as fallback) | yes, in `backend/.env` |
| `hybrid` | Claude for thinking, local models for speech | Anthropic |

The `local` profile picks its models by **hardware tier**:

| Tier | For | Brain |
|---|---|---|
| `cpu` (default in Docker) | no GPU | `qwen3.5:4b` (slow: consider `hybrid`) |
| `gpu-4gb` | 3-6 GB VRAM | `qwen3.5:4b` |
| `gpu-8gb` | 6-16 GB VRAM | `qwen3.5:9b` |
| `gpu-24gb` | 16 GB+ VRAM | `qwen3.6:27b` |

**With an NVIDIA GPU** (Docker Desktop on Windows passes it through WSL 2; on Linux install the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)):

1. Add a line with your tier from the table above, such as `CLICKY_HARDWARE_TIER=gpu-8gb`, to `backend/.env`
   (create it from `backend/.env.example` if you haven't).
2. Start with the GPU file, then pull the models for that tier:

   ```bash
   docker compose -f compose.yaml -f compose.gpu.yaml up -d --build
   docker compose exec backend clicky models pull --profile local
   ```

The tier has to be set by hand in Docker, because the GPU belongs to the Ollama container. On a Mac, Docker can't use
the GPU: run the backend [from source](#run-from-source) with the Ollama app instead.

Any model can be replaced per capability: a bigger brain, a longer context, Ollama on another machine, a vLLM or LM
Studio server, cloud scenes with local voice. All of it is in **[docs/MODELS.md](docs/MODELS.md)**, with measured
latency and accuracy.

## Run from source

Run the backend outside Docker to develop on it, to use an Ollama you already have (with its models), to use a Mac's
GPU, or to change the code. You need Python 3.12 with [uv](https://docs.astral.sh/uv/),
Node.js 22+ and [Ollama](https://ollama.com) 0.40.13+.

```bash
cd backend
uv sync --extra local --extra kokoro          # add --extra anthropic for Claude
uv run clicky doctor                          # detects your GPU and tier; says what's missing
uv run clicky models pull --profile local     # several GB; --dry-run first
uv run clicky serve                           # ws://127.0.0.1:8765/v1/ws; `uv run clicky token show` for pairing

cd ../extension
npm ci
npm run build                                 # load extension/.output/chrome-mv3 with Load unpacked
```

Stop the Docker backend first (`docker compose down`), since both use port 8765. Developed on Windows 11; the backend
also runs on Linux (the Docker image and CI). macOS should work but hasn't been tested yet.

More: Docker details, updating, and hosting the backend on a server with TLS are in
**[docs/RUNNING.md](docs/RUNNING.md)**.

## How it works

```mermaid
flowchart LR
  subgraph chrome["Chrome"]
    hk["Hotkeys, all frames<br/>push-to-talk"]
    cs["Content script<br/>bubble, captions, pointer,<br/>notes, 3D models, scenes"]
    pages["Welcome, popup, options,<br/>consent window, new tab page"]
    off["Offscreen document<br/>microphone + playback"]
    sw["Service worker<br/>the only link to the backend"]
    hk --> sw
    cs <--> sw
    pages <--> sw
    off <--> sw
  end
  subgraph host["Your machine or server"]
    be["FastAPI backend<br/>STT → brain → TTS,<br/>scenes, tab agent"]
    cap["Capability layer<br/>paid APIs · Ollama · Hugging Face"]
    be --> cap
  end
  sw <-->|"WebSocket + pairing token"| be
```

- **Push-to-talk** records in the extension's offscreen document while the page context (a screenshot plus a
  set-of-marks map of visible elements, `e1`...`eN`) is captured in parallel.
- **The brain** streams its answer with inline tags such as `<point to="e17" label="Add to cart"/>`. The backend
  splits speech from tags, synthesizes the speech sentence by sentence, and sends each tag with the sentence it
  belongs to, so the pointer lands on the audio clock.
- **Scenes** are written by a separate codegen model and run in a sandboxed extension page: a Worker on an
  OffscreenCanvas, with no network access.
- **Browser tasks** run in your own tab. The backend's tab agent asks the agent model for one JSON action at a time;
  the extension performs it with real input events through Chrome's debugger, locked to the approved sites and gated
  before irreversible clicks. No cookies leave the browser.
- **Security:** only the service worker talks to the backend. The backend binds to `127.0.0.1` and checks a pairing
  token, the extension's Origin and its ID.

More: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (design and internals), [docs/PROTOCOL.md](docs/PROTOCOL.md) (every
message), [docs/SECURITY.md](docs/SECURITY.md) (threat model).

## Project structure

```
clickytabs/
├─ backend/                 Python 3.12 (uv), package `clicky`
│  ├─ src/clicky/           api/ session/ protocol/ capabilities/ speech/ brain/ kit/ automation/
│  ├─ evals/                brain and scene evals, the demo shop for browser tasks
│  ├─ tests/
│  └─ clicky.toml.example, .env.example, Dockerfile
├─ extension/               Chrome MV3: WXT + Svelte 5 + TypeScript
│  ├─ src/entrypoints/      background, content, hotkeys, offscreen, newtab, onboarding, popup, options, consent,
│  │                        scene harness
│  ├─ src/lib/              protocol types (generated), socket, push-to-talk, overlay, page context, notes, kit
│  │                        (3D models), scenes, agent (the tab agent's hands), tasks, audio
│  ├─ src/components/       bubble, HUD, notes, model float, scene panel, task tracker
│  └─ tests/                unit (Vitest), e2e (Playwright)
├─ docs/                    ARCHITECTURE, LIBRARY, MODELS, PROTOCOL, RUNNING, SECURITY
├─ scripts/                 ci.ps1, dev.ps1, gen-protocol.ps1
└─ compose.yaml, compose.gpu.yaml, deploy/Caddyfile
```

## Development

```bash
# terminal 1
cd backend && uv run clicky serve --reload
# terminal 2: Chrome with a persistent dev profile and live reload (pair it once)
cd extension && npm run dev
```

On Windows, `scripts/dev.ps1` starts both.

- **The wire protocol** is defined once, in Pydantic (`backend/src/clicky/protocol/`). After changing it, run
  `uv run clicky schema export` in `backend/` and `npm run gen:protocol` in `extension/` (or
  `scripts/gen-protocol.ps1`). Both test suites fail if either generated file is stale.
- **The `fake` profile** (`uv run clicky serve --profile fake`) runs every capability with deterministic stand-ins:
  no models, no keys. The tests use it.

### Tests

```bash
# backend/
uv run ruff check .
uv run pytest -q                 # hermetic: temp config home, fake providers, no network
uv run pytest -m live            # needs a running Ollama; skipped otherwise

# extension/
npm run check                    # svelte-check + tsc
npm run test                     # Vitest
npx playwright install chromium
npm run test:e2e                 # Playwright + bundled Chromium against `clicky serve --profile fake`
```

`scripts/ci.ps1` runs everything CI runs, in order (about 6 minutes; PowerShell, or `pwsh` on macOS / Linux).
GitHub Actions runs the same steps on Linux. Opt-in Playwright specs run against real models and real sites; each
describes its setup in its header.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Popup says **unauthorized** | The token is wrong or was rotated. Re-pair from the popup with `uv run clicky token show`. |
| Popup says **rejected** | The backend refused the extension's ID. Load the extension from `extension/dist` (its ID is `fhgliaahcafninaodeelekpdemjkifmf`); an extension with another ID must be added to `CLICKY_ALLOWED_EXTENSION_IDS`. |
| `extension/dist` is missing or empty | `docker compose up -d --build extension`, then `docker compose logs extension` to see why. |
| The extension still behaves like an old version | After `git pull` and `docker compose up -d --build`, press the reload arrow on ClickyTabs in `chrome://extensions`. |
| Popup says **disconnected** | The backend isn't running, or not at the paired URL. Start it; the extension reconnects by itself. |
| Options page: a provider is greyed out | Its package isn't installed or its key isn't in `backend/.env`; the reason is shown. Add the extra or key and restart the backend. |
| `config show`: "missing package: anthropic" (or `kokoro_onnx`) | `uv sync --extra local --extra kokoro --extra anthropic` with the backend stopped. List every extra you use: `uv sync` removes the ones you leave out. |
| Slow answers on a small GPU | See [Tips for small GPUs](docs/MODELS.md#tips-for-small-gpus): Chrome on the integrated GPU, flash attention, a smaller context, or the `hybrid` profile. |
| The local model forgets the page | Ollama's default 4k context is too small; ClickyTabs sets `num_ctx` per model. Check `ollama ps` and `[ollama.runner."<model>"]` in `clicky.toml`. |
| The mic stops working after closing the welcome page | The permission was "Allow this time". Click **Pairing & mic** in the popup and choose **Allow on every visit**. |
| No bubble on a page | Extensions can't run on `chrome://` pages, the Web Store or the PDF viewer. New tabs open ClickyTabs' own page with the companion (unless **Open new tabs with ClickyTabs** is off in the options). |
| Cloud answers have captions but no voice (ElevenLabs **402**) | Free ElevenLabs accounts can only use default voices through the API. Pick one on the options page. |
| Chrome shows "ClickyTabs started debugging this browser" during a task | That bar is Chrome's own and stays while the agent acts in your tab. Closing it stops the task. |
| "Tell me which website to do that on" | The tab isn't a website (the new tab page, `chrome://`). Open the site first, or name it in the request. |
| The agent stops at a form inside a frame | Elements inside iframes aren't in the page context, so it asks before clicking into one and can't fill embedded forms. Do that step yourself. |
| The agent stops at a password field | It never types passwords. Type it yourself, then let it continue. |
| The agent says it can't read the page | The companion is turned off on that site (see the options page). Turn it on there first. |
| "Could not build this scene" | The scene code failed twice or took too long. Ask again more simply; small local models do best with simple scenes. |
| `docker compose up`: port 8765 in use | Another backend is running. Stop it, or set `CLICKY_PORT=18765` and pair with that port. |

## Known limitations

- Chrome only; the page context covers the top document, not iframes, so the agent can't fill forms inside them.
- One browser task per session at a time, and Chrome's debugging bar is visible while it runs.
- On a 4 GB GPU, spoken answers start about 7 seconds after you let go of the key; the cloud profile takes 2-5 seconds.
- Small local models point less reliably and are slower as browser agents.
- Conversations live in the backend's memory and are forgotten when it restarts.
- More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#known-limitations).

## Contributing

Issues and pull requests are welcome; start with [CONTRIBUTING.md](CONTRIBUTING.md). If you use Claude Code or
another coding agent, point it at [AGENTS.md](AGENTS.md): it describes the codebase and the conventions.

Please report security problems privately: see [docs/SECURITY.md](docs/SECURITY.md).

## Acknowledgements

- [Clicky](https://github.com/farzaa/clicky) by Farza, the idea this project grew from.
- [Ollama](https://ollama.com),
  [WXT](https://wxt.dev), [Svelte](https://svelte.dev), [three.js](https://threejs.org),
  [FastAPI](https://fastapi.tiangolo.com), [kokoro-onnx](https://github.com/thewh1teagle/kokoro-onnx),
  [onnx-asr](https://github.com/istupakov/onnx-asr) and [faster-whisper](https://github.com/SYSTRAN/faster-whisper).
- The open models: Qwen, Gemma, Ministral, LFM, Kokoro, Parakeet and Whisper.

## License

[MIT](LICENSE). Models you download have their own licenses: see [docs/MODELS.md](docs/MODELS.md#licenses).
