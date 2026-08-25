/**
 * indicator.js — the on-page status badge (design section 7.3 / FR-15).
 *
 * Rendered in a closed-ish shadow root so the site's CSS cannot restyle it and
 * ours cannot leak out. Built exclusively with textContent + DOM APIs; never
 * innerHTML (section 15).
 *
 * Review item 2: only the top frame ever renders one. Frames that own the chat
 * input relay their status up through the background instead, so a framed chat
 * app produces one badge rather than one per frame.
 *
 * Review item 10: the countdown is NOT announced every second. Screen readers
 * get one announcement when the send is armed and one when it resolves.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TAS = Object.assign(root.TAS || {}, { indicator: api });
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  const HOST_ID = 'tochato-autosend-indicator';

  const COLORS = {
    Off: '#6b7280',
    Idle: '#3b82f6',
    'Inserting…': '#8b5cf6',
    Armed: '#f59e0b',
    'Sending…': '#8b5cf6',
    Sent: '#10b981',
    Skipped: '#6b7280',
    Cancelled: '#6b7280',
    Cooldown: '#6b7280',
    Error: '#ef4444'
  };

  const CSS = `
    :host { all: initial; }
    .pill {
      position: fixed;
      z-index: 2147483600;
      display: flex;
      align-items: center;
      gap: 8px;
      max-width: 280px;
      padding: 7px 11px;
      border-radius: 999px;
      font: 500 12px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      color: #f9fafb;
      background: rgba(17, 24, 39, 0.92);
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.28);
      border: 1px solid rgba(255, 255, 255, 0.12);
      cursor: default;
      user-select: none;
      transition: opacity 140ms ease, transform 140ms ease;
    }
    .pill[data-cancellable="true"] { cursor: pointer; }
    .pill[data-cancellable="true"]:hover { background: rgba(31, 41, 55, 0.97); }
    .dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: var(--tas-dot, #6b7280);
      flex: 0 0 auto;
    }
    .pill[data-state="Armed"] .dot { animation: tas-pulse 1s ease-in-out infinite; }
    .text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .hint { opacity: 0.72; font-weight: 400; }
    .sr {
      position: absolute; width: 1px; height: 1px;
      margin: -1px; padding: 0; overflow: hidden;
      clip: rect(0 0 0 0); white-space: nowrap; border: 0;
    }
    @keyframes tas-pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
    @media (prefers-reduced-motion: reduce) {
      .pill { transition: none; }
      .pill[data-state="Armed"] .dot { animation: none; }
    }
  `;

  function positionStyle(pill, position, offset) {
    const gap = 8 + (offset || 0);
    pill.style.top = pill.style.bottom = pill.style.left = pill.style.right = '';
    if (position === 'top-left') {
      pill.style.top = gap + 'px';
      pill.style.left = '8px';
    } else if (position === 'top-right') {
      pill.style.top = gap + 'px';
      pill.style.right = '8px';
    } else if (position === 'bottom-left') {
      pill.style.bottom = gap + 'px';
      pill.style.left = '8px';
    } else {
      pill.style.bottom = gap + 'px';
      pill.style.right = '8px';
    }
  }

  function create(doc, options) {
    options = options || {};
    const onCancel = options.onCancel || function () {};

    let host = doc.getElementById(HOST_ID);
    if (host) host.remove();

    host = doc.createElement('div');
    host.id = HOST_ID;
    // The host itself must never intercept clicks; only the pill does.
    host.style.cssText = 'all:initial;position:static;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = doc.createElement('style');
    style.textContent = CSS;

    const pill = doc.createElement('div');
    pill.className = 'pill';
    pill.style.pointerEvents = 'auto';
    pill.setAttribute('role', 'status');

    const dot = doc.createElement('span');
    dot.className = 'dot';
    const text = doc.createElement('span');
    text.className = 'text';
    const hint = doc.createElement('span');
    hint.className = 'hint';

    const live = doc.createElement('div');
    live.className = 'sr';
    live.setAttribute('aria-live', 'polite');
    live.setAttribute('aria-atomic', 'true');

    pill.append(dot, text, hint);
    shadow.append(style, pill, live);
    (doc.body || doc.documentElement).appendChild(host);

    let visible = true;
    let cancellable = false;
    let lastAnnounced = '';

    function announce(message) {
      if (!message || message === lastAnnounced) return;
      lastAnnounced = message;
      live.textContent = message;
    }

    pill.addEventListener('click', (e) => {
      if (!cancellable) return;
      e.preventDefault();
      e.stopPropagation();
      onCancel('click');
    });

    /**
     * Esc during the cancel window. Capture phase, because chat apps bind Esc
     * themselves (review: "you'll be fighting the site's own handler") and we
     * want ours to win without swallowing Esc when nothing is armed.
     */
    function onKeyDown(e) {
      if (e.key !== 'Escape' || !cancellable) return;
      e.preventDefault();
      e.stopPropagation();
      onCancel('escape');
    }
    doc.addEventListener('keydown', onKeyDown, true);

    /**
     * FR-15: never cover the site's own input or send button. If we overlap
     * either, nudge upward until we don't (bounded, so we can't walk away).
     */
    function avoidOverlap(rects, position) {
      let offset = 0;
      for (let attempt = 0; attempt < 6; attempt++) {
        positionStyle(pill, position, offset);
        const mine = pill.getBoundingClientRect();
        const collides = (rects || []).some(
          (r) =>
            r &&
            r.width > 0 &&
            mine.left < r.right &&
            mine.right > r.left &&
            mine.top < r.bottom &&
            mine.bottom > r.top
        );
        if (!collides) return offset;
        offset += Math.ceil(mine.height) + 10;
      }
      return offset;
    }

    return {
      host,
      get element() {
        return pill;
      },
      setPosition(position, avoidRects) {
        avoidOverlap(avoidRects, position);
      },
      setVisible(next) {
        visible = !!next;
        host.style.display = visible ? '' : 'none';
      },
      /**
       * state: one of INDICATOR_TEXT's values. `countdown` is seconds
       * remaining while ARMED; `detail` is the short reason suffix.
       */
      render(view) {
        const state = view.state || 'Idle';
        pill.dataset.state = state;
        pill.style.setProperty('--tas-dot', COLORS[state] || '#6b7280');
        cancellable = !!view.cancellable;
        pill.dataset.cancellable = String(cancellable);

        let label = state;
        if (state === 'Armed' && typeof view.countdown === 'number') {
          label = `Sending in ${view.countdown}…`;
        }
        text.textContent = label;
        hint.textContent = cancellable
          ? '· click or Esc to cancel'
          : view.detail
            ? '· ' + view.detail
            : '';
        pill.setAttribute(
          'aria-label',
          `Tochato auto-send: ${label}${view.detail ? ', ' + view.detail : ''}`
        );

        // One announcement per meaningful transition, not per countdown tick.
        if (state === 'Armed' && view.announceArm) {
          announce(
            `Auto-send armed, sending in ${view.countdown} seconds. Press Escape to cancel.`
          );
        } else if (state !== 'Armed') {
          if (['Sent', 'Cancelled', 'Error', 'Skipped', 'Off'].indexOf(state) >= 0) {
            announce(`Auto-send ${state.toLowerCase()}${view.detail ? ': ' + view.detail : ''}`);
          } else {
            lastAnnounced = '';
          }
        }
      },
      destroy() {
        doc.removeEventListener('keydown', onKeyDown, true);
        host.remove();
      }
    };
  }

  return { HOST_ID, COLORS, create };
});
