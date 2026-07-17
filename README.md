# Universal Popunder Shield

A professional, production-quality **Manifest V3** browser extension for
Chrome, Edge, and Brave that stops intrusive **browser-side advertising** —
popups, popunders, clickunders, new-tab ads, delayed redirects, runtime
redirect chains, dynamically injected ad scripts, and suspicious navigation —
**without disabling website JavaScript** and **without modifying website
content**.

It is a complete browser **navigation-protection engine**, not a simple
`window.open` blocker. Every native API that popunder/ad networks abuse
(`window.open`, `location`, `history`, timers, `fetch`, `XHR`, `sendBeacon`,
`WebSocket`, `EventSource`, and runtime DOM injection) is intercepted in the
page's own JavaScript world and policed with gesture-aware heuristics that let
legitimate site behavior through untouched.

---

## Table of contents

1. [Features](#features)
2. [Installation (Load Unpacked)](#installation-load-unpacked)
3. [Permissions — what and why](#permissions--what-and-why)
4. [Architecture](#architecture)
5. [How each module works](#how-each-module-works)
6. [Configuration & the popup UI](#configuration--the-popup-ui)
7. [Blacklist & whitelist](#blacklist--whitelist)
8. [Developer mode & logging](#developer-mode--logging)
9. [Performance](#performance)
10. [Project layout](#project-layout)
11. [Verifying the build](#verifying-the-build)
12. [FAQ / troubleshooting](#faq--troubleshooting)

---

## Features

- **Popup / popunder blocking** that still allows genuine, user-initiated
  popups (OAuth, payment windows, "open in new window" links).
- **Redirect / navigation protection** — blocks silent cross-origin bounces,
  delayed (timer-based) redirects, and history-trap flooding, while allowing
  SPA / framework routing to work normally.
- **Clickunder protection** — neutralizes invisible full-page overlay
  click-catchers and the `focus()`/`blur()` "send-to-back" trick.
- **DOM injection detection** — a single `MutationObserver` removes injected
  ad `<script>`/`<iframe>`/`<embed>`/`<object>`/`<link>` nodes and hidden ad
  frames the instant they appear.
- **Network protection** — blocks `fetch`, `XMLHttpRequest`,
  `navigator.sendBeacon`, `WebSocket`, and `EventSource` requests to
  blacklisted hosts without throwing into page code.
- **Per-site whitelist** — one-click disable protection on a site you trust.
- **Per-feature toggles** — turn any of the six protection modules on/off.
- **Live badge** — the toolbar badge shows how many events were blocked on the
  current tab; the popup shows both this-tab and lifetime totals.
- **Developer mode** — rich, color-coded, grouped console diagnostics that are
  completely silent (zero cost) when turned off.
- **No website breakage** — JavaScript is never disabled, page content is never
  rewritten, and every wrapper falls back to the native implementation on any
  error.
- **No external dependencies** — pure ES2022, no frameworks, no bundler, no
  jQuery, no build step.

---

## Installation (Load Unpacked)

1. Open your browser's extensions page:
   - **Chrome:** `chrome://extensions`
   - **Edge:** `edge://extensions`
   - **Brave:** `brave://extensions`
2. Enable **Developer mode** (toggle in the top-right on Chrome/Brave, left
   sidebar on Edge).
3. Click **Load unpacked**.
4. Select the `Universal-Popunder-Shield/` folder (the one containing
   `manifest.json`).
5. The shield icon appears in your toolbar. Pin it for quick access.

The extension loads and runs immediately. No build, install, or compile step
is required.

> **Note on icons:** to keep the extension loadable out of the box, `manifest.json`
> ships **without** icon references, so Chrome shows its default placeholder icon.
> (Chrome **rejects the whole manifest** if it lists icon files that do not exist —
> so the icons are only referenced once you have actually generated them.) To use
> the real shield icons:
>
> 1. Generate the PNGs (standard library only, no dependencies):
>    ```
>    cd Universal-Popunder-Shield/icons
>    python make_icons.py
>    ```
>    This writes `icon16.png`, `icon32.png`, `icon48.png`, and `icon128.png`
>    (a purple shield with a white check).
> 2. Add these two blocks back into `manifest.json` (inside `"action"`, and at the
>    top level):
>    ```json
>    "action": {
>      "default_title": "Universal Popunder Shield",
>      "default_popup": "popup/popup.html",
>      "default_icon": {
>        "16": "icons/icon16.png",
>        "32": "icons/icon32.png",
>        "48": "icons/icon48.png",
>        "128": "icons/icon128.png"
>      }
>    },
>    "icons": {
>      "16": "icons/icon16.png",
>      "32": "icons/icon32.png",
>      "48": "icons/icon48.png",
>      "128": "icons/icon128.png"
>    }
>    ```
> 3. Reload the extension. Do **not** add these blocks before the PNGs exist, or
>    the manifest will fail to load.

---

## Permissions — what and why

Declared in `manifest.json`. Each is the minimum needed for a specific job:

| Permission | Why it is needed |
|---|---|
| `storage` | Persist settings (enabled state, dev mode, whitelist, per-feature toggles, blacklist) via `chrome.storage.sync`, with a `chrome.storage.local` fallback. Lifetime block totals are kept in `local`. |
| `tabs` | Read the active tab's URL for the popup (host display, whitelist toggle) and broadcast config updates to open tabs. |
| `scripting` | Reserved for MV3 script coordination; the extension injects its MAIN-world engine from the content script. |
| `webNavigation` | Detect top-frame navigations so per-tab block counters and the badge reset when you move to a new page. |
| `host_permissions: <all_urls>` | Popunders can appear on **any** site, so protection must be able to run everywhere. The extension reads no page content and sends nothing off-device. |

**Privacy:** the extension makes **no network requests of its own** and
transmits **no data anywhere**. All settings and counters stay on your device
(with optional Chrome Sync of your settings, handled entirely by the browser).

---

## Architecture

The extension spans **three JavaScript worlds** that cannot directly call each
other, connected by two message channels:

```
 ┌──────────────────────┐   chrome.runtime    ┌────────────────────────┐
 │  Service worker      │  <───────────────>  │  Content script        │
 │  background.js       │     messaging       │  content.js            │
 │  (isolated, chrome.*)│                     │  (isolated, chrome.*)  │
 │                      │                     │                        │
 │ • owns the config    │                     │ • injects MAIN modules │
 │ • per-tab counters   │                     │ • bridges messages     │
 │ • toolbar badge      │                     └───────────┬────────────┘
 │ • broadcasts config  │                                 │ window.postMessage
 └──────────────────────┘                                 │ (BRIDGE_ID)
                                                           ▼
                                          ┌────────────────────────────────┐
                                          │  MAIN world (page's own JS)     │
                                          │  inject.js  (orchestrator)      │
                                          │   ├── popupBlocker.js            │
                                          │   ├── redirectEngine.js          │
                                          │   ├── clickProtection.js         │
                                          │   ├── mutationGuard.js           │
                                          │   ├── navigationGuard.js         │
                                          │   └── networkGuard.js            │
                                          │  overrides window.open, location,│
                                          │  history, fetch, XHR, timers, …  │
                                          └────────────────────────────────┘
```

**Why the MAIN world?** Only code running in the page's *own* JavaScript
context can override native APIs like `window.open` or `location.assign`. An
isolated content script cannot. So `content.js` injects `utils.js`, the guard
modules, and `inject.js` into the MAIN world via
`<script src="chrome-extension://…">` at `document_start` — **before any page
script runs**.

**Why a bridge?** The MAIN world has no `chrome.*` APIs. Guards therefore
report blocks with `window.postMessage({ source: 'UPS_BRIDGE', … })`;
`content.js` relays those to the service worker over `chrome.runtime`, and
relays config updates back down.

**Message flow at a glance:**

1. `content.js` asks `background.js` for the config (`ups:getConfig`).
2. It injects a small bootstrap `<script>` setting `window.__UPS_BOOTSTRAP__`
   (config + bridge id), then injects each module in order — `utils.js` first
   (namespace), guard modules next (they *register*, they don't auto-run), and
   `inject.js` last (it orchestrates).
3. `inject.js` decides if protection is active for this frame (enabled +
   not-whitelisted) and starts each enabled module.
4. When a guard blocks something it calls `reportBlock(type, detail)` →
   bridge → `background.js` → increments the tab counter and the badge.
5. Changing a setting in the popup → `background.js` saves it and broadcasts
   `ups:configUpdated` → every tab's `inject.js` re-applies live (starting or
   stopping modules) with **no page reload**.

---

## How each module works

All six guards share one contract: they `register(name, spec)` with the
orchestrator, and `spec.init(ctx)` returns an object with an optional
`disable()` for clean teardown. `ctx` gives them the config, a dev-gated
logger, `reportBlock`, and the **shared user-gesture tracker** so they all
agree on what counts as "user-initiated".

### Shared foundation

- **`utils.js`** — environment-agnostic constants, the default config, the
  blacklist/regex, pure helpers (`hostnameOf`, `hostMatchesEntry`,
  `isUrlBlocked`, `isHostWhitelisted`, `mergeConfig`…), and the dev-mode
  logger factory. Loaded in all three worlds; never touches `chrome.*`.
- **`inject.js`** — the MAIN-world orchestrator (`window.UPS`). Owns runtime
  state, the module registry, the gesture tracker (`GESTURE_TRUST_MS = 1000ms`,
  capture-phase listeners on real input events), and live config re-application.

### Gesture model (the key idea)

A genuine, **trusted** user gesture (a real click / keypress / tap) is recorded
with a timestamp. A popup or navigation is treated as **user-initiated** only
if it happens within ~1 second of such a gesture. Popunder scripts almost
always fire *outside* that window or on *synthetic* events — which is exactly
what lets the shield block them while leaving real interactions alone.

### 1. `popupBlocker.js` (feature: `popup`)

Wraps `window.open` (plus `showModalDialog`, observes `openDatabase`). A popup
is **allowed** only if there was a recent trusted gesture, the target is not
blacklisted, and it doesn't match popunder heuristics (open flood > 2 in 1.5s,
blank staging URL, offscreen/tiny window features). When blocked it returns a
**fake window stub** (self-referential, all-noop) so popunder frameworks that
chain `.focus()/.blur()/.location=` on the handle fail silently instead of
retrying another technique.

### 2. `redirectEngine.js` (feature: `redirect`)

Wraps `location.assign/replace/reload`, the `location.href` setter (where
configurable), `history.pushState/replaceState/go/forward/back`, and
`setTimeout/setInterval`. Timer callbacks bump a `timerDepth` counter so a
navigation fired *inside* a timer with no fresh gesture is flagged as a
**delayed redirect**. Policy: blacklisted URLs are always blocked; otherwise
only the **top frame** is policed — a fresh gesture allows navigation,
timer-driven cross-origin/`assign`/`replace`/`href` hops are blocked,
cross-origin no-gesture hops are blocked, and **same-origin no-gesture
navigations are allowed** so SPAs and framework routers keep working. String
handlers passed to timers (an eval-style injection vector) are neutralized.

### 3. `clickProtection.js` (feature: `click`)

Records trusted clicks at the earliest capture phase (feeding the shared
gesture tracker) and detects **invisible overlay click-catchers**
(fixed/absolute, `z-index ≥ 1000`, covering ≥ 85% of the viewport, transparent)
— preventing their hijack navigation. Suppresses `window.focus()/blur()`
juggling for ~700ms after a click (the "send this tab to the back" trick), and
sandboxes ad-injected `click` handlers, blocking those that fire on synthetic
(untrusted) events.

### 4. `mutationGuard.js` (feature: `mutation`)

A single `MutationObserver` on `<html>` from `document_start`. Removes injected
nodes that are clearly malicious: `<script>` with a blacklisted `src` or a
popunder-signature inline body; `<iframe>` with a blacklisted `src` or a
**hidden ad frame** (≤ 2px, `display:none`/`opacity:0`/`visibility:hidden`, or
far offscreen) that is cross-origin or src-less; blacklisted `<embed>/<object>`
and prefetch/preload `<link>`; and `<a target="_blank">` with a blacklisted
`href` (its `href` is stripped rather than the element removed). Nodes are
neutralized **before** removal to win the race against the browser executing
them. Visible, non-blacklisted content is never touched.

### 5. `navigationGuard.js` (feature: `navigation`)

Coordinates top-frame navigation policy shared with the redirect engine
(blacklisted-anchor defusing and navigation-type reporting flow through here).
It registers under the `navigation` feature toggle and tears down cleanly.

### 6. `networkGuard.js` (feature: `network`)

Wraps `fetch` (blocked → benign empty `204` Response), `XMLHttpRequest`
(blocked → async `error`+`loadend`, never hits the network), `sendBeacon`
(blocked → returns `true`), and `WebSocket`/`EventSource` (blocked → an inert
never-connecting stub). Only **blacklisted** URLs are affected; everything else
passes straight through. All blocks are non-throwing, so no page crashes or
unhandled rejections.

### Coordinator: `background.js`

The MV3 service worker owns the canonical config in `chrome.storage.sync`
(with a `local` fallback), serves it to content scripts and the popup, keeps
per-tab block counters and lifetime totals, drives the toolbar badge (red,
capped at `999+`), and broadcasts config changes so live tabs re-apply instantly.

---

## Configuration & the popup UI

Click the toolbar icon to open the popup:

- **Protection** — master on/off switch.
- **Whitelist this site** — disable protection on the current host (amber
  toggle); disabled when no real site is in focus.
- **Developer mode** — verbose console diagnostics.
- **Blocked** — a `This tab` / `Lifetime` scope switch, a large total, a
  per-category grid (Popups, Redirects, Clickunders, Scripts, Iframes,
  Navigation, Network), and a **Reset** button. Session counts refresh live
  while the popup is open.
- **Protection modules** — six checkboxes to toggle each guard independently.
- **Whitelisted sites** — add (accepts a pasted URL, reduced to its hostname)
  and remove hosts; the list and count update live.

All settings persist via `chrome.storage.sync` and take effect on open tabs
immediately (no reload).

---

## Blacklist & whitelist

- **Blacklist** — hostnames matched by exact/subdomain/`*.wildcard` rules, plus
  a regex list applied to the full URL. Ships with the required seed domains
  (`crmared.com`, `crmkt.livejasmin.com`, `jsmsat.com`, `2c0fe270d2.com`) and
  regex patterns for hashed ad domains, popunder script filenames, and common
  "smart" ad routers.
- **Whitelist** — hostnames where **all** protection is disabled. Managed from
  the popup.

Matching lives in `utils.isUrlBlocked()` / `isHostWhitelisted()` so every world
uses identical logic.

---

## Developer mode & logging

Turn on **Developer mode** in the popup to get color-coded, grouped console
output from every module (open DevTools → Console on the protected page):

- A **startup banner** per frame (host, active/enabled/whitelisted status,
  features on, registered modules, blacklist size, version).
- A collapsed, per-block-type–colored group for every block, showing the time,
  host, module, a formatted key/value view of the detail, and — for
  popup/redirect/clickunder — a stack trace to the origin.
- A running per-type tally.

When developer mode is **off**, every logging method short-circuits before
touching `console`, so there is **zero** logging overhead in normal use.

---

## Performance

- **Runs at `document_start`** so protection is in place before page scripts.
- **Event-driven, no polling** — a single `MutationObserver`; no timers spin in
  the background.
- **Regex compile cache** — each blacklist pattern is compiled once and reused.
- **Result memoization** — `isUrlBlocked()` caches verdicts per URL in a bounded
  map, auto-invalidated when the blacklist changes.
- **Mutation dedup** — a `WeakSet` skips re-inspecting nodes already cleared in
  the same batch (and re-checks them if their `src`/`data` changes).
- **Zero-cost logging** when developer mode is off.

---

## Project layout

```
Universal-Popunder-Shield/
├── manifest.json          # MV3 manifest (permissions, scripts, resources)
├── background.js          # Service worker: config, counters, badge, broadcast
├── content.js             # Isolated bridge: injects MAIN modules, relays msgs
├── utils.js               # Shared constants, config, helpers, logger (3 worlds)
├── inject.js              # MAIN-world orchestrator (window.UPS)
├── popupBlocker.js        # Guard: popups / popunders
├── redirectEngine.js      # Guard: redirects / navigation abuse / timers
├── clickProtection.js     # Guard: clickunders / overlay hijacks / focus juggle
├── mutationGuard.js       # Guard: injected-node / hidden-ad-frame removal
├── navigationGuard.js     # Guard: top-frame navigation coordination
├── networkGuard.js        # Guard: fetch / XHR / beacon / WS / EventSource
├── popup/
│   ├── popup.html         # Popup UI
│   ├── popup.css          # Popup theme
│   └── popup.js           # Popup controller (talks to background.js)
├── icons/
│   └── make_icons.py      # Generates icon{16,32,48,128}.png (stdlib only)
└── README.md
```

---

## Verifying the build

The project has no build step, but you can sanity-check syntax with Node and
validate the manifest JSON:

```bash
cd Universal-Popunder-Shield

# Syntax-check every JavaScript file:
for f in utils.js background.js content.js inject.js \
         popupBlocker.js redirectEngine.js clickProtection.js \
         mutationGuard.js navigationGuard.js networkGuard.js popup/popup.js; do
  node --check "$f" && echo "OK  $f" || echo "FAIL $f"
done

# Validate the manifest is well-formed JSON:
node -e "JSON.parse(require('fs').readFileSync('manifest.json','utf8')); console.log('manifest OK')"

# (Optional) generate the icons:
cd icons && python make_icons.py
```

Then **Load unpacked** as described above, open any page, toggle Developer
mode, and watch the console for the startup banner and block groups.

---

## FAQ / troubleshooting

**A legitimate popup didn't open.**
Make sure you clicked (a real gesture) right before it — automated opens with
no recent gesture are treated as popunders. If a site you trust needs
programmatic popups, whitelist it from the popup.

**A site behaves oddly.**
Whitelist it (one click in the popup) or disable a specific module under
"Protection modules". Protection re-applies live; no reload needed.

**The badge shows a number but the popup total differs.**
The badge and the "This tab" total reflect the active tab; "Lifetime" is the
persisted cross-session total. Use **Reset** to clear.

**I see a placeholder icon.**
That is expected: `manifest.json` ships without icon references so it always
loads. To get the real shield icon, run `python icons/make_icons.py` and add the
`"icons"` / `action.default_icon` blocks back to the manifest (see *Installation
→ Note on icons*), then reload. Do not add those blocks before the PNGs exist —
Chrome rejects a manifest that points at missing icon files.

**Does it disable JavaScript or change page content?**
No. JavaScript stays enabled and page content is never rewritten. The shield
only intercepts specific native APIs and removes clearly-malicious injected ad
nodes, always falling back to native behavior on error.

---

*Universal Popunder Shield — v1.0.0. Pure ES2022, Manifest V3, no external
dependencies.*
