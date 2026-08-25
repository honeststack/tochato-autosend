/**
 * Mock chat app — the local stand-in for the live site (README step 3).
 *
 * It reproduces the three composer shapes the extension has to survive, and is
 * deliberately hostile in the ways real chat apps are:
 *
 *   plain       <textarea> + a send button. The easy case.
 *   controlled  an <input> behind a React-style value tracker. Sending reads
 *               the FRAMEWORK's state, not the DOM value — so setting .value
 *               without dispatching `input` sends stale text, exactly as it
 *               would on a real controlled input.
 *   editable    a strict contenteditable editor (Lexical/Slate shaped). It
 *               keeps its own model and accepts changes ONLY from trusted
 *               input events (execCommand) or a paste event; untrusted DOM
 *               mutation is reverted. This is what breaks naive insertion.
 *   iframe      the plain variant hosted in a same-origin iframe, to prove
 *               `all_frames` works and only ONE badge appears.
 *
 * The conversation key changes via the URL hash, so the default 'url' strategy
 * has something real to detect.
 */
(function () {
  const params = new URLSearchParams(location.search);
  const variant = params.get('variant') || 'plain';
  const framed = params.get('framed') === '1';

  const el = (id) => document.getElementById(id);
  const state = {
    partner: 1,
    model: '', // the "framework" state for controlled/editable variants
    tracker: null
  };

  // ------------------------------------------------------------ harness log

  function harness(kind, detail) {
    const target = framed ? (window.parent.document.getElementById('harnessLog') || null) : el('harnessLog');
    if (!target) return;
    const row = document.createElement('div');
    row.className = 'log-row';
    const time = document.createElement('time');
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    time.textContent = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    const k = document.createElement('span');
    k.className = 'kind';
    k.textContent = kind;
    const v = document.createElement('span');
    v.textContent = detail;
    row.append(time, k, v);
    target.prepend(row);
  }

  // ------------------------------------------------------------- messages

  function addMessage(text, direction) {
    const wrap = el('messages');
    const bubble = document.createElement('div');
    bubble.className = 'bubble ' + direction;
    bubble.textContent = text;
    wrap.appendChild(bubble);
    wrap.scrollTop = wrap.scrollHeight;
  }

  function addSystem(text) {
    const wrap = el('messages');
    const line = document.createElement('div');
    line.className = 'system';
    line.textContent = text;
    wrap.appendChild(line);
    wrap.scrollTop = wrap.scrollHeight;
  }

  // -------------------------------------------------------------- composers

  function currentText() {
    if (variant === 'plain') {
      const node = document.querySelector('textarea.composer');
      return node ? node.value : '';
    }
    // Both other variants read framework state, not the DOM.
    return state.model;
  }

  function clearComposer() {
    if (variant === 'plain') {
      const node = document.querySelector('textarea.composer');
      if (node) node.value = '';
    } else if (variant === 'controlled') {
      const node = document.querySelector('input.composer');
      if (node) {
        state.model = '';
        if (state.tracker) state.tracker.setValue('');
        node.value = '';
      }
    } else {
      const node = document.querySelector('div.composer');
      if (node) {
        state.model = '';
        node.textContent = '';
      }
    }
  }

  function doSend(via) {
    const text = currentText().trim();
    if (!text) {
      harness('send', `rejected (composer empty as far as the app is concerned) via ${via}`);
      return;
    }
    addMessage(text, 'out');
    clearComposer();
    harness('send', `accepted "${text.slice(0, 60)}" via ${via}`);
  }

  function buildPlain(wrap) {
    const area = document.createElement('textarea');
    area.className = 'composer';
    area.rows = 2;
    area.placeholder = 'Say something…';
    area.setAttribute('aria-label', 'Message');
    area.addEventListener('keydown', onComposerKeydown);
    wrap.appendChild(area);
    return area;
  }

  function buildControlled(wrap) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'composer';
    input.placeholder = 'Say something…';
    input.setAttribute('aria-label', 'Message');

    // A React-style value tracker: the framework only believes a change
    // happened when an `input` event arrives AND the tracked value differs.
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    let tracked = '';
    Object.defineProperty(input, 'value', {
      configurable: true,
      get() {
        return desc.get.call(this);
      },
      set(v) {
        desc.set.call(this, v);
      }
    });
    state.tracker = { getValue: () => tracked, setValue: (v) => (tracked = v) };

    input.addEventListener('input', () => {
      const domValue = desc.get.call(input);
      if (domValue === tracked) {
        harness('framework', 'input event ignored — tracker already had this value');
        return;
      }
      tracked = domValue;
      state.model = domValue;
      harness('framework', `state updated to "${domValue.slice(0, 40)}"`);
    });
    input.addEventListener('keydown', onComposerKeydown);
    wrap.appendChild(input);
    return input;
  }

  function buildEditable(wrap) {
    const box = document.createElement('div');
    box.className = 'composer editable';
    box.contentEditable = 'true';
    box.setAttribute('role', 'textbox');
    box.setAttribute('aria-label', 'Message');
    box.dataset.placeholder = 'Say something…';

    // Strict editor: model changes only from a trusted input event or a paste.
    box.addEventListener('paste', (e) => {
      e.preventDefault();
      const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
      state.model = text;
      box.textContent = text;
      harness('editor', `accepted paste "${text.slice(0, 40)}"`);
    });

    box.addEventListener('input', (e) => {
      if (!e.isTrusted) {
        // A synthetic input event means someone mutated our DOM behind our
        // back. A real Lexical/Slate reconciler would overwrite it; so do we.
        box.textContent = state.model;
        harness('editor', 'rejected untrusted DOM mutation — reverted to model');
        return;
      }
      state.model = box.textContent;
      harness('editor', `model updated to "${state.model.slice(0, 40)}"`);
    });

    box.addEventListener('keydown', onComposerKeydown);
    wrap.appendChild(box);
    return box;
  }

  function onComposerKeydown(e) {
    if (e.key !== 'Enter') return;
    if (!el('enterSends').checked) return;
    if (e.shiftKey) {
      harness('key', 'Shift+Enter — newline, not a send');
      return;
    }
    e.preventDefault();
    harness('key', `Enter received (isTrusted=${e.isTrusted})`);
    doSend('Enter key');
  }

  function buildComposer() {
    const wrap = el('composerWrap');
    wrap.textContent = '';
    state.model = '';
    state.tracker = null;

    if (variant === 'iframe' && !framed) {
      const frame = document.createElement('iframe');
      frame.className = 'chatFrame';
      frame.title = 'Chat';
      frame.src = 'index.html?variant=plain&framed=1' + location.hash;
      wrap.appendChild(frame);
      return;
    }

    const row = document.createElement('div');
    row.className = 'composerRow';
    wrap.appendChild(row);

    if (variant === 'controlled') buildControlled(row);
    else if (variant === 'editable') buildEditable(row);
    else buildPlain(row);

    if (!el('hideButton').checked) {
      const button = document.createElement('button');
      button.className = 'sendBtn';
      button.type = 'button';
      button.setAttribute('aria-label', 'Send');
      button.textContent = 'Send';
      button.addEventListener('click', (e) => {
        harness('click', `send button clicked (isTrusted=${e.isTrusted})`);
        doSend('send button');
      });
      row.appendChild(button);
    }
  }

  // ---------------------------------------------------------- conversations

  function nextStranger() {
    state.partner += 1;
    location.hash = '#/room/' + state.partner;
    el('partnerName').textContent = 'Stranger #' + state.partner;
    el('messages').textContent = '';
    // The system-message strategy keys off exactly this kind of line.
    addSystem('You are now chatting with a random stranger. Say hi!');
    buildComposer();
    harness('app', 'new conversation — hash is now ' + location.hash);
  }

  function receiveMessage() {
    addMessage('hey there', 'in');
    harness('app', 'inbound message added (.bubble.in)');
  }

  // ------------------------------------------------------------------ init

  function init() {
    if (framed) {
      document.body.classList.add('framed');
    }
    el('variantSelect').value = variant;
    el('variantLabel').textContent = ' · ' + variant + (framed ? ' (in frame)' : '');
    el('variantSelect').addEventListener('change', (e) => {
      const next = new URLSearchParams(location.search);
      next.set('variant', e.target.value);
      location.search = next.toString();
    });
    el('hideButton').addEventListener('change', buildComposer);
    el('nextBtn').addEventListener('click', nextStranger);
    el('inboundBtn').addEventListener('click', receiveMessage);

    if (!location.hash) location.hash = '#/room/1';
    addSystem('You are now chatting with a random stranger. Say hi!');
    buildComposer();
    harness('app', `ready — variant=${variant}`);
  }

  init();
})();
