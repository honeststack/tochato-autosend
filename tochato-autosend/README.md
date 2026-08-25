# Tochato Auto-Message

A browser extension that inserts a preset message into the Tochato chat box and
sends it — one message field, one on/off switch. Built to the design spec in
`../tochato-autosend-extension-design.md`, with the corrections listed under
[Deviations from the spec](#deviations-from-the-spec).

Nothing sends until you turn it on. It ships off.

---

## Quick start

```bash
npm run icons      # regenerate icons/*.png (already committed)
npm test           # 68 tests: pure modules, background message routing, wiring
npm run build      # -> dist/chrome and dist/firefox
npm run build:dev  # same, plus http://localhost origins for the mock harness
npm run mock       # serve the mock chat app on http://localhost:8777
```

There is no bundler and no runtime dependency. The shared modules are UMD files
that work as classic content scripts, as `importScripts` in the service worker,
and as `require()` in Node tests.

### Load it

**Chrome / Edge / Brave** — `chrome://extensions` → Developer mode →
*Load unpacked* → select `dist/chrome`.

**Firefox** — `about:debugging#/runtime/this-firefox` → *Load Temporary Add-on*
→ select `dist/firefox/manifest.json`.

---

## Before it can work on the live site

The spec's `[MUST INSPECT]` step (section 9.1) is still open, because the real
chat origin and markup are not knowable from the public pages. The extension is
built to degrade gracefully until you resolve it, but two things need a real
look at the live app:

1. **The chat app's origin.** `manifest.json` covers `tochato.com` and
   `*.tochato.com`. If "Launch App" lands on a different domain, add it to both
   `host_permissions` and `content_scripts[0].matches`, rebuild, and add it to
   *Target sites* in the options page.
2. **The new-conversation signal.** The default strategy is `url`. If the room
   id is not in the URL, switch the strategy in the options page to `header`,
   `system`, or `custom` and set the matching selector.

Everything else is optional: leave the selector fields blank and the heuristics
take over. Use **Settings → Selectors → Test on active tab** to see, per frame,
what matched and what the heuristics would have picked.

### Discovery checklist

Open a live chat and note:

- [ ] The chat app's real origin, and whether the chat is in an iframe (and that
      iframe's origin).
- [ ] The composer: `<textarea>`, `<input>`, or `contenteditable`? If
      contenteditable, **which editor library** — Lexical, Slate, ProseMirror and
      Quill each only accept certain insertion methods.
- [ ] The send button's stable attribute (`aria-label`, `data-testid`, …), and
      whether Enter sends / Shift+Enter newlines.
- [ ] What marks a new conversation: URL change, partner-name element, or a
      "you're now chatting with…" system line.
- [ ] A selector that matches only *incoming* messages, if you want to use the
      "only send after they have said something" guard.

---

## The mock harness

`npm run mock` serves a local chat app that reproduces the three composer shapes
the extension has to survive. Build with `npm run build:dev` so the extension is
permitted on `localhost`, then visit:

| URL | What it tests |
|---|---|
| `http://localhost:8777/?variant=plain` | `<textarea>` + send button — the easy path |
| `http://localhost:8777/?variant=controlled` | React-style value tracker: sending reads *framework* state, so insertion that skips the `input` event sends stale text |
| `http://localhost:8777/?variant=editable` | Strict Lexical/Slate-shaped editor: accepts only trusted input events and paste, and **reverts** untrusted DOM mutation |
| `http://localhost:8777/?variant=iframe` | Chat inside an iframe — proves `all_frames` reaches it and that exactly one badge appears |

Controls: **Next stranger** changes the URL hash and emits a system line (both
conversation-key strategies get a real signal), **Receive a message** adds a
`.bubble.in` for the inbound guard, and there are toggles for *Enter sends* and
*No send button* so the FR-17 fallback path can be exercised.

The right-hand **Harness log** shows what the app actually accepted — insertion
strategy, whether the framework state updated, whether a send was taken. When
the extension and the harness disagree, that log is the ground truth.

---

## Manual test plan

Unit tests cover the pure logic (storage, migrations, guards, state machine,
selector matching, conversation keys). These are the browser-level criteria from
the spec's section 16 that need a human:

| # | Criterion | How |
|---|---|---|
| 1 | Default off + onboarding | Fresh install opens `options.html#welcome`; toolbar badge is blank |
| 2 | Body persists | Type a message, close the popup and the browser, reopen |
| 3 | Insert & send once | `?variant=plain`, enable, click **Next stranger** → one send after the countdown |
| 4 | Empty-input guard | Pre-type in the composer, then **Next stranger** → status `input-not-empty` |
| 5 | One send per conversation | Click into the box repeatedly → still one send |
| 6 | New conversation re-arms | **Next stranger** again → one more send |
| 7 | Cooldown | Hit **Next stranger** rapidly → extras logged as `cooldown` |
| 8 | Cancel window | During the countdown press Esc or click the badge → no send, text remains |
| 9 | Manual send | **Insert & send now** in the popup |
| 10 | Send-method fallback | Tick *No send button* → Enter path is used |
| 11 | Selector test | Settings → *Test on active tab* reports per-frame counts |
| 12 | Disable is immediate | Toggle off mid-countdown → send aborts, badge reads Off |
| 13 | Shortcut | `Alt+Shift+T` |
| 14 | Auto-disable | Set *Enter sends* off and remove the button → 3 failures disables it |
| 15 | Unicode | Send emoji + CJK + RTL text |
| 16 | Non-target site | On any other site: no badge, manual send disabled |
| 17 | Import/export | Export, reset, import — note the import deliberately lands with auto-send **off** |
| 18 | No network | DevTools → Network on the popup, options and service worker: zero requests |
| 19 | iframe | `?variant=iframe` → exactly one badge, and the send happens in the frame |
| 20 | Cross-browser | Repeat 1–14 on Firefox with `dist/firefox` |

The hostile variants are the ones worth your time: `controlled` and `editable`
are where insertion strategies actually get rejected, and they are the only
local proxy for whatever the live site turns out to be.

---

## Troubleshooting

**Nothing happens when I click the chat box.** Check the *Send when* dropdown in
the popup. If it reads "A new chat starts", clicking the box is not a trigger —
switch it to "I click the box, or a chat starts".

**Nothing happens at all, and there is no badge on the page.** Open the popup:
it names which of the three gates failed and offers the fix. In order, they are
the manifest origin (needs a rebuild), your *Target sites* list (one click), and
whether the content script is running in that tab at all — **it is not, in any
tab that was already open when you loaded or reloaded the extension.** Refresh
the tab.

**It sends once, then never again in that tab.** That is FR-12 working with the
wrong conversation signal. The default `url` strategy treats "the URL" as the
conversation identity, so if the site keeps one URL across every chat, every
chat looks like the same conversation. Fix it in Settings → Selectors → *New
conversation signal*:

| The site… | Use |
|---|---|
| puts a room/partner id in the URL | `url` (default) |
| shows the partner's name in a header | `header`, plus a selector for it |
| prints "You are now chatting with…" | `system` |
| rebuilds the chat box for each chat | `node` |

There is deliberately no "off" option here. FR-12 is the design's main
anti-duplicate safeguard, and disabling it would turn the extension into the
bulk-messaging tool section 1.5 says it must not be.

**The badge says `Skipped`.** Open *View log* in the popup — every skip records
its reason. The common ones: `input-not-empty` (FR-7 protecting text you typed),
`already-sent-here` (FR-12), `cooldown`, `daily-limit-reached`,
`no-message-body`.

**The badge counts down, then says `Error`.** Insertion or sending was rejected.
Run Settings → *Test on active tab* to see whether the chat box and send button
resolve at all, then set explicit selectors. If the box fills but nothing sends,
switch *Send method* to `Enter key only` or `Button only` — `auto` guesses.

## Architecture

```
manifest.json          Chrome MV3 (build rewrites it for Firefox)
background.js          Coordinator: the send-slot lock, counters, commands, badge
content.js             Per-frame flow: detect -> guard -> insert -> arm -> send
popup.html/.js         Message field + on/off switch + log
options.html/.js       Advanced settings, selector testing, import/export
lib/
  env.js               chrome/browser shim, orphan detection, async lock
  messaging.js         Typed message envelopes
  storage.js           Schema, defaults, migrations, area routing
  selectors.js         Resolution order, heuristics, match patterns
  inserter.js          Insertion strategies (execCommand / paste / mutation)
  sender.js            Button click / Enter key + send verification
  conversation.js      Conversation keys and the per-conversation done-set
  stateMachine.js      Guards and legal transitions, as pure functions
  indicator.js         On-page badge in a shadow root
  mainworld.js         Page-world insertion fallback
  i18n.js              Applies _locales strings to data-i18n elements
tools/                 build, icon generator, mock server
test/                  Unit tests + the mock chat harness
```

**Why the background owns sending.** Every frame in every tab runs the same
content script. Only the background can answer "is a send allowed right now?"
without a race, so `CLAIM_SEND_SLOT` is the single authorisation point: it
checks the cooldown and the volume caps under a lock, hands back a token, and
takes the cooldown optimistically so a second frame cannot claim during the
countdown. A cancelled send gives the cooldown back.

**Why only the top frame draws the badge.** With `all_frames: true` a framed
chat app would otherwise produce one badge per frame. Child frames relay their
status up through the background instead, and cancel requests relay back down to
whichever frame owns the live flow.

---

## Deviations from the spec

Six changes, from the design review. Each fixes something that would have been
expensive to change after the fact.

1. **Both triggers are on by default** (spec FR-4). Focus alone fires when you
   click the box *to type your own reply*, which is a real hazard. But
   conversation-change alone is worse in practice: it is completely silent on a
   site whose URL never changes between chats, and it breaks the behaviour
   people expect first — click the box, get the message. `trigger.mode`
   therefore defaults to `both`, guarded by FR-7 (empty box only) and FR-12
   (once per conversation), and is selectable from the popup. v1 installs keep
   `focus`; the v2 `conversation` default is promoted to `both` on migration.

2. **Frame roles are explicit** (spec section 8.1). One badge, one flow owner,
   relayed status. The spec set `all_frames: true` without assigning roles.

3. **The cooldown is enforced in the background under a lock** (spec section
   8.3). Content scripts reading `globalCooldownUntil` from storage is a
   check-then-act race across frames and tabs.

4. **Contenteditable insertion order is reversed** (spec section 9.4). A
   synthetic `beforeinput` is `isTrusted: false`, so the browser performs no
   default action and inserts nothing. The order is now `execCommand` → synthetic
   `paste` → DOM mutation, with a page-world retry behind it. The `editable`
   mock variant fails the spec's original order and passes this one.

5. **Firefox gets its own manifest** (spec section 12). Firefox MV3 does not
   accept `background.service_worker`; the build emits `background.scripts`.

6. **Volume caps exist** (new). The spec's cooldown bounds the *rate*, not the
   total: 8 seconds between sends still allows roughly 450 messages an hour.
   `limits.dailyMaxSends` (default 50) and `limits.maxConsecutiveAutoSends`
   (default 10) bound the volume, which is what section 1.5 actually asks for.

Smaller fixes: `storage.session` access level is opened to content scripts (its
default excludes them and reads silently return empty); message bodies never go
into `storage.sync`, whose per-item quota they can exceed; the countdown is
announced to screen readers once rather than every second; Esc is captured in
the capture phase because chat apps bind it themselves; and orphaned content
scripts after an extension reload tear themselves down instead of throwing.

---

## Privacy and scope

No network requests, no telemetry, no server. Settings and the 20-entry action
log stay in this browser. The log records only what the extension itself did —
never message content from anyone else.

This is a personal quick-reply tool for one site. It sends at most once per
conversation, holds a minimum gap between sends, stops at a daily cap, and shows
a countdown you can cancel. Those are load-bearing, not polish.

One setting worth knowing about: **Settings → When should it send? → "Only send
after they have said something"**. Turning it on means the extension replies
rather than opens, which is a meaningfully different thing to be doing on a
talk-to-strangers site. It needs an "incoming message" selector, and it refuses
to guess one — if it is unset, sending is skipped rather than fired blind.

You are responsible for following Tochato's terms of service and for not
messaging people who do not want it.
