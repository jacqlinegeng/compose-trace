// Service worker: owns participant identity, random assignment, the event queue, upload to
// Supabase, and suggestion requests. MV3 workers are stopped when idle, so all state lives in
// chrome.storage.local and every handler re-reads it.
import { CONFIG, EVENT_TYPES } from './config.js';
import { demoSuggestion, fetchSuggestion } from './suggest.js';

const VERSION = chrome.runtime.getManifest().version;
const store = chrome.storage.local;

// ---------- storage helpers (serialized so concurrent messages cannot drop events) ----------
let chain = Promise.resolve();
function locked(fn) {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}
const get = (keys) => store.get(keys);

// ---------- random assignment ----------
function assignCondition(conditions) {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return conditions[buf[0] % conditions.length];
}

async function enroll() {
  return locked(async () => {
    const { participant } = await get('participant');
    if (participant) return participant;
    const p = {
      id: crypto.randomUUID(),
      condition: assignCondition(CONFIG.CONDITIONS),
      consentVersion: CONFIG.CONSENT_VERSION,
      enrolledAt: new Date().toISOString(),
    };
    await store.set({ participant: p, paused: false, withdrawn: false, queue: [], log: [], sync: { sent: 0 } });
    return p;
  }).then(async (p) => {
    await postParticipant(p);
    await logEvent({ event_type: 'enrolled', site: 'extension', session_id: null, seq: 0, payload: { consent_version: p.consentVersion } }, { force: true });
    return p;
  });
}

// ---------- logging ----------
async function logEvent(e, { force = false } = {}) {
  if (!EVENT_TYPES.includes(e.event_type)) return { ok: false, reason: 'unknown event type' };
  return locked(async () => {
    const { participant, paused, withdrawn, queue = [], log = [] } = await get(['participant', 'paused', 'withdrawn', 'queue', 'log']);
    if (!participant || withdrawn) return { ok: false, reason: 'not enrolled' };
    if (paused && !force) return { ok: false, reason: 'paused' };
    const row = {
      event_id: crypto.randomUUID(),
      participant_id: participant.id,
      condition: participant.condition,
      session_id: e.session_id ?? null,
      site: e.site ?? 'unknown',
      event_type: e.event_type,
      seq: Number.isInteger(e.seq) ? e.seq : 0,
      client_ts: e.client_ts ?? new Date().toISOString(),
      payload: e.payload ?? {},
      extension_version: VERSION,
    };
    queue.push(row);
    log.push(row);
    if (log.length > CONFIG.LOCAL_LOG_LIMIT) log.splice(0, log.length - CONFIG.LOCAL_LOG_LIMIT);
    await store.set({ queue, log });
    return { ok: true, queued: queue.length };
  }).then((r) => {
    if (r.ok && r.queued >= CONFIG.FLUSH_BATCH_SIZE) flush();
    return r;
  });
}

// ---------- upload ----------
const configured = () => Boolean(CONFIG.SUPABASE_URL && CONFIG.SUPABASE_ANON_KEY);
const headers = () => ({
  apikey: CONFIG.SUPABASE_ANON_KEY,
  authorization: `Bearer ${CONFIG.SUPABASE_ANON_KEY}`,
  'content-type': 'application/json',
  prefer: 'return=minimal',
});

// Returns 'ok', 'duplicate' (row already stored) or 'error'. PostgREST answers 409 for both a
// duplicate key (23505) and a missing participant (23503), so the error code decides.
async function insert(table, rows) {
  const res = await fetch(`${CONFIG.SUPABASE_URL}/rest/v1/${table}`, { method: 'POST', headers: headers(), body: JSON.stringify(rows) });
  if (res.status === 201) return 'ok';
  let code = null;
  try { code = (await res.json()).code; } catch { /* empty body */ }
  if (res.status === 409 && code === '23505') return 'duplicate';
  console.warn(`${table} insert`, res.status, code);
  return 'error';
}

async function postParticipant(p) {
  if (!configured()) return false;
  try {
    const r = await insert('participants', [{
      participant_id: p.id, condition: p.condition, consent_version: p.consentVersion,
      enrolled_at: p.enrolledAt, extension_version: VERSION,
    }]);
    const ok = r !== 'error';
    if (ok) await store.set({ participantSynced: true });
    return ok;
  } catch (err) { console.warn('participant insert failed', err); return false; }
}

let flushing = false;
async function flush() {
  if (flushing || !configured()) return { ok: false, reason: configured() ? 'busy' : 'not configured' };
  flushing = true;
  try {
    // events reference the participant row, so make sure it landed first
    const { participant, participantSynced } = await get(['participant', 'participantSynced']);
    if (participant && !participantSynced && !(await postParticipant(participant))) throw new Error('participant row not stored yet');
    let total = 0;
    // send in batches until the queue is empty or a batch fails
    for (;;) {
      const { queue = [] } = await get('queue');
      if (!queue.length) break;
      const batch = queue.slice(0, CONFIG.FLUSH_BATCH_SIZE);
      const delivered = new Set();
      const result = await insert('events', batch);
      if (result === 'ok') {
        batch.forEach((r) => delivered.add(r.event_id));
      } else if (result === 'duplicate') {
        // Some rows already landed on an earlier attempt that timed out. Retry one by one and
        // count a duplicate as delivered, so one repeated row can never block the queue.
        for (const r of batch) {
          if ((await insert('events', [r])) !== 'error') delivered.add(r.event_id);
        }
      } else {
        throw new Error('events upload failed');
      }
      await locked(async () => {
        const cur = await get(['queue', 'sync']);
        const rest = (cur.queue || []).filter((r) => !delivered.has(r.event_id));
        const sync = { ...(cur.sync || {}), sent: (cur.sync?.sent || 0) + delivered.size, lastOkAt: new Date().toISOString(), lastError: null };
        await store.set({ queue: rest, sync });
      });
      total += delivered.size;
      if (delivered.size < batch.length) throw new Error('some events were not accepted');
    }
    return { ok: true, sent: total };
  } catch (err) {
    await locked(async () => {
      const { sync = {} } = await get('sync');
      await store.set({ sync: { ...sync, lastError: String(err.message || err), lastErrorAt: new Date().toISOString() } });
    });
    return { ok: false, reason: String(err.message || err) };
  } finally {
    flushing = false;
  }
}

// ---------- suggestions ----------
async function suggest({ text, site }) {
  const { participant, paused, withdrawn } = await get(['participant', 'paused', 'withdrawn']);
  if (!participant || paused || withdrawn || participant.condition === 'control') return null;
  if (CONFIG.SUGGEST_URL) {
    try {
      return await fetchSuggestion({ url: CONFIG.SUGGEST_URL, anonKey: CONFIG.SUPABASE_ANON_KEY, condition: participant.condition, text, site });
    } catch (err) {
      console.warn('suggestion endpoint failed, using demo text', err);
    }
  }
  return demoSuggestion(participant.condition, text);
}

// ---------- state for the popup and onboarding ----------
async function state() {
  const s = await get(['participant', 'paused', 'withdrawn', 'queue', 'sync', 'log']);
  return {
    participant: s.participant || null,
    paused: Boolean(s.paused),
    withdrawn: Boolean(s.withdrawn),
    queued: (s.queue || []).length,
    logged: (s.log || []).length,
    sync: s.sync || {},
    uploadConfigured: configured(),
    suggestionSource: CONFIG.SUGGEST_URL ? 'llm' : 'demo',
    version: VERSION,
    // settings the content script needs (it cannot import config.js as a classic script)
    content: {
      suggestAfterPauseMs: CONFIG.SUGGEST_AFTER_PAUSE_MS,
      suggestMinChars: CONFIG.SUGGEST_MIN_CHARS,
      logSubmittedText: CONFIG.LOG_SUBMITTED_TEXT,
    },
  };
}

async function setPaused(paused) {
  if (paused) await logEvent({ event_type: 'logging_paused', site: 'extension', payload: {} });
  await store.set({ paused });
  if (!paused) await logEvent({ event_type: 'logging_resumed', site: 'extension', payload: {} });
  return state();
}

async function withdraw() {
  await logEvent({ event_type: 'withdrawn', site: 'extension', payload: {} }, { force: true });
  await flush();
  await locked(async () => {
    const { participant } = await get('participant');
    // set the flag first so there is never a moment where the device looks un-enrolled
    await store.set({ withdrawn: true, withdrawnParticipantId: participant?.id ?? null });
    const keep = new Set(['withdrawn', 'withdrawnParticipantId']);
    await store.remove(Object.keys(await get(null)).filter((k) => !keep.has(k)));
  });
  return state();
}

// ---------- wiring ----------
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  chrome.alarms.create('flush', { periodInMinutes: CONFIG.FLUSH_EVERY_MINUTES });
  if (reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('onboarding/onboarding.html') });
});
chrome.runtime.onStartup.addListener(() => chrome.alarms.create('flush', { periodInMinutes: CONFIG.FLUSH_EVERY_MINUTES }));
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'flush') flush(); });

const handlers = {
  enroll: () => enroll().then(state),
  getState: () => state(),
  log: (m) => logEvent(m.event),
  suggest: (m) => suggest(m),
  setPaused: (m) => setPaused(Boolean(m.paused)),
  withdraw: () => withdraw(),
  flush: () => flush().then(async (r) => ({ ...r, state: await state() })),
  exportLocal: async () => (await get('log')).log || [],
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const h = handlers[msg?.type];
  if (!h) return false;
  Promise.resolve(h(msg)).then(sendResponse, (err) => sendResponse({ ok: false, error: String(err) }));
  return true; // keep the channel open for the async reply
});
