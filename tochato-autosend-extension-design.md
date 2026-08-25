# Tochato Auto-Message Browser Extension — Design & Requirements Specification

**Document version:** 1.0
**Status:** Ready for implementation
**Intended reader:** An implementing AI or developer building the extension end-to-end
**Target platforms:** Chromium browsers (Chrome, Edge, Brave, Opera) via Manifest V3; Firefox via WebExtensions (MV3)

---

## 0. How to read this document

This specification is written to be implementation-ready with no missing context. Every functional requirement is numbered (`FR-n`), testable, and mapped to an acceptance criterion in §16. Where a value cannot be known without inspecting the live chat application, it is marked **[MUST INSPECT]** and given a safe default plus a resolution strategy.

If you are the implementing agent, do the following in order:

1. Read §1–§3 to understand scope and the target environment.
2. Complete the **[MUST INSPECT]** discovery step in §9.1 against the live app before writing DOM code.
3. Implement to the functional requirements in §5–§6.
4. Build UI to §7, architecture to §8, DOM logic to §9.
5. Validate against the acceptance criteria in §16.

Do not silently skip any **[MUST INSPECT]** item; if it cannot be resolved, surface it as a configurable setting (§13) instead of hard-coding a guess.

---

## 1. Product overview

### 1.1 Summary

A browser extension that, on the Tochato chat site, can automatically insert a user-defined message into the chat input and automatically send it, controlled by a simple popup with a body-text field and an enable/disable switch. The primary intended use is a **canned opener / quick-reply helper** (e.g., a standard greeting or introduction the user would otherwise retype for every new conversation).

### 1.2 Core user story

> As a Tochato user, I want to write one message once, toggle the extension on, and have that message be typed into the chat box and sent automatically when I enter a chat — so I don't retype the same opener every time.

### 1.3 Goals

- One-field message entry + one on/off switch, usable in under 5 seconds.
- Reliable insert-and-send that works with the site's actual input control (which may be a `<textarea>`, `<input>`, or a `contenteditable` element behind a JS framework).
- Resilience to the site changing its markup.
- Safeguards that prevent accidental repeated/duplicate sending.

### 1.4 Non-goals (explicitly out of scope for v1)

- Sending to multiple conversations in a loop / bulk broadcasting.
- Auto-advancing to the next stranger ("skip") and re-firing automatically in an unattended loop.
- Scraping, storing, or exporting other users' messages.
- Any server component. The extension is fully client-side; no data leaves the browser.

### 1.5 Responsible-use scope (bind these into the design)

Tochato is a talk-to-strangers platform that includes rooms aimed at minors (a "Teen Chat" section exists on the site). The extension MUST be designed as a personal convenience tool, not an unsolicited-bulk-messaging tool. Concretely, the design bakes in: single-send-per-conversation de-duplication (FR-12), a minimum cooldown between auto-sends (FR-13), a user-visible cancel window before each send (FR-14), and a global off switch (FR-9). These are hard requirements, not optional polish. The document does not include, and implementations should not add, features whose only purpose is high-volume automated messaging or evading the site's spam/abuse controls. Users remain responsible for complying with Tochato's terms of service and applicable law.

---

## 2. Glossary

| Term | Meaning |
|---|---|
| **Chat input** | The on-page control where a user types a message (textarea/input/contenteditable). |
| **Send control** | The button or key action that submits the typed message. |
| **Auto-send flow** | The full sequence: detect chat input focus → insert body text → send. |
| **Conversation session** | A single continuous chat with one partner/room, identified by a stable key (§9.6). |
| **Enabled state** | Global on/off; when off, the extension performs no automatic action. |
| **Content script** | Script injected into the Tochato page that performs DOM work. |
| **Service worker** | The MV3 background script coordinating state and messaging. |
| **Popup** | The small UI shown when the toolbar icon is clicked. |
| **Options page** | The full settings page for advanced configuration. |

---

## 3. Target environment

### 3.1 Site & origins **[MUST INSPECT]**

The marketing site is `https://tochato.com/` and `https://talk.tochato.com/`. The actual chat interface is reached via the "Launch App" / "Start Chatting" link (`https://tochato.com/links/launchapp`), which redirects to the live chat application. **The real origin and whether the chat UI is rendered in the top document or inside an `<iframe>` from another origin is not knowable from the public pages and MUST be confirmed by inspection (§9.1).**

Implementation implication: the content script's `matches` and the extension's `host_permissions` must cover the *actual* chat-app origin. If the chat runs inside a cross-origin iframe, the content script must be configured with `"all_frames": true` and host permissions for that inner origin, or it will never see the chat input. Treat this as the single highest-risk unknown.

Default host-permission set to start from (widen/narrow after inspection):

```
https://tochato.com/*
https://*.tochato.com/*
```

If inspection reveals a different chat-app domain (e.g., a third-party chat engine origin), add that origin and document it in §13.

### 3.2 Browser support

- Chromium ≥ 111 (MV3 service workers, `chrome.scripting`).
- Firefox ≥ 121 (MV3). Use the `browser.*` promise API via a thin polyfill (`webextension-polyfill`) so one codebase serves both. Note MV3 differences: Firefox uses an event page rather than a strict service worker; keep background logic stateless/persisted to storage so either model works.

---

## 4. Feature set (overview)

**Core (required for v1):**

- Body-text entry field + enable/disable toggle (the two features the user explicitly requested).
- Detect when the chat input is selected/focused and auto-insert + auto-send the body text.

**Supporting features deemed necessary by best practice (all specified below):**

- Per-conversation single-send de-duplication.
- Configurable pre-send delay with a visible **cancel window**.
- Minimum cooldown between sends.
- Manual "Insert & Send now" button for the active tab.
- On-page status indicator (enabled / idle / armed / sent / error).
- Robust, multi-strategy selector resolution with manual override.
- Configurable send method (button click vs. Enter key).
- Options page for advanced settings.
- Optional multi-message list with fixed / sequential / random selection.
- Keyboard shortcut to toggle enabled state.
- Last-action status + lightweight local log in the popup.
- Import/export of settings (JSON).
- Full internationalization scaffolding (English default).

---

## 5. Functional requirements — core

Each requirement is written as a testable statement. "MUST" = mandatory; "SHOULD" = strongly recommended; "MAY" = optional.

**FR-1 — Message body input.** The popup MUST provide a multi-line text field where the user enters the message body. The field MUST accept Unicode (including emoji and non-Latin scripts), preserve line breaks, and support at least 2,000 characters.

**FR-2 — Persistence of body text.** The body text MUST be persisted (§10) and restored on browser restart and across popup open/close, without a save button (auto-save on change, debounced ~300 ms). A visible "Saved" indicator SHOULD confirm persistence.

**FR-3 — Enable/disable toggle.** The popup MUST provide a single primary on/off switch controlling all automatic behavior. Its state MUST persist. When OFF, the extension MUST perform no automatic insertion or sending anywhere. Default state on first install: **OFF** (opt-in, to prevent surprise sends).

**FR-4 — Detect chat input selection.** On the target site, the content script MUST detect when the chat input is selected (focused or clicked). Detection MUST use event delegation (`focusin` / `click` on `document`) filtered by the resolved input matcher (§9), so it survives the input node being re-created by the site's framework.

**FR-5 — Auto-insert body text.** When enabled and a chat-input selection is detected, and all guards pass (FR-9–FR-14), the content script MUST insert the current body text into the chat input using a method compatible with the underlying control type (plain value-set for `input`/`textarea`; framework-safe insertion for `contenteditable`; see §9.4). Insertion MUST result in the value being recognized by the site's own send logic (i.e., the framework's state must be updated, not just the DOM property).

**FR-6 — Auto-send.** After successful insertion (and after the cancel window in FR-14 elapses without cancellation), the content script MUST trigger the site's send action using the configured send method (§9.5): (a) click the resolved send control, or (b) dispatch a realistic Enter key sequence, or (c) both in a fallback order. Success MUST be verified (§9.7) where feasible.

**FR-7 — Only act on empty input.** Auto-insert MUST NOT overwrite text the user has already typed. If the chat input is non-empty at detection time, the flow MUST abort silently (status = "skipped: input not empty"). This prevents clobbering manual typing.

**FR-8 — Idempotent trigger.** Rapid repeated focus/click events on the same input MUST NOT cause multiple sends. Detection MUST be debounced (default 250 ms) and gated by the per-conversation guard (FR-12).

---

## 6. Functional requirements — safeguards, control & extras

**FR-9 — Global enabled guard.** Every automatic action MUST first check the enabled flag (FR-3). Disabling MUST take effect immediately in all open tabs (broadcast via messaging, §8.4).

**FR-10 — Per-site scoping.** Automatic behavior MUST only run on the configured target origins (§3.1). The content script MUST NOT be injected or act on any other site.

**FR-11 — Pre-send delay (configurable).** A configurable delay MUST separate insertion from sending. Default: **1,200 ms**. Range: 0–10,000 ms. Rationale: gives the user a moment to intervene and avoids an instantaneous machine-gun feel.

**FR-12 — Per-conversation single send (de-duplication).** The extension MUST auto-send at most once per conversation session (§9.6). After a successful auto-send, the current conversation key is marked "done"; further focus events in the same conversation MUST NOT auto-send until the conversation key changes (new partner/room) or the user manually triggers (FR-16). This is the primary anti-duplicate / anti-spam safeguard.

**FR-13 — Global cooldown.** A configurable minimum interval MUST separate any two automatic sends across the whole extension. Default: **8,000 ms**; minimum allowed: 3,000 ms. Attempts within the cooldown MUST be dropped (status = "cooldown"). This bounds the maximum automatic send rate regardless of how fast conversations change.

**FR-14 — Cancel window.** During the pre-send delay (FR-11), the on-page indicator MUST show a visible countdown with a **Cancel** affordance (click the badge, or press `Esc`). Cancelling MUST abort that send and leave the inserted text in place for manual editing. If the delay is set to 0, the cancel window is skipped by definition (document this trade-off in the options UI).

**FR-15 — On-page status indicator.** The content script MUST render a small, unobtrusive, fixed-position badge on the target site showing current state: `Off`, `Idle`, `Armed (Ns)`, `Sending…`, `Sent`, `Skipped`, `Cooldown`, `Error`. It MUST be dismissible/hideable via a setting, MUST not overlap the site's own send button, and MUST have a high `z-index` and `pointer-events` scoped so it never blocks the chat UI except on its own small area.

**FR-16 — Manual "Insert & Send now".** The popup MUST offer a button that runs the insert+send flow once on the active tab immediately, bypassing focus-detection but still honoring FR-7 (empty check is optional here — provide a toggle "overwrite on manual"), FR-13 cooldown, and FR-14 cancel window. This gives the user deterministic control.

**FR-17 — Configurable send method.** Settings MUST allow choosing: `Auto` (try button, then Enter), `Button only`, or `Enter key only` (§9.5). Default: `Auto`.

**FR-18 — Selector configuration & override.** The options page MUST expose editable CSS selectors for (a) the chat input and (b) the send control, plus a "Test selectors on active tab" action that highlights matches and reports counts. When a manual selector is set, it takes priority over heuristics (§9.2).

**FR-19 — Multiple messages (optional feature).** The UI MAY support a list of messages with a selection strategy: `Fixed` (always the first/active one), `Sequential` (round-robin across conversations), or `Random`. Default strategy: `Fixed`. When only one message exists, behavior is identical to the core single-body case. This must never turn into automated variation intended to defeat spam filters; it exists to let the user keep a few different openers.

**FR-20 — Keyboard shortcut.** Register a command (via the `commands` API) to toggle the enabled state. Default suggestion: `Alt+Shift+T` (user-remappable in the browser's extension shortcuts UI). Toggling via shortcut MUST update the popup and on-page indicator.

**FR-21 — Status & lightweight log.** The popup MUST show the last action and its outcome (timestamp + state). A rolling in-memory/local log of the last 20 events MUST be viewable and clearable. The log MUST NOT store the content of received messages from other users — only the extension's own actions and outcomes.

**FR-22 — Settings import/export.** The options page MUST allow exporting all settings (including messages and selectors) to a JSON file and importing them back, with validation and a confirmation before overwrite.

**FR-23 — First-run guidance.** On install, open a short onboarding page (or an inline popup hint) explaining: enter your message, confirm selectors work, toggle on. Because default is OFF (FR-3), nothing sends until the user opts in.

**FR-24 — Fail-safe on repeated errors.** If N consecutive auto-send attempts fail (default N=3), the extension MUST auto-disable and show an error state prompting the user to re-check selectors, to avoid silent malfunction loops.

---

## 7. UX / UI specification

Design tone: minimal, single-column, high-contrast, works in light and dark. Use the browser's native form controls where possible for accessibility. All interactive elements keyboard-navigable; ARIA labels on icon-only controls.

### 7.1 Popup (primary surface)

Fixed width 340 px, height auto (max ~520 px, scroll if needed). Top to bottom:

1. **Header row:** extension name/logo (left); status dot + short status text reflecting the active tab, e.g., "On • Idle" (right).
2. **Enable toggle (FR-3):** large switch labeled "Auto-send". Prominent; the single most important control. State text beside it ("On"/"Off").
3. **Message body field (FR-1/FR-2):** multi-line textarea, ~5 rows, auto-growing, placeholder "Type the message to auto-send…", character counter, "Saved ✓" micro-indicator on debounced save.
4. **(Optional) message selector (FR-19):** collapsed by default; a small "Messages ▸" disclosure that expands to a list with add/edit/delete/reorder and a strategy dropdown.
5. **Primary action:** "Insert & Send now" button (FR-16), targeting the active tab; disabled with tooltip if the active tab is not a target site.
6. **Status line + mini log (FR-21):** last action text; "View log" link opens a small scrollable panel; "Clear" button.
7. **Footer:** "Settings" link (opens options page), version number, and a one-line reminder: "For personal use — follow Tochato's rules and don't message people who don't want it."

States to design: not-on-target-site (body field editable but action button disabled + hint), enabled, disabled, error/auto-disabled (FR-24) with a red banner and a "Re-check selectors" button.

### 7.2 Options page (advanced)

Full-page, sectioned:

- **General:** default enabled on startup (bool, default off), show on-page indicator (bool), indicator position (corner select).
- **Timing:** pre-send delay ms (FR-11), global cooldown ms (FR-13), detection debounce ms.
- **Send behavior:** send method (FR-17), "overwrite non-empty input on manual send" (bool), consecutive-error auto-disable threshold (FR-24).
- **Selectors (FR-18):** chat-input selector, send-control selector, conversation-key strategy (§9.6) with a dropdown of strategies + custom, "Test on active tab" button showing match counts and briefly outlining matched elements.
- **Target sites:** editable list of origin match patterns (§3.1), with validation.
- **Messages (FR-19):** full CRUD + strategy.
- **Data:** import/export (FR-22), "Reset to defaults", "Clear log".
- **About:** version, short responsible-use note, link to shortcuts settings.

### 7.3 On-page indicator (FR-15)

Small pill, ~ default bottom-right, 8 px from edges. Content = state + (during Armed) countdown "Sending in 3…2…1 — click to cancel". Clicking during Armed cancels (FR-14). Respect `prefers-reduced-motion`. Never covers the site's input or send button; auto-nudge position if overlap is detected.

### 7.4 Accessibility

- All controls reachable by Tab; visible focus rings.
- Toggle exposes `role="switch"` + `aria-checked`.
- Color is never the only status signal (pair with text/icon).
- Indicator countdown announced politely via `aria-live="polite"`.

---

## 8. Architecture

### 8.1 Components

- **`manifest.json`** — MV3 manifest (§12).
- **Service worker (`background.js`)** — owns canonical state in `chrome.storage`, handles commands (FR-20), coordinates cooldown timing globally (FR-13), broadcasts enable/disable changes, brokers messages between popup/options and content scripts.
- **Content script (`content.js`)** — injected into target origins (`all_frames` per §3.1); does detection, insertion, sending, indicator rendering, conversation-key tracking, per-conversation de-dup.
- **Popup (`popup.html/.js`)** — the primary UI (§7.1).
- **Options (`options.html/.js`)** — advanced settings (§7.2).
- **Shared modules** — `storage.js` (typed get/set + schema/migrations), `selectors.js` (resolution strategy), `messaging.js` (typed message envelopes), `state-machine.js` (§11), `i18n` via `_locales/`.

### 8.2 Data flow (auto-send)

```
User focuses chat input
        │  (focusin, delegated)
        ▼
content.js: enabled? on-target? input empty? conversation not done? cooldown ok?
        │  all yes
        ▼
Resolve body text (from storage / message strategy)
        │
        ▼
Insert text (framework-safe) ──► render indicator "Armed (delay)"
        │
        ▼  (delay elapses, not cancelled)
Trigger send (button/Enter) ──► verify ──► mark conversation done ──► set global cooldown ts
        │
        ▼
Update indicator "Sent" + append log (via background)
```

### 8.3 State ownership

Canonical settings live in `chrome.storage` (§10). The service worker is the source of truth for the *global cooldown timestamp* and the *enabled* flag; content scripts read from storage and also receive push updates. Popup/options never write DOM state directly to content — they write to storage and/or send messages; content reacts.

### 8.4 Messaging (typed envelopes)

Define a small set of message types with a `type` discriminator and a payload:

| type | direction | payload | purpose |
|---|---|---|---|
| `STATE_CHANGED` | bg → content/popup | `{ enabled, settingsVersion }` | push enable/disable & settings updates |
| `MANUAL_SEND` | popup → content(activeTab) | `{}` | run FR-16 flow now |
| `TEST_SELECTORS` | options → content(activeTab) | `{ inputSel, sendSel }` | highlight & count matches (FR-18) |
| `LOG_EVENT` | content → bg | `{ ts, state, detail }` | append to rolling log (FR-21) |
| `GET_STATUS` | popup → content(activeTab) | `{}` → returns current on-page state | populate popup status |
| `TOGGLE_ENABLED` | command/popup → bg | `{ value? }` | set/flip enabled, then broadcast |

All handlers must be null-safe (the active tab may not be a target site → respond gracefully).

---

## 9. DOM interaction strategy (the critical section)

Because the live chat input's markup is unknown (§3.1), the implementation must be resilient and configurable rather than dependent on one brittle selector.

### 9.1 Discovery step **[MUST INSPECT]** (do this first)

Before writing final DOM code, the implementer MUST open the live chat app, enter a chat, and inspect:

1. The chat input element: tag (`textarea` / `input` / `[contenteditable]`), its stable attributes (id, name, `data-*`, `aria-label`, `role`, placeholder), and whether it's inside an iframe (note the iframe's origin).
2. The send control: is there a button? Its stable attributes / `aria-label` / text / icon. Does pressing Enter send? Does Shift+Enter insert a newline?
3. Which framework updates state (React/Vue/Svelte/vanilla): check whether setting `.value` alone sends correctly, or whether an `input`/`beforeinput` event is required (§9.4).
4. What DOM signal marks "a new conversation started" vs. "same conversation" (for §9.6): a room id in the URL, a header element with the partner name, a "connected" system message, etc.

Record the findings and encode them as the **default selectors and conversation-key strategy** in settings. Everything below provides fallbacks so the extension degrades gracefully if the site changes.

### 9.2 Selector resolution order

For both the input and the send control, resolve in this priority:

1. **User-configured selector** (FR-18), if present and matches.
2. **Known-good default selector** from the discovery step (§9.1).
3. **Heuristic detection** (§9.3).

Resolution must handle nodes appearing later (SPA navigation) by re-resolving lazily at event time rather than once at load.

### 9.3 Heuristic detection (fallback, no config)

For the chat input, when triggered by a `focusin`/`click`, accept the event target if it is any of: a visible `<textarea>`; a visible `<input type="text">` (or `search`); or an element with `contenteditable="true"` / `role="textbox"`. Prefer the element that currently has focus. Ignore elements that are `disabled`, `readonly`, `aria-hidden`, or zero-size.

For the send control (when send method needs a button), search near the resolved input's form/container for: a `<button>` or `[role="button"]` whose `aria-label`/title/text matches `/send|submit|→|➤|paper.?plane/i`, or a button of `type="submit"` in the same form. If none found, fall back to the Enter-key method (§9.5).

### 9.4 Insertion (framework-safe) — REQUIRED

The insertion routine MUST update both the DOM and the framework's internal state. Implement per control type:

**For `<input>` / `<textarea>` (React-controlled inputs are common):**

- Use the native value setter to bypass React's value tracker, then dispatch an `input` event:

```js
function setNativeValue(el, value) {
  const proto = el instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
```

**For `contenteditable`:**

- Focus the element, place caret at end, then insert text via a `beforeinput`/`input` sequence (preferred) or `document.execCommand('insertText', false, text)` as a fallback, then dispatch an `input` event with `bubbles: true`. Verify `el.textContent` reflects the value.

In both cases, after insertion, read the value back to confirm it "stuck." If it did not (framework rejected it), retry once using the alternate technique before reporting an error.

Newlines: if the body contains line breaks and the site treats Enter as "send," insertion must not itself trigger a premature send. Insert the whole string atomically (single value-set), not keystroke-by-keystroke.

### 9.5 Sending — REQUIRED

Send method per FR-17:

- **Button:** resolve the send control (§9.2/§9.3) and call `.click()`. Prefer a real click (`dispatchEvent(new MouseEvent('click', {bubbles:true}))`) if `.click()` is intercepted.
- **Enter key:** dispatch a complete, realistic key sequence on the focused input: `keydown` → `keypress` → `keyup` for `Enter` (`key:'Enter'`, `code:'Enter'`, `keyCode:13`, `which:13`, `bubbles:true`, `cancelable:true`). If the site uses Shift+Enter for newline and Enter for send, do NOT set `shiftKey`.
- **Auto:** try Button; if no send control resolves, use Enter.

### 9.6 Conversation key (for FR-12 de-duplication) **[MUST INSPECT]**

Compute a stable key identifying the current conversation so a single send happens per conversation. Strategy options (configurable in §7.2), resolved from the discovery step:

- **URL-based:** hash of a room/partner id in the URL or query.
- **Header-based:** text/id of the partner-name / room-title element.
- **System-message based:** increment a counter when a "you're now chatting with…" / "connected" node appears.
- **Input-node identity:** treat a newly created input node (different node reference) as a new conversation (weakest; use only as last resort).

When the key changes, reset the "done" flag so the next conversation gets one auto-send. Persist the current key + done-flag in memory (per tab) and mirror to session storage so it survives content-script re-injection within the same page load.

### 9.7 Send verification (best-effort)

After sending, verify success by one or more of: the input clearing to empty; the just-sent text appearing as an outgoing message bubble; the send button entering a disabled/spinner state. If none can be confirmed within ~1,500 ms, mark the attempt "unconfirmed" (not a hard failure) and increment the consecutive-error counter only if the input still contains the text (strong signal the send did not fire) — this feeds FR-24.

### 9.8 SPA / dynamic DOM handling

The chat app is a single-page app; nodes mount/unmount. Do NOT cache element references long-term. Use delegated events (§FR-4) and re-resolve on each trigger. Optionally maintain a `MutationObserver` only to detect conversation-key changes (§9.6) and to re-position the indicator, not to poll for the input.

---

## 10. Data model & storage

Use `chrome.storage.local` for logs and volatile state; `chrome.storage.sync` for user settings (small, syncable) — but guard for sync quota (~100 KB total, ~8 KB/item); if messages are large, keep them in `local`. Never use `localStorage` in the content script (page-accessible and unreliable across origins).

### 10.1 Settings schema (v1)

```jsonc
{
  "schemaVersion": 1,
  "enabled": false,                 // FR-3, default off
  "enableOnStartup": false,         // options
  "messages": [                     // FR-1/FR-19
    { "id": "m1", "text": "" }
  ],
  "activeMessageId": "m1",
  "messageStrategy": "fixed",       // "fixed" | "sequential" | "random"
  "timing": {
    "preSendDelayMs": 1200,         // FR-11
    "globalCooldownMs": 8000,       // FR-13 (min 3000)
    "detectDebounceMs": 250         // FR-8
  },
  "send": {
    "method": "auto",               // FR-17: "auto" | "button" | "enter"
    "overwriteOnManual": false,     // FR-16
    "autoDisableAfterErrors": 3     // FR-24
  },
  "selectors": {
    "input": "",                    // FR-18 (empty = heuristic)
    "sendButton": "",
    "conversationKeyStrategy": "url" // §9.6
  },
  "targetOrigins": [
    "https://tochato.com/*",
    "https://*.tochato.com/*"
  ],
  "indicator": { "show": true, "position": "bottom-right" }
}
```

### 10.2 Volatile / log schema

```jsonc
{
  "log": [ { "ts": 0, "state": "sent", "detail": "" } ], // last 20, FR-21
  "globalCooldownUntil": 0,          // ms epoch, owned by service worker
  "consecutiveErrors": 0             // FR-24
}
```

### 10.3 Migrations

Include a `migrate(oldSettings)` that keys off `schemaVersion` so future versions can evolve the schema without data loss. On load, if `schemaVersion` is missing/lower, run migrations and rewrite.

---

## 11. Send-flow state machine

States: `IDLE → DETECTED → GUARD_CHECK → INSERTING → ARMED → SENDING → SENT` with branches to `SKIPPED`, `CANCELLED`, `COOLDOWN`, `ERROR`.

Transitions:

- `IDLE → DETECTED`: chat-input selection event (FR-4), enabled + on-target.
- `DETECTED → SKIPPED`: input non-empty (FR-7) OR conversation already done (FR-12) OR within cooldown (FR-13). Return to `IDLE`.
- `DETECTED → GUARD_CHECK → INSERTING`: all guards pass.
- `INSERTING → ERROR`: insertion couldn't be confirmed after retry (§9.4).
- `INSERTING → ARMED`: text confirmed; start pre-send delay + cancel window (FR-11/FR-14).
- `ARMED → CANCELLED`: user cancels (Esc/click). Return to `IDLE`, leave text in place.
- `ARMED → SENDING`: delay elapsed.
- `SENDING → SENT`: send fired (and, ideally, verified §9.7); mark conversation done, set cooldown, reset consecutiveErrors.
- `SENDING → ERROR`: send couldn't fire / unconfirmed with text remaining; increment consecutiveErrors; if ≥ threshold → auto-disable (FR-24).
- Any `→ IDLE` after terminal states, updating indicator + log.

The machine must be re-entrant-safe: while not `IDLE`, new detection events are ignored (prevents overlap).

---

## 12. Manifest V3 specification

```jsonc
{
  "manifest_version": 3,
  "name": "Tochato Auto-Message",
  "version": "1.0.0",
  "description": "Insert and auto-send a preset message on Tochato. Personal quick-reply helper with an on/off switch.",
  "default_locale": "en",
  "permissions": ["storage", "scripting", "activeTab"],
  "host_permissions": [
    "https://tochato.com/*",
    "https://*.tochato.com/*"
  ],
  "background": { "service_worker": "background.js", "type": "module" },
  "action": {
    "default_popup": "popup.html",
    "default_title": "Tochato Auto-Message",
    "default_icon": { "16": "icons/16.png", "32": "icons/32.png", "48": "icons/48.png", "128": "icons/128.png" }
  },
  "options_page": "options.html",
  "content_scripts": [
    {
      "matches": ["https://tochato.com/*", "https://*.tochato.com/*"],
      "js": ["content.js"],
      "run_at": "document_idle",
      "all_frames": true          // required if chat is in an iframe (§3.1)
    }
  ],
  "commands": {
    "toggle-enabled": {
      "suggested_key": { "default": "Alt+Shift+T" },
      "description": "Toggle Tochato auto-send on/off"
    }
  },
  "icons": { "16": "icons/16.png", "32": "icons/32.png", "48": "icons/48.png", "128": "icons/128.png" }
}
```

Notes:

- If discovery (§9.1) reveals the chat app on a different origin, add it to both `host_permissions` and `content_scripts.matches`, and re-verify the store-review justification (§18).
- Firefox: add a `browser_specific_settings.gecko.id`. Keep `background` compatible (Firefox MV3 tolerates `service_worker` but an event page may be needed; abstract behind the polyfill).
- Prefer static `content_scripts` declaration over programmatic injection so the script is present before the user focuses the input; keep `scripting`/`activeTab` for the manual-send and selector-test features on the active tab.

---

## 13. Settings reference (single source of truth)

| Setting | Type | Default | Range/values | FR |
|---|---|---|---|---|
| enabled | bool | false | — | FR-3 |
| enableOnStartup | bool | false | — | §7.2 |
| messages[] | list | one empty | ≥1 item | FR-1/19 |
| activeMessageId | string | "m1" | valid id | FR-19 |
| messageStrategy | enum | fixed | fixed/sequential/random | FR-19 |
| preSendDelayMs | int | 1200 | 0–10000 | FR-11 |
| globalCooldownMs | int | 8000 | 3000–120000 | FR-13 |
| detectDebounceMs | int | 250 | 0–2000 | FR-8 |
| send.method | enum | auto | auto/button/enter | FR-17 |
| send.overwriteOnManual | bool | false | — | FR-16 |
| send.autoDisableAfterErrors | int | 3 | 1–10 | FR-24 |
| selectors.input | string | "" | CSS selector | FR-18 |
| selectors.sendButton | string | "" | CSS selector | FR-18 |
| selectors.conversationKeyStrategy | enum | url | url/header/system/node/custom | §9.6 |
| targetOrigins[] | list | tochato.com patterns | match patterns | §3.1 |
| indicator.show | bool | true | — | FR-15 |
| indicator.position | enum | bottom-right | 4 corners | FR-15 |

---

## 14. Edge cases & error handling

| # | Situation | Required behavior |
|---|---|---|
| E1 | Active tab is not a target site | Popup body editable; auto-features + manual send disabled with a hint. |
| E2 | Chat input inside cross-origin iframe | Content script runs with `all_frames`; if still not reachable, show error + doc note. |
| E3 | User already typed text in the input | Abort auto-insert (FR-7); status "skipped: not empty". |
| E4 | Framework rejects `.value` set | Retry with alternate insertion technique (§9.4); if still failing → ERROR. |
| E5 | No send button found | Fall back to Enter method (§9.5). |
| E6 | Enter inserts newline instead of sending | Send method mis-detected; surface as ERROR after non-clear; prompt user to switch method (FR-17). |
| E7 | Same conversation, repeated focus | No re-send (FR-12). |
| E8 | Rapid conversation switching (skip spam) | Global cooldown (FR-13) throttles; excess attempts dropped as "cooldown". |
| E9 | Body text empty | Do nothing; popup shows "Add a message to enable auto-send". |
| E10 | Very long body (>2000 chars) | Warn in popup; still allowed; site may reject — treat rejection as ERROR. |
| E11 | Emoji / RTL / CJK text | Must insert correctly (Unicode-safe, no truncation). |
| E12 | Site DOM changes after update | Heuristics keep working where possible; else user sets selectors (FR-18). |
| E13 | Multiple chat inputs on page (e.g., group + DM) | Act on the focused one only; heuristic prefers `document.activeElement`. |
| E14 | Consecutive send failures | Auto-disable at threshold (FR-24) with visible error. |
| E15 | Storage quota exceeded (sync) | Fall back to local; never lose the message body. |
| E16 | Popup closed mid-flow | Flow runs in content/service worker independently of popup lifetime. |
| E17 | Cancel pressed during Armed | Abort send, keep text (FR-14). |

---

## 15. Non-functional requirements

- **Performance:** content script idle cost near zero; use delegated listeners, no polling loops (except an optional light `MutationObserver` scoped to conversation-key/indicator). No layout thrash.
- **Privacy:** no network calls; no telemetry; the extension never reads or transmits other users' message content; the log stores only the extension's own actions (FR-21). State this plainly in the store listing and options "About."
- **Security:** no `eval`; no remote code; MV3-compliant. Content script must not expose privileged APIs to the page. Sanitize any user-provided selector before use in `querySelector` (wrap in try/catch; invalid selectors reported, not thrown). The on-page indicator must be built with `textContent`/DOM APIs, never `innerHTML` with untrusted data.
- **Resilience:** graceful degradation to manual send + configurable selectors when heuristics fail.
- **Internationalization:** all UI strings in `_locales/en/messages.json`; no hard-coded strings in code. Layout tolerates longer translations.
- **Accessibility:** see §7.4.
- **Maintainability:** modular files (§8.1), typed message envelopes, schema migrations (§10.3), unit-testable pure functions (selector resolution, state machine, storage mapping).

---

## 16. Acceptance criteria (test plan)

Each maps to requirements; all MUST pass for v1 sign-off.

1. **Install → default off (FR-3/FR-23):** Fresh install; onboarding shows; enabled=false; nothing auto-sends.
2. **Body persists (FR-2):** Enter text, close popup/browser, reopen → text restored.
3. **Enable + focus → insert & send (FR-4/5/6):** With a valid message and enabled, focusing the chat input inserts the text and (after delay) sends it exactly once.
4. **Empty-input guard (FR-7):** Pre-type text in the input, focus → no overwrite, status "skipped".
5. **Single send per conversation (FR-12):** Re-focus the same conversation's input repeatedly → only one send total.
6. **New conversation re-arms (FR-9.6):** Switch partner/room → one new send allowed.
7. **Cooldown (FR-13):** Trigger sends across fast conversation switches → sends spaced ≥ cooldown; extras dropped.
8. **Cancel window (FR-14):** During Armed countdown, press Esc / click indicator → no send, text remains.
9. **Manual send (FR-16):** Click "Insert & Send now" → runs once on active tab, honoring cooldown.
10. **Send method fallback (FR-17/§9.5):** With `auto` and no button present, Enter sends; with button present, button used.
11. **Selector override + test (FR-18):** Set custom selectors; "Test on active tab" reports correct match counts; flow uses them.
12. **Disable is immediate (FR-9):** Toggle off in popup while on a chat page → subsequent focus does nothing, indicator shows Off.
13. **Shortcut toggles (FR-20):** Press the command → enabled flips, popup + indicator reflect it.
14. **Auto-disable on errors (FR-24):** Force N send failures → extension disables with visible error.
15. **Unicode (E11):** Emoji + CJK + RTL message inserts and sends intact.
16. **Non-target site (E1):** On any other site, no injection, popup action disabled.
17. **Import/export (FR-22):** Export, reset, import → settings fully restored, validated.
18. **No network (privacy):** Observe DevTools network from the extension contexts → zero outbound requests.
19. **iframe case (E2):** If chat is framed, verify `all_frames` reaches it; document result.
20. **Cross-browser:** Criteria 1–14 pass on Chromium and Firefox.

---

## 17. Project structure

```
tochato-autosend/
├─ manifest.json
├─ background.js
├─ content.js
├─ popup.html
├─ popup.js
├─ options.html
├─ options.js
├─ lib/
│  ├─ storage.js         // schema, get/set, migrations
│  ├─ selectors.js       // resolution + heuristics + test
│  ├─ inserter.js        // framework-safe insert (input/textarea/contenteditable)
│  ├─ sender.js          // button/Enter send + verification
│  ├─ conversation.js    // conversation-key strategies
│  ├─ stateMachine.js    // §11
│  ├─ messaging.js       // typed envelopes
│  └─ indicator.js       // on-page badge
├─ _locales/en/messages.json
├─ icons/ (16,32,48,128)
├─ test/                 // unit tests for pure modules
└─ README.md             // build, load-unpacked, discovery checklist (§9.1)
```

Tooling: plain ES modules are sufficient; optionally bundle with esbuild/Vite. Include `webextension-polyfill`. Provide npm scripts: `build`, `zip:chrome`, `zip:firefox`, `test`.

---

## 18. Packaging & distribution

- **Chrome Web Store / Edge Add-ons:** justify each permission in the listing — `storage` (save the message + settings), `scripting`+`activeTab` (manual send & selector test on the current tab), host permissions (limited to Tochato). Provide a clear privacy disclosure: no data collection, no remote code, purpose = personal quick-reply on one site. Narrow host permissions to the smallest working set discovered in §9.1 to ease review.
- **Firefox AMO:** provide `gecko.id`; note source if bundled/minified.
- Keep the store description honest about function (auto-inserts and sends a preset message on Tochato) and about the built-in anti-duplicate safeguards.

---

## 19. Assumptions & open questions

Resolve these during §9.1; each has a safe default so implementation can proceed.

1. **Chat-app origin & iframe?** Assumed same-family origin under `*.tochato.com`, possibly iframed → default `all_frames:true` + wildcard host permission. **Confirm and narrow.**
2. **Input control type?** Assumed possibly a framework-controlled `textarea` or `contenteditable` → both insertion paths implemented (§9.4).
3. **Send trigger?** Assumed either a send button or Enter-to-send → `auto` method with fallback (§9.5).
4. **Conversation identity signal?** Assumed a URL/header/system-message marker exists → strategy is configurable (§9.6); default `url`.
5. **"Chat box is selected" = focus?** Interpreted as focus/click on the input. If the user instead means "when a new match/room opens," the conversation-key change (§9.6) already covers that; the manual button covers deterministic cases. Both are supported, so no ambiguity remains in behavior.

---

## 20. Summary of what "done" means

The extension is complete when: a user can type one message and flip one switch (the two explicitly requested features); focusing the Tochato chat input then inserts and sends that message exactly once per conversation, with a visible cancel window, a global cooldown, and a hard off switch; selectors resolve heuristically but are user-overridable; and all 20 acceptance criteria pass on Chromium and Firefox with zero network activity. Any environment-specific unknown (§9.1, §19) is either resolved and encoded as a default or exposed as a setting — never hard-coded as a guess.
