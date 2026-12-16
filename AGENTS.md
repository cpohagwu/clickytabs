# AGENTS.md

Guidance for coding agents (Claude Code, Codex, Cursor, ...) and for humans who like a short map. The user-facing
docs are [README.md](README.md) and [docs/](docs/); this file is about working on the code.

## What this is

ClickyTabs is a voice companion inside the active Chrome tab. Two halves talk over one authenticated WebSocket:

- **`extension/`**: Chrome MV3 extension (WXT + Svelte 5 + TypeScript, npm). UI, overlay, microphone and playback,
  screenshot and DOM capture, consent, and the tab agent's hands (real input through `chrome.debugger`).
- **`backend/`**: FastAPI orchestrator (Python 3.12, uv, package `clicky`, CLI `clicky`). Speech-to-text, the brain,
  text-to-speech, scene codegen, the tab agent that decides each browser-task step, all behind a model-agnostic capability layer.

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before changing how parts interact.

## Setup and the commands that must pass

```bash
# backend/
uv sync --extra local --extra kokoro --extra anthropic
uv run ruff check .
uv run pytest -q                                   # hermetic; ~1 min
uv run python -m clicky.protocol.export --check    # protocol schema is current

# extension/
npm ci
npm run gen:protocol:check                         # generated TS types are current
npm run check                                      # svelte-check (warnings fail) + tsc, strict
npm run test                                       # Vitest
npm run build && npm run check:manifest
npx playwright install chromium && npx playwright test   # e2e, ~3 min
```

`scripts/ci.ps1` runs all of it in order. Before you say a change is done, run the checks for the half you touched;
for anything crossing the socket, run both.

## Where things live

| To change... | Look at |
|---|---|
| A message between extension and backend | `backend/src/clicky/protocol/events.py` (source of truth), then regenerate (below) |
| What the brain is told | `backend/src/clicky/brain/prompts/` (`full.md` for big models, `compact.md` for small ones) |
| How tags in the answer are parsed and validated | `backend/src/clicky/brain/directives.py` |
| How page context is rendered for the model | `backend/src/clicky/brain/context.py`, budgets in `brain/budget.py` |
| A voice or text turn | `backend/src/clicky/session/voice_turn.py`, `text_turn.py`, `brain_turn.py`; the spoken page tour: `speak_turn.py`, `extension/src/lib/overlay/demo.ts` |
| Providers, presets, fallbacks | `backend/src/clicky/capabilities/` (`catalog.py`, `profiles.py`, `registry.py`, `options.py`) |
| Browser tasks (backend side) | `backend/src/clicky/automation/` (`tasks.py`, `tab_agent.py`, `actions.py`, `gate.py`), `automation/prompts/agent_*.md` |
| Browser tasks (extension side: consent, executor, debugger rules) | `extension/src/lib/agent/` (`executor.ts`, `debugger.ts`, `rules.ts`, `page.ts`, `group.ts`), `src/lib/task/hub.ts` |
| The service worker (socket, routing, push-to-talk, capture) | `extension/src/entrypoints/background.ts`, `src/lib/socket.ts`, `src/lib/ptt.ts` |
| What a page may ask the service worker | `extension/src/lib/messages.ts` (message types and sender rules) |
| The bubble, captions and HUD | `extension/src/components/` (`Companion.svelte`, `Orb.svelte`), `src/lib/companion-controller.ts` |
| Mounting the companion (websites and the new tab page) | `extension/src/lib/companion-mount.ts`, `src/entrypoints/content/index.ts`, `src/entrypoints/newtab/`, `src/lib/page-port.ts` |
| Pointer and annotations | `extension/src/lib/overlay/` |
| Screenshot + element map | `extension/src/lib/page-context/` |
| Scenes (sandbox runtime) | `extension/public/scene.html`, `src/entrypoints/scene-harness.ts`, `src/lib/scene/` |
| Sticky notes | `extension/src/lib/notes/` (`store.ts`, `layout.ts`, `texlite.ts`), `src/components/Note.svelte`, `NoteBoard.svelte` |
| 3D models (catalog, prefabs, library, builds) | `backend/src/clicky/kit/catalog.py`, `kit/library.py` + `kit/library/*.json`, `brain/builds.py`; `extension/src/lib/kit/` (`prefabs/`, `runtime.ts`, `assemble.ts`), `src/components/ModelFloat.svelte` |
| Microphone and playback | `extension/src/entrypoints/offscreen/` |
| Realtime voice (speech-to-speech engines, the turn, the voice eval) | `backend/src/clicky/capabilities/realtime/`, `session/realtime_turn.py`, `session/realtime_eval.py`, `brain/prompts/realtime.md`; `extension/public/pcm-worklet.js`, `src/lib/audio/` |

## Conventions

- **The protocol is defined once.** Edit the Pydantic models in `backend/src/clicky/protocol/`, then run
  `uv run clicky schema export` (backend) and `npm run gen:protocol` (extension), and commit
  `backend/protocol.schema.json` and `extension/src/lib/protocol.gen.ts` with the change. Never edit the generated
  files by hand. Keep changes backward compatible: add optional fields, don't rename or remove.
- **The model catalog is defined once, too.** Edit `backend/src/clicky/kit/catalog.py`, run
  `uv run python -m clicky.kit.export` and `npm run gen:catalog`, and commit `backend/kit.catalog.json` and
  `extension/src/lib/kit/catalog.gen.ts`. A new prefab needs `extension/src/lib/kit/prefabs/<id>.ts` with exactly the
  catalog's part names and steps (`tests/unit/kit.test.ts` checks it); look at it with
  `node scripts/render-prefabs.mjs <id>` (PNGs in `extension/test-results/prefabs/`).
- **Library models are data.** One JSON file per model in `backend/src/clicky/kit/library/`, kit parts written by
  hand ([docs/LIBRARY.md](docs/LIBRARY.md)). Check with `uv run python -m clicky.kit.library --check` and look at
  it with `node scripts/render-library.mjs <id>` before committing; nothing is generated.
- **Adding a provider:** an adapter in `capabilities/<kind>/`, an options model in `capabilities/options.py` (with
  `extra='forbid'`), a catalog row in `catalog.py` (its uv extra, the key it needs, the modules it imports), and tests.
  Every capability must keep at least one paid and one open provider (`tests/test_invariants.py`). Heavy imports stay
  lazy: reading the catalog must not import SDKs.
- **Tests are hermetic.** Backend tests run with a temporary `CLICKY_HOME`, a scrubbed environment and the `fake`
  profile; mock HTTP with `httpx.MockTransport`. Anything that needs Ollama is marked `live`. E2E runs the real
  backend on port 18765 with `CLICKY_PROFILE=fake` and Playwright's bundled Chromium (branded Chrome ignores
  `--load-extension`). The fake brain reacts to markers in the question or page text (`[point]`, `[scene:svg|Title]`,
  `[task]`, `[page]`, `[history]`; see `capabilities/fake.py`).
- **Closed shadow root.** E2E tests can't query the companion's DOM; they use the `debug.*` messages and screenshots.
- **Style.** Python: ruff (line length 120), type hints, `from __future__ import annotations`. TypeScript: strict,
  svelte-check with warnings as errors. Comments explain why, not what. LF line endings (`.ps1` files are CRLF).
- **Keep the docs true.** If behavior a doc describes changes, update the doc in the same change
  ([docs/PROTOCOL.md](docs/PROTOCOL.md) for messages, [docs/MODELS.md](docs/MODELS.md) for presets).

## Security invariants

These are load-bearing; [docs/SECURITY.md](docs/SECURITY.md) explains each. Don't weaken them without discussing it
in an issue first.

- Only the **service worker** talks to the backend. Content scripts never open sockets or fetch the backend (a unit
  test enforces it).
- `chrome.storage.local` is restricted to trusted contexts; the token, backend URL and grants live there.
- The new tab page never listens to `runtime.onMessage` (it would answer requests meant for the worker); its tab
  messages use the `companion-page` port (a unit test enforces it).
- Every runtime message passes the **sender rules** in `messages.ts`: page data and consent only from the top frame
  of the turn's tab; settings only from extension pages.
- The **sites a task may use come from the tab's URL**, never from the model. The model writes only a goal and at most
  a start URL; the extension's hub works out the sites and the executor refuses anything off them.
- The agent's **click gate** (`automation/gate.py`) asks before irreversible clicks and Enter submits, whatever the
  model does.
- The executor's **eight rules** (`extension/src/lib/agent/rules.ts`, unit-tested) hold whatever the model asks:
  approved sites only, never observe an unapproved site, act only on task tabs, no input while a question is pending,
  never touch the companion's own UI, frames only with approval, no password or file fields, and only the CDP `Input`
  domain, `Page.captureScreenshot` and dialog events.
- ClickyTabs **never exports cookies**: there is no `cookies` permission, and the manifest check enforces it.
- Scene code runs only in the sandboxed page, in a Worker, with `connect-src 'none'`; no page data enters it.
- Notes and models are data drawn by our own code: no model-written markup or code reaches them (texlite builds
  MathML with `createElementNS`; builds are clamped `PartSpec`s).
- Page text is fenced as untrusted data in the prompt (`brain/context.py`); keep the defang when changing the fence.
- Never log the pairing token, API keys, cookie values or user content at INFO or above. The redaction filter is a
  safety net, not a license.
- The socket can switch providers and models but never hosts, base URLs or keys (`config_service.py`).

## Gotchas

- `uv sync` installs exactly the extras you list and removes the others; stop a running `clicky serve` first on
  Windows (the `clicky.exe` shim is locked while it runs).
- The extension ID is pinned by `extension/keys/dev-public-key.b64`; the backend accepts that ID by default.
- MV3 can stop the service worker and the offscreen document at any time; state that must survive lives in
  `chrome.storage.session`. After an extension reload, an old content script stays in open tabs: check
  `ctx.isInvalid` after awaits in `content/index.ts`, or two copies end up handling the same tab.
- Ollama reloads a model whenever its runner options change, so they're defined once per model
  (`capabilities/profiles.py`, `[ollama.runner."<model>"]`).
- Playwright tests need a fresh `npm run build` (`npm run test:e2e` does it). A stopped Playwright run can leave the
  e2e backend (port 18765) and its Chromium running; stop them before the next run.
