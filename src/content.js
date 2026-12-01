// Content script for Reddit and X. Finds compose boxes, shows AI suggestions for the
// participant's condition, and sends behavioral events to the background worker.
// Listeners are attached once at the document level in the capture phase and read the real
// target from composedPath(), so they keep working when the sites re-render or move their
// editors inside open shadow roots.
(() => {
  if (window.__composeTrace) return;
  window.__composeTrace = true;

  const SITE = location.hostname.endsWith('reddit.com') ? 'reddit'
    : (location.hostname === 'x.com' || location.hostname.endsWith('.x.com')) ? 'x'
    : 'test';

  // Submit buttons per site. Selectors break when sites redesign; keep them in one place.
  const SUBMIT = {
    reddit: { selectors: ['button[type="submit"]', 'button[slot="submit-button"]'], labels: /^(comment|reply|post|save)$/i },
    x: { selectors: ['[data-testid="tweetButton"]', '[data-testid="tweetButtonInline"]'], labels: /^(post|reply|post all)$/i },
    test: { selectors: ['button[type="submit"]', '[data-testid="tweetButtonInline"]'], labels: /^(comment|post|reply)$/i },
  };

  let settings = { suggestAfterPauseMs: 1200, suggestMinChars: 15, logSubmittedText: true };
  let enrolled = false;
  let condition = null;

  const send = (msg) => new Promise((resolve) => {
    try { chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; resolve(r); }); } catch { resolve(null); }
  });
  const refresh = async () => {
    const s = await send({ type: 'getState' });
    if (!s) return;
    enrolled = Boolean(s.participant) && !s.withdrawn && !s.paused;
    condition = s.participant?.condition ?? null;
    if (s.content) settings = s.content;
  };
  refresh();
  chrome.storage.onChanged.addListener(refresh);

  // ---------- compose box detection ----------
  function composeRoot(node) {
    let el = node && node.nodeType === 1 ? node : node?.parentElement;
    if (!el || el.closest?.('compose-trace-chip')) return null;
    if (el.tagName === 'TEXTAREA') return el.readOnly || el.disabled ? null : el;
    if (!el.isContentEditable) return null;
    // climb to the outermost editable element (the editor root)
    while (el.parentElement && el.parentElement.isContentEditable) el = el.parentElement;
    return el;
  }
  const targetOf = (e) => composeRoot(e.composedPath ? e.composedPath()[0] : e.target);
  const textOf = (el) => (el.tagName === 'TEXTAREA' ? el.value : el.innerText || '').replace(/​/g, '').replace(/\n$/, '');

  const sessions = new WeakMap();
  let active = null; // the session most recently focused

  function newSession(el) {
    const len = textOf(el).length;
    return {
      el, id: crypto.randomUUID(), seq: 0, startedAt: performance.now(), lastLen: len,
      typed: 0, deleted: 0, pastes: 0, pasted: 0, shown: 0, accepted: 0, dismissed: 0,
      typedSinceInput: 0, deletedSinceInput: 0, lastAcceptLen: null, typedAfterAccept: 0,
      current: null, idleTimer: null, inputTimer: null, lastActiveAt: Date.now(),
    };
  }

  function log(s, event_type, payload = {}) {
    if (!enrolled) return;
    s.seq += 1;
    send({ type: 'log', event: { session_id: s.id, site: SITE, event_type, seq: s.seq, client_ts: new Date().toISOString(), payload } });
  }

  function sessionFor(el, { create = true } = {}) {
    let s = sessions.get(el);
    if (!s && create) {
      s = newSession(el);
      sessions.set(el, s);
      log(s, 'compose_start', { initial_length: s.lastLen, editor: el.tagName === 'TEXTAREA' ? 'textarea' : 'contenteditable' });
    }
    return s;
  }

  // ---------- suggestion chip (shadow DOM so the site's CSS cannot touch it) ----------
  const host = document.createElement('compose-trace-chip');
  host.style.cssText = 'position:fixed;z-index:2147483647;display:none;left:0;top:0;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      .chip { font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; color: #14181f; background: #fff;
        border: 1px solid #c9d2e3; border-radius: 10px; box-shadow: 0 6px 24px rgba(20,24,31,.16);
        padding: 10px 12px; max-width: 460px; display: grid; gap: 8px; }
      .label { font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: #3756c9; }
      .text { color: #2a3140; }
      .row { display: flex; gap: 8px; }
      button { font: 600 12px system-ui, sans-serif; border-radius: 6px; padding: 5px 10px; cursor: pointer; border: 1px solid #c9d2e3; background: #f4f6fa; color: #14181f; }
      button.primary { background: #3756c9; border-color: #3756c9; color: #fff; }
      kbd { font: 11px ui-monospace, monospace; opacity: .8; margin-left: 4px; }
      @media (prefers-color-scheme: dark) {
        .chip { background: #1b2130; color: #e8ecf3; border-color: #344057; } .text { color: #c9d1de; }
        button { background: #252d3f; color: #e8ecf3; border-color: #344057; } .label { color: #8fa8ff; }
        button.primary { background: #5b78e0; border-color: #5b78e0; } }
    </style>
    <div class="chip" role="dialog" aria-label="Writing suggestion">
      <span class="label" id="label">Suggestion</span>
      <span class="text" id="text"></span>
      <div class="row"><button class="primary" id="accept" type="button">Insert<kbd>Tab</kbd></button><button id="dismiss" type="button">Dismiss<kbd>Esc</kbd></button></div>
    </div>`;
  const attachHost = () => { if (!host.isConnected) document.documentElement.appendChild(host); };

  // keep focus in the editor when the chip's buttons are pressed
  root.addEventListener('mousedown', (e) => e.preventDefault());
  root.getElementById('accept').addEventListener('click', () => active && accept(active));
  root.getElementById('dismiss').addEventListener('click', () => active && dismiss(active, 'button'));

  function place(s) {
    const r = s.el.getBoundingClientRect();
    const below = r.bottom + 8;
    host.style.left = `${Math.max(8, Math.min(r.left, innerWidth - 476))}px`;
    host.style.top = below + 120 < innerHeight ? `${below}px` : `${Math.max(8, r.top - 128)}px`;
  }
  function showChip(s, sug) {
    attachHost();
    root.getElementById('label').textContent = sug.kind === 'note' ? 'Another angle' : 'Suggestion';
    root.getElementById('text').textContent = sug.text.trim();
    place(s);
    host.style.display = 'block';
  }
  function hideChip() { host.style.display = 'none'; }
  addEventListener('scroll', () => { if (active?.current) place(active); }, true);
  addEventListener('resize', () => { if (active?.current) place(active); });

  async function requestSuggestion(s) {
    if (!enrolled || !condition || condition === 'control') return;
    const text = textOf(s.el);
    if (text.trim().length < settings.suggestMinChars) return;
    const sug = await send({ type: 'suggest', text, site: SITE });
    // drop stale answers: the writer kept typing or moved on while we waited
    if (!sug || !sug.text || textOf(s.el) !== text || active !== s || document.activeElement === document.body) return;
    flushInput(s);
    s.current = { id: crypto.randomUUID(), ...sug };
    s.shown += 1;
    showChip(s, sug);
    log(s, 'suggestion_shown', { suggestion_id: s.current.id, kind: sug.kind, source: sug.source, suggestion_length: sug.text.length, suggestion_text: sug.text, draft_length: text.length });
  }

  function insertText(el, text) {
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      el.setSelectionRange(el.value.length, el.value.length);
      if (!document.execCommand('insertText', false, text)) {
        el.setRangeText(text, el.value.length, el.value.length, 'end');
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      return;
    }
    // contenteditable editors (Draft.js on X, Lexical on Reddit) listen for beforeinput and
    // input; execCommand fires both, so the site's own state stays in sync with the DOM
    const sel = getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('insertText', false, text);
  }

  function accept(s) {
    const sug = s.current;
    if (!sug) return;
    const draft = textOf(s.el);
    // spacing: never double a space, never glue a new word onto the last one
    const needsSpace = draft && !/\s$/.test(draft);
    let text = sug.kind === 'note' ? sug.text.trim() : sug.text.replace(/^\s+/, '');
    if (needsSpace && !(sug.kind === 'continuation' && /^[,.;:!?)]/.test(text))) text = ' ' + text;
    s.current = null;
    hideChip();
    s.suppressInput = true;
    insertText(s.el, text);
    s.suppressInput = false;
    s.lastLen = textOf(s.el).length;
    s.accepted += 1;
    s.lastAcceptLen = s.lastLen;
    s.typedAfterAccept = 0;
    log(s, 'suggestion_accepted', { suggestion_id: sug.id, kind: sug.kind, inserted_length: text.length, draft_length: s.lastLen });
  }

  function dismiss(s, reason) {
    const sug = s.current;
    if (!sug) return;
    s.current = null;
    s.dismissed += 1;
    hideChip();
    log(s, 'suggestion_dismissed', { suggestion_id: sug.id, kind: sug.kind, reason });
  }

  // One input snapshot per pause in typing, instead of one row per keystroke.
  function flushInput(s) {
    clearTimeout(s.inputTimer);
    if (!s.typedSinceInput && !s.deletedSinceInput) return;
    log(s, 'input', { length: s.lastLen, chars_added: s.typedSinceInput, chars_deleted: s.deletedSinceInput });
    s.typedSinceInput = 0; s.deletedSinceInput = 0;
  }

  function submit(s, via) {
    clearTimeout(s.idleTimer);
    flushInput(s);
    if (s.current) dismiss(s, 'submitted');
    const text = textOf(s.el);
    const payload = {
      via, final_length: text.length, chars_added: s.typed, chars_deleted: s.deleted, pastes: s.pastes, pasted_chars: s.pasted,
      suggestions_shown: s.shown, suggestions_accepted: s.accepted, suggestions_dismissed: s.dismissed,
      chars_added_after_last_accept: s.lastAcceptLen === null ? null : s.typedAfterAccept,
      duration_ms: Math.round(performance.now() - s.startedAt),
    };
    if (settings.logSubmittedText) payload.text = text;
    log(s, 'submit', payload);
    sessions.delete(s.el); // the box may be reused for the next reply; that is a new session
    if (active === s) active = null;
  }

  // ---------- listeners ----------
  document.addEventListener('focusin', (e) => {
    const el = targetOf(e);
    if (!el) return;
    const s = sessionFor(el);
    if (active && active !== s && active.current) dismiss(active, 'blur');
    active = s;
    s.lastActiveAt = Date.now();
  }, true);

  document.addEventListener('input', (e) => {
    const el = targetOf(e);
    if (!el) return;
    const s = sessionFor(el);
    active = s; s.lastActiveAt = Date.now();
    if (s.suppressInput) return;
    const len = textOf(el).length;
    const d = len - s.lastLen;
    s.lastLen = len;
    if (d > 0) { s.typed += d; s.typedSinceInput += d; if (s.lastAcceptLen !== null) s.typedAfterAccept += d; }
    if (d < 0) { s.deleted -= d; s.deletedSinceInput -= d; }
    if (s.current) dismiss(s, 'kept_typing');
    clearTimeout(s.inputTimer);
    s.inputTimer = setTimeout(() => flushInput(s), 3000);
    clearTimeout(s.idleTimer);
    s.idleTimer = setTimeout(() => requestSuggestion(s), settings.suggestAfterPauseMs);
  }, true);

  document.addEventListener('paste', (e) => {
    const el = targetOf(e);
    if (!el) return;
    const s = sessionFor(el);
    const n = (e.clipboardData?.getData('text') || '').length;
    s.pastes += 1; s.pasted += n;
    log(s, 'paste', { pasted_length: n });
  }, true);

  document.addEventListener('keydown', (e) => {
    const s = active;
    if (!s) return;
    if (s.current && e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault(); e.stopImmediatePropagation(); accept(s); return;
    }
    if (s.current && e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); dismiss(s, 'escape'); return; }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && targetOf(e) === s.el) submit(s, 'keyboard');
  }, true);

  document.addEventListener('click', (e) => {
    const s = active;
    if (!s || Date.now() - s.lastActiveAt > 10 * 60 * 1000) return;
    const cfg = SUBMIT[SITE];
    const btn = e.composedPath().find((n) => n.nodeType === 1 && (n.tagName === 'BUTTON' || n.getAttribute?.('role') === 'button'));
    if (!btn) return;
    const bySelector = cfg.selectors.some((sel) => btn.matches(sel));
    const byLabel = cfg.labels.test((btn.textContent || '').trim());
    if ((bySelector || byLabel) && textOf(s.el).trim().length) submit(s, 'button');
  }, true);

  // ---------- diagnostics for the popup: is this page still recognisable? ----------
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== 'diagnostics') return false;
    const boxes = document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""]').length;
    const buttons = SUBMIT[SITE].selectors.reduce((n, sel) => n + document.querySelectorAll(sel).length, 0);
    sendResponse({ site: SITE, composeBoxes: boxes, submitButtons: buttons, activeSession: Boolean(active) });
    return false;
  });
})();
