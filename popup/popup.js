import { CONFIG } from '../src/config.js';

const $ = (id) => document.getElementById(id);
const msg = (m) => chrome.runtime.sendMessage(m);
let confirmWithdraw = false;

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(iso).toLocaleString();
}

function render(st) {
  $('notEnrolled').hidden = Boolean(st.participant) || st.withdrawn;
  $('enrolled').hidden = !st.participant || st.withdrawn;
  $('withdrawn').hidden = !st.withdrawn;
  const pill = $('status');
  if (st.withdrawn) { pill.textContent = 'Withdrawn'; pill.className = 'pill'; return; }
  if (!st.participant) { pill.textContent = 'Not joined'; pill.className = 'pill'; return; }
  pill.textContent = st.paused ? 'Paused' : 'Recording';
  pill.className = 'pill ' + (st.paused ? 'off' : 'on');
  $('pid').textContent = st.participant.id.slice(0, 8);
  $('armLabel').hidden = $('arm').hidden = !CONFIG.SHOW_CONDITION;
  $('arm').textContent = st.participant.condition;
  $('source').textContent = st.suggestionSource === 'llm' ? 'Study server' : 'Demo text';
  $('queued').textContent = st.queued;
  $('sent').textContent = st.uploadConfigured ? (st.sync.sent || 0) : 'upload off';
  $('last').textContent = st.uploadConfigured ? ago(st.sync.lastOkAt) : 'set SUPABASE_URL';
  $('pause').textContent = st.paused ? 'Resume recording' : 'Pause recording';
  $('note').textContent = st.sync.lastError ? `Last upload error: ${st.sync.lastError}` : '';
}

async function diagnostics() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    const d = await chrome.tabs.sendMessage(tab.id, { type: 'diagnostics' });
    if (!d) return;
    $('diag').hidden = false;
    $('diagText').textContent = `On this ${d.site} page: ${d.composeBoxes} writing box${d.composeBoxes === 1 ? '' : 'es'} and ${d.submitButtons} submit button${d.submitButtons === 1 ? '' : 's'} recognised.`;
  } catch { /* not a Reddit or X tab */ }
}

$('openConsent').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('onboarding/onboarding.html') }));
$('pause').addEventListener('click', async () => {
  const st = await msg({ type: 'getState' });
  render(await msg({ type: 'setPaused', paused: !st.paused }));
});
$('flush').addEventListener('click', async () => {
  const r = await msg({ type: 'flush' });
  render(r.state);
  $('note').textContent = r.ok ? `Uploaded ${r.sent} events.` : `Not uploaded: ${r.reason}`;
});
$('copy').addEventListener('click', async () => {
  const rows = await msg({ type: 'exportLocal' });
  try { await navigator.clipboard.writeText(JSON.stringify(rows, null, 2)); $('note').textContent = `Copied ${rows.length} events as JSON.`; }
  catch { $('note').textContent = 'Copy was blocked by the browser.'; }
});
$('withdraw').addEventListener('click', async () => {
  if (!confirmWithdraw) {
    confirmWithdraw = true;
    $('withdraw').textContent = 'Click again to withdraw';
    return;
  }
  render(await msg({ type: 'withdraw' }));
});

msg({ type: 'getState' }).then(render);
diagnostics();
