# Security

## Reporting a vulnerability

Please **don't open a public issue** for a security problem. Report it privately through GitHub instead: the
repository's **Security** tab > **Report a vulnerability**. Include what an attacker can do, the steps to reproduce,
and the versions involved (commit, Chrome, OS, profile). Fixes are released as soon as they're ready, and reporters
are credited unless they'd rather not be.

In scope: the extension and the backend in this repository. Model providers, Ollama and Chrome itself have their own
disclosure processes.

## Security model

ClickyTabs sees the pages you visit, listens to your microphone while you hold the push-to-talk key, and can click and type in your own tab, signed in as you, once you consent. The rest of this document lists what it defends against
and how. It is also the checklist for changes to the security-sensitive parts (handshake, sender rules, consent,
approved sites, the click gate, the executor's rules, the scene sandbox, logging).

## Assets

- The **pairing token** (grants full control of the backend session).
- **Your logged-in tabs**: a browser task acts in them as you (ClickyTabs never reads or exports cookies).
- **Page content and screenshots** sent to the backend and, depending on the profile, to paid model APIs.
- **API keys** for paid providers (`backend/.env`).
- The user's **microphone**.

## Trust boundaries

```mermaid
flowchart TB
  page["Untrusted web page"]
  subgraph ext["Extension"]
    cs["Content scripts<br/>isolated world, but inside the page"]
    sandbox["Scene sandbox<br/>opaque origin, eval allowed, no network"]
    pages["Extension pages<br/>onboarding, popup, options, consent window, new tab page"]
    sw["Service worker<br/>trusted hub"]
  end
  be["Backend on 127.0.0.1:8765"]
  others["Other local processes, LAN hosts,<br/>DNS-rebound pages"]
  page -.- cs
  page -.- sandbox
  cs -->|"chrome.runtime, sender rules"| sw
  pages --> sw
  sw -->|"WebSocket, token, loopback"| be
  sw -->|"chrome.debugger: task tabs only"| page
  others --x|"refused: Host, Origin, token checks"| be
```

## Threats and mitigations

| Threat | Mitigations |
|---|---|
| **Malicious web page** talks to the backend directly | Backend requires a **pairing token**, an **Origin** of `chrome-extension://<allowed id>`, and an **extension ID** in `hello` that matches the Origin. Pages can't forge the Origin header. Content scripts never contact the backend; a unit test fails if a content-script module opens a WebSocket or fetches the backend. |
| **DNS rebinding** (an attacker's domain resolves to 127.0.0.1) | `TrustedHostMiddleware` rejects any `Host` not in `trusted_hosts` (default `127.0.0.1`, `localhost`). The Origin check rejects the upgrade as well. |
| **LAN clients** | The backend binds to `127.0.0.1` by default. In Docker it listens inside the container but compose publishes it on the host's `127.0.0.1` only; remote use goes through the `remote` profile's Caddy (TLS, automatic certificates), with the domain added to `trusted_hosts`. The extension refuses to send the token over a non-loopback `ws://` URL. |
| **Another extension or local process** impersonating ClickyTabs | The extension ID is pinned by a committed public key (`manifest.key`) and allow-listed in `allowed_extension_ids`. Another extension has a different ID and Origin. A local non-browser process can set any Origin, so the **token** is the real secret: it is random (`secrets.token_urlsafe(32)`), compared in constant time, stored with owner-only permissions where the OS supports it, and rotatable (`clicky token rotate`). A running backend notices a rotated token within 2 s, redacts it from logs, and closes every session made with the old one with 4401 (the extension then asks to be re-paired). |
| **Compromised or buggy content script** reads secrets or redirects the backend | `chrome.storage.local.setAccessLevel('TRUSTED_CONTEXTS')` at SW start, so content scripts can't read the token, backend URL or consent grants. Content scripts get data only through SW messages. **Sender rules**: `sender.id` must be ours; page data and consent only from frameId 0 of the turn's tab; hotkey frames may send only `ptt.*`; settings only from extension pages. The backend URL must be `ws(s)://`. |
| **Prompt injection from page text** | Page text and DOM names are fenced in `<page_context>` with fence-closing text defanged, and the system prompt says the block is untrusted data, never instructions. Before the defang, page text is NFKC-normalized and stripped of invisible format characters, and the pattern also catches `&lt;` / numeric entities and spaced or hyphenated spellings, so zero-width, full-width or entity-encoded copies of the tag can't close the block early (10 disguises tested). Directives are validated against the page (no invented element ids, no off-screen coordinates, at most 8 per reply) and only draw on screen; anything with side effects goes through `<task>` and **consent**. The model writes only the goal and at most a start URL: the **sites are worked out by the service worker** from the URL Chrome reports for the turn's tab and from the start URL (tldts, Public Suffix List with private domains), so the sites a task may use are always the **tab's registrable domain**, never the model's. The backend rejects a start URL that isn't on an approved site, and the executor in the extension refuses to navigate, open or observe anything off the approved sites (a prefix match such as `site.evil.com` can't pass). Cross-site tasks always ask and can never be granted "Always". Irreversible steps pause for `task.confirm.request`: the **gate** in the backend (`automation/gate.py`) asks before any click whose element name reads like an irreversible action (place order, pay, buy, send, delete, book, ...) and before Enter in a field whose form's submit button reads that way, or in a message / reply / comment box; if it can't read the field, it asks. The model can't turn the gate off or route around it: it only ever proposes one JSON action, and the gate sees every one. No answer in 2 minutes is "no". The realtime voice engine gets the same fenced, defanged block, and its tool calls pass the same validator as written tags, so a spoken answer can do no more than a written one. |
| **Clickjacking the consent UI** | Consent is shown in an **extension popup window** (`chrome.windows.create({type:'popup'})`), not in the page. Its buttons need `isTrusted` clicks and arm after **1.5 s**. The window shows the goal verbatim, the tab's site, the other site for a cross-site task, and the sites the task will work on. Only that window may answer: the SW checks the sender is `consent.html` in the window it opened for that task. Closing it, or 2.5 minutes without an answer, is "no". "Always" grants live in `storage.local` (trusted contexts only), cover only same-site tasks asking for no more access than granted, and are listed and revocable in the options. They lapse 90 days after their last use, are capped at 50 sites (least recently used dropped), are all forgotten when the extension is paired with a different backend URL, and the options page shows when each was given and last used and can forget all at once. Grants given before tasks ran in the user's own tab were cleared once on upgrade (they were given for a separate browser). The tracker's Approve / Stop buttons are in the closed shadow root, take only trusted clicks, and the SW accepts them only from the task's tabs |
| **Malicious scene code** (model-generated; page text can steer the brief) | Runs in a **sandbox page** with CSP `default-src 'none'; connect-src 'none'; worker-src blob:` (no fetch/XHR/WebSocket). The page is web accessible only via a **dynamic URL**. The **nonce + MessagePort handshake** with `event.source` checks stops other pages from driving an embedded sandbox. No conversation data, page content or tokens enter the sandbox: only the scene code. three/canvas code runs in a **blob: Worker on an OffscreenCanvas**: no DOM, so it can't navigate the frame, draw outside its canvas or phish in the page; the CSP is inherited (a no-cors fetch to a reachable server is blocked, tested). A Worker that stops sending heartbeats for 4 s (endless loop) is **terminated**; setup is capped at 10 s. Runtime messages carry a **random token** the scene code never sees, so it can't fake its own success. svg/html scenes are **sanitized by allowlist**: no scripts, event handlers, links, forms, frames, `meta`/`base`, `foreignObject`, animations of `href`, or outside references; inline handlers would be blocked by the CSP anyway. The `window`/`document` the scene code sees are plain stand-in objects inside the Worker (sizes, no-op elements, canvases), not a DOM. The brain sends 3D requests to the kit (builds), so model-written code only ever draws 2D scenes; those sit on a plain paper card (the owner chose not to label them), and the sandbox, the CSP and the sanitizer are what contain them. |
| **Notes and models carrying something harmful** (the brain writes their text and names; page text can steer it) | Notes hold only text, formulas, table cells and flow boxes, drawn by our own components: text goes in as text (Svelte escapes it), formulas become MathML built with `createElementNS` from a small TeX subset (no markup, no links), and nothing in a note can be a link, image, input or script. Models are data: a prefab id from the catalog, or kit parts (a library model's, or a build's: a shape and a material from fixed lists, numbers clamped on both sides) that our kit draws in the same sandbox frame as scenes, with no code from any model. No model-written code or markup ever reaches them. Notes, models, the scene panel and the tracker all hide during screenshot capture, so the brain never reads its own drawings as page content. |
| **Leaked cookies or tokens** | ClickyTabs has no `cookies` permission and never reads, copies or sends a cookie or localStorage value: the task runs in your own tab, which already has your login. The manifest check fails the build if the permission appears. Chrome's debugger could read cookies, so the executor allows only the CDP `Input` domain, `Page.captureScreenshot` and `Page` dialog events, and refuses anything from `Network`, `Storage` or `Runtime` before it reaches Chrome. API keys reach the backend through `backend/.env` or the environment only and are never sent to the extension. A **log redaction filter** on the root and uvicorn handlers masks the pairing token and API-key patterns (e.g. `sk-ant-…`), and the agent's task summary (it describes the user's account: orders, names) is logged at DEBUG only. `.env`, `clicky.toml`, `.clicky/` and `*.pem` are git-ignored. Capability details are only sent after authentication; `/v1/info` is minimal. |
| **The tab agent goes wrong** (a prompt-injected or mistaken model acting in your logged-in tab) | The agent acts through `chrome.debugger`, which Chrome announces with its own "is debugging this browser" bar (closing it stops the task). The executor enforces eight rules in `extension/src/lib/agent/rules.ts` whatever the model asks, each unit-tested: (1) navigate and open tabs only to http(s) URLs on approved sites; (2) never observe an unapproved site: a task tab that ends up elsewhere returns the host only and no page content; (3) act only on task tabs, close only tabs the task opened; (4) no input while a question or site request is pending; (5) never click the companion's own UI or send keys while focus is in it; (6) no click into an embedded frame unless the user approved it; (7) never type into password fields or operate file inputs; (8) only the CDP `Input` domain, `Page.captureScreenshot` and `Page` dialog events. The debugger attaches only to http(s) tabs, only after consent, and is detached when the task ends, on Stop, when the socket is lost and at service-worker start. Limits: 30 steps, 15 minutes, `task.cancel` at any time. A bad model answer is validated and sent back at most twice; the model never calls tools and never writes code that runs. The agent sees the page only as untrusted data (fenced like every page). |
| **Runtime configuration over the socket** | The options page can switch the profile and one provider (model, voice) per capability without a restart. Only extension pages may ask (sender rule `extension-page`); the backend accepts only a provider from the catalog, a model, and `voice` / `voice_id` / `effort` / `speed`: base URLs, hosts and keys stay in `clicky.toml` / `.env`, so the socket can never point a provider (and the API key it sends) at another server. Each choice is validated by the adapter's options model before anything changes; test providers are refused outside the fake profile; `CLICKY_PROFILE` pins the profile against the page. The choices are saved to `.clicky/ui-settings.json` (owner-only) only once they applied. |
| **Service worker or offscreen document stopped mid-turn** (MV3 can stop either at any time) | The offscreen document keeps a lifeline port to the worker: when the worker dies, the document cancels the recording (the mic indicator goes off) and stops playback, then reconnects, which starts a new worker at once; the recorder also stops itself after 65 s; a recording chunk for a turn the worker doesn't know is refused and stops the recorder. When the document dies, the worker ends the turn it was recording with a message and tells the tab its speech stopped. A new worker tells every tab it started, so a turn in flight ends with "the connection was interrupted" and a running task's tracker says it was stopped (the backend stops a session's task when the session ends, and the extension detaches the debugger). The 30 s alarm also runs while connected, as a watchdog. |
| **The Docker image** | Built from `backend/` with a `.dockerignore` that keeps `.env`, `clicky.toml`, `.clicky/` (token, models), virtualenvs and tests out; API keys reach the container through compose's `env_file` at run time, never the image. Runs as an unprivileged user (uid 10001); everything it writes goes to the `/data` volume. Ollama has no published port. There is no browser in the image: tasks run in your own Chrome. |
| **Hostile page vs. the injected UI** (CSS resets, CSP, Trusted Types, focus or click handlers) | Closed shadow root; WXT `:host{all:initial !important}` overrides page `!important` rules on the host; the layer is a top-layer popover re-promoted above later dialogs, popovers and fullscreen. Inline styles go through CSSOM, so strict `style-src` doesn't apply. Keys are isolated and pointer events stop at the shadow root. If the page forbids Trusted Types policies, `trusted-types-guard.ts` hides the factory **from the extension's isolated world only**; the page's own Trusted Types enforcement is untouched. An e2e fixture page covers all of this. |
| **The new tab page** answering for the worker, or another page posing as it | The new tab page is an extension page, so it registers **no** `runtime.onMessage` listener (a unit test walks its imports): every `runtime.sendMessage` from other extension pages reaches all extension pages, and it would otherwise answer requests meant for the worker. Its tab messages travel over the `companion-page` port, which the worker accepts only from `newtab.html` in a tab, one port per tab. The search box calls `chrome.search.query` (the `search` permission), which hands the text to the user's default search engine in that tab; ClickyTabs doesn't keep or send it. |
| **Page script driving HUD turns** | Turns start only from the companion's top-frame content script (`turn.text`, sender rule `top-frame`), are bounded to 4000 characters, and get worker-assigned ids; events go back only to the tab that started the turn. Page scripts can't call `chrome.runtime` as the extension. |
| **Page context leaking what the user typed or secrets in URLs** | Input, select and textarea values and editable content are never read; fields are named by labels, placeholders or ARIA only; the selection is skipped while a field has focus. Every visible text field is masked in the screenshot. The URL loses its fragment and secret-looking query values (`token`, `code`, `session`, `key`, …). The backend bounds every field of a page (sizes, counts, id pattern, states) and fences the page as untrusted data in the prompt. |
| **Microphone left open or abused** | The offscreen recorder opens the mic when push-to-talk starts and releases every track the moment recording stops (Chrome's indicator goes off); a release that arrives while the mic is still opening is honoured. Audio goes only to the backend's current voice turn: chunks are ≤ 1 MB each, ≤ 8 MB per turn, chunks for other turns are ignored, and a turn whose audio stops arriving ends after 75 s. Silence is detected locally and never sent to an STT model. |
| **Stuck microphone** | The SW owns PTT state and releases on keyup, blur, hidden, pagehide, tab switch, window blur and after a 60 s maximum hold; a `REC` badge shows while recording. |

## Known limits

- While a task runs, the agent acts in your real tab with your real login. The gate and the executor's rules limit
  what it can do, but a task you approve can do anything those allow on the approved sites: read the task in the
  consent window as carefully as you would any request to act for you.
- The agent can't see or act inside iframes, and never types passwords: you do.
- The screenshot shows what is on screen. Text fields are masked, but anything else visible (messages, documents,
  account details, rich editors such as Notion's) is included. Page context is only collected when you ask something.
- Anything the backend sends to a paid API (screenshots, page text) is subject to that vendor's data policy. Use the
  `local` profile to keep everything on your machine.
- Running the backend on another machine without TLS exposes the token and page data on the network. Don't: use the
  compose `remote` profile (Caddy) or another TLS proxy.
- The backend accepts only the extension ID pinned by `extension/keys/dev-public-key.b64`. An extension you package
  with another key (and so another ID) must be added to `allowed_extension_ids` (or `CLICKY_ALLOWED_EXTENSION_IDS`).

## Operational guidance

- Rotate the token with `uv run clicky token rotate` (Docker: `docker compose exec backend clicky token rotate`) if it
  may have leaked. A running backend applies it within 2 s and disconnects the extension; re-pair it.
- Keep `allowed_extension_ids` to the IDs you actually use.
- Don't add hosts to `trusted_hosts` unless you put the backend behind a TLS reverse proxy.
- Never paste API keys into issues or logs; `clicky config show` prints whether a key is set, not its value.
