// End to end test: loads the unpacked extension in Chromium, joins the study, writes in a
// textarea and a contenteditable editor under each condition, and checks what reaches a mock
// Supabase. Run with:  node test/e2e.mjs   (needs the playwright package)
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright'); // works with a local or global install
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8788;
const BASE = `http://localhost:${PORT}`;
const SHOTS = process.env.SHOTS_DIR || null;
let failures = 0;
const check = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- mock Supabase (PostgREST inserts + suggest function) and test page ----------
const db = { participants: [], events: [], requests: [] };
let eventsMode = ['fail', 'conflict']; // first upload errors, second lands but reports a conflict
let participantsMode = ['fail'];      // enrollment happens while the server is down
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET, OPTIONS' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/html', ...cors }); return res.end(fs.readFileSync(path.join(ROOT, 'test/compose.html'))); }
    db.requests.push({ url: req.url, apikey: req.headers.apikey });
    if (req.url === '/functions/v1/suggest') {
      const { condition, text } = JSON.parse(body);
      const suggestion = condition === 'perspective' ? 'Someone who disagrees might point to the cost for renters.' : ' because it lets more people live near transit.';
      res.writeHead(200, { 'content-type': 'application/json', ...cors });
      return res.end(JSON.stringify({ suggestion, echoed_length: text.length }));
    }
    const table = req.url.replace('/rest/v1/', '');
    const rows = JSON.parse(body);
    if (table === 'participants') {
      if (participantsMode.shift() === 'fail') { res.writeHead(503, cors); return res.end('{"message":"down"}'); }
      db.participants.push(...rows); res.writeHead(201, cors); return res.end();
    }
    if (table === 'events') {
      const known = new Set(db.participants.map((p) => p.participant_id));
      if (rows.some((r) => !known.has(r.participant_id))) { res.writeHead(409, cors); return res.end('{"code":"23503","message":"foreign key"}'); }
      const mode = rows.length > 1 ? eventsMode.shift() : null;
      if (mode === 'fail') { res.writeHead(500, cors); return res.end('{"message":"boom"}'); }
      const seen = new Set(db.events.map((e) => e.event_id));
      const fresh = rows.filter((r) => !seen.has(r.event_id));
      db.events.push(...fresh);
      if (mode === 'conflict' || fresh.length < rows.length) { res.writeHead(409, cors); return res.end('{"code":"23505","message":"duplicate key"}'); }
      res.writeHead(201, cors); return res.end();
    }
    res.writeHead(404, cors); res.end();
  });
});
await new Promise((r) => server.listen(PORT, r));

// ---------- build a test copy of the extension pointed at the mock ----------
const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-trace-ext-'));
fs.cpSync(ROOT, ext, { recursive: true, filter: (p) => !/node_modules|\/analysis\/|\/docs\//.test(p) });
const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
manifest.content_scripts[0].matches.push('http://localhost/*');
manifest.host_permissions.push('http://localhost/*');
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest, null, 2));
const cfgPath = path.join(ext, 'src/config.js');
fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8')
  .replace("SUPABASE_URL: '',", `SUPABASE_URL: '${BASE}',`)
  .replace("SUPABASE_ANON_KEY: '',", "SUPABASE_ANON_KEY: 'test-anon-key',")
  .replace("SUGGEST_URL: '',", `SUGGEST_URL: '${BASE}/functions/v1/suggest',`));

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-trace-profile-'));
const ctx = await chromium.launchPersistentContext(userData, {
  channel: 'chromium',
  headless: process.env.HEADED ? false : true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  viewport: { width: 1100, height: 800 },
  deviceScaleFactor: SHOTS ? 2 : 1,
});
try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const extId = sw.url().split('/')[2];
  check(Boolean(extId), 'service worker started');
  const setCondition = (c) => sw.evaluate(async (c) => {
    const { participant } = await chrome.storage.local.get('participant');
    await chrome.storage.local.set({ participant: { ...participant, condition: c } });
  }, c);
  const localLog = () => sw.evaluate(async () => (await chrome.storage.local.get('log')).log || []);

  // ---------- onboarding opens on install, consent gates enrollment ----------
  let onboarding = ctx.pages().find((p) => p.url().includes('onboarding'));
  if (!onboarding) onboarding = await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('onboarding'), timeout: 5000 }).catch(() => null);
  check(Boolean(onboarding), 'consent page opens on install');
  await onboarding.waitForLoadState();
  check(await onboarding.locator('#join').isDisabled(), 'join button disabled until both boxes are ticked');
  await onboarding.check('#age');
  await onboarding.check('#agree');
  if (SHOTS) await onboarding.screenshot({ path: path.join(SHOTS, 'consent.png'), fullPage: true });
  await onboarding.click('#join');
  await onboarding.locator('#done').waitFor({ state: 'visible' });
  const { participant } = await sw.evaluate(() => chrome.storage.local.get('participant'));
  check(/^[0-9a-f-]{36}$/.test(participant.id) && ['control', 'autocomplete', 'perspective'].includes(participant.condition), `enrolled with random arm (${participant.condition})`);
  await onboarding.close();

  // ---------- autocomplete arm, textarea ----------
  await setCondition('autocomplete');
  const page = await ctx.newPage();
  await page.goto(BASE + '/');
  await page.click('#reddit-box');
  await page.keyboard.type('I think the new zoning rule is a good idea', { delay: 15 });
  const chip = page.locator('compose-trace-chip .chip');
  await chip.waitFor({ state: 'visible', timeout: 5000 });
  check(true, 'autocomplete suggestion appears after a pause');
  check((await page.locator('compose-trace-chip #label').textContent()) === 'Suggestion', 'chip labelled as a suggestion');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'suggestion.png'), clip: { x: 170, y: 150, width: 760, height: 280 } });
  await page.keyboard.press('Tab');
  const v1 = await page.inputValue('#reddit-box');
  check(v1 === 'I think the new zoning rule is a good idea because it lets more people live near transit.', 'Tab inserts the continuation into the textarea');
  check(await chip.isHidden(), 'chip closes after insert');
  await page.keyboard.type(' Curious what others think.', { delay: 10 });
  await page.click('#reddit button[type=submit]');
  await sleep(300);

  // ---------- perspective arm, contenteditable ----------
  await setCondition('perspective');
  await page.click('#x-box');
  await page.keyboard.type('Remote work made my team more productive', { delay: 15 });
  await chip.waitFor({ state: 'visible', timeout: 5000 });
  check((await page.locator('compose-trace-chip #label').textContent()) === 'Another angle', 'perspective arm shows an alternative viewpoint note');
  await page.keyboard.press('Tab');
  const v2 = (await page.locator('#x-box').innerText()).trim();
  check(v2 === 'Remote work made my team more productive Someone who disagrees might point to the cost for renters.', 'Tab inserts the note into the contenteditable editor');
  await page.click('[data-testid=tweetButtonInline]');
  await sleep(300);

  // ---------- dismiss with Escape, then keep typing ----------
  await page.click('#x-box');
  await page.keyboard.type('Second reply that I will write myself', { delay: 10 });
  await chip.waitFor({ state: 'visible', timeout: 5000 });
  await page.keyboard.press('Escape');
  check(await chip.isHidden(), 'Escape dismisses the suggestion');
  check((await page.locator('#x-box').innerText()).trim() === 'Second reply that I will write myself', 'dismiss leaves the draft untouched');
  await page.click('[data-testid=tweetButtonInline]');
  await sleep(300);

  // ---------- control arm: no suggestions, keyboard submit ----------
  await setCondition('control');
  await page.click('#reddit-box');
  await page.keyboard.type('Control arm comment with no help at all', { delay: 10 });
  await sleep(2200);
  check(await chip.isHidden(), 'control arm never shows a suggestion');
  await page.keyboard.press('Control+Enter');
  await sleep(300);

  // ---------- pause stops recording ----------
  const before = (await localLog()).length;
  await sw.evaluate(() => chrome.storage.local.set({ paused: true }));
  await page.click('#reddit-box');
  await page.keyboard.type('typed while paused', { delay: 10 });
  await sleep(3500);
  check((await localLog()).length === before, 'nothing is recorded while paused');
  await sw.evaluate(() => chrome.storage.local.set({ paused: false }));

  // ---------- what was logged locally ----------
  const log = await localLog();
  const types = log.map((e) => e.event_type);
  for (const t of ['enrolled', 'compose_start', 'input', 'suggestion_shown', 'suggestion_accepted', 'suggestion_dismissed', 'submit']) check(types.includes(t), `logged ${t}`);
  const submits = log.filter((e) => e.event_type === 'submit');
  check(submits.length === 4, `four submits logged (${submits.length})`);
  check(submits[0].payload.text.includes('lets more people live near transit') && submits[0].payload.suggestions_accepted === 1, 'submit carries final text and accept count');
  check(submits[0].payload.chars_added_after_last_accept === ' Curious what others think.'.length, 'characters written after accepting are counted');
  check(submits[3].condition === 'control' && submits[3].payload.via === 'keyboard', 'keyboard submit recorded for control arm');
  const seqOk = Object.values(log.reduce((m, e) => { if (e.session_id) (m[e.session_id] ||= []).push(e.seq); return m; }, {})).every((s) => s.every((v, i) => v === i + 1));
  check(seqOk, 'events within each writing session are numbered without gaps');

  // ---------- popup: diagnostics and upload with retry ----------
  const popup = await ctx.newPage();
  await page.bringToFront();
  await popup.goto(`chrome-extension://${extId}/popup/popup.html`);
  await popup.locator('#enrolled').waitFor({ state: 'visible' });
  check(Number(await popup.locator('#queued').textContent()) === log.length, 'popup shows queued events');
  check(await popup.locator('#notEnrolled').isHidden() && await popup.locator('#withdrawn').isHidden(), 'popup shows only the enrolled view');
  await popup.click('#flush');
  await popup.locator('#note').filter({ hasText: 'Not uploaded' }).waitFor({ timeout: 5000 });
  check(true, 'a failed upload keeps events queued and reports the error');
  await popup.click('#flush');
  await popup.locator('#note').filter({ hasText: 'Uploaded' }).waitFor({ timeout: 8000 });
  await sleep(300);
  const ids = db.events.map((e) => e.event_id);
  check(new Set(ids).size === ids.length && ids.length === log.length, `upload after a conflict stores each event exactly once (${ids.length}/${log.length})`);
  check(Number(await popup.locator('#queued').textContent()) === 0, 'queue is empty after upload');
  check(db.participants.length === 1 && db.participants[0].participant_id === participant.id, 'participant row stored once, retried after a failed enrollment upload');
  check(db.requests.every((r) => r.apikey === 'test-anon-key'), 'every request carries the anon key');
  if (SHOTS) await popup.locator('.popup').screenshot({ path: path.join(SHOTS, 'popup.png') });

  // ---------- withdraw clears the device ----------
  await popup.click('#withdraw');
  await popup.click('#withdraw');
  await popup.locator('#withdrawn').waitFor({ state: 'visible' });
  // storage writes settle asynchronously; give the worker up to 2 s
  let after = {};
  for (let i = 0; i < 10; i++) {
    after = await sw.evaluate(() => chrome.storage.local.get(null));
    if (after.withdrawn === true && !after.log && !after.queue && !after.participant) break;
    await sleep(200);
  }
  check(await popup.locator('#enrolled').isHidden(), 'popup hides the enrolled view after withdrawing');
  check(after.withdrawn === true && !after.log && !after.queue && !after.participant, 'withdraw deletes local data');
  check(db.events.some((e) => e.event_type === 'withdrawn'), 'withdrawal is recorded on the server');

  // export a sample of real events for the analysis notebook
  if (process.env.EXPORT_EVENTS) fs.writeFileSync(process.env.EXPORT_EVENTS, db.events.map((e) => JSON.stringify(e)).join('\n') + '\n');
} finally {
  await ctx.close();
  server.close();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
