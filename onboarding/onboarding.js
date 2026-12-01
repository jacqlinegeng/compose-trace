import { CONFIG } from '../src/config.js';

const $ = (id) => document.getElementById(id);
$('cv').textContent = CONFIG.CONSENT_VERSION;

const ready = () => { $('join').disabled = !($('age').checked && $('agree').checked); };
$('age').addEventListener('change', ready);
$('agree').addEventListener('change', ready);

function show(state) {
  $('consent').hidden = Boolean(state.participant) || state.withdrawn;
  $('done').hidden = !state.participant || state.withdrawn;
  $('gone').hidden = !state.withdrawn;
  if (state.participant) $('pid').textContent = state.participant.id;
}

$('join').addEventListener('click', async () => {
  $('join').disabled = true;
  $('join').textContent = 'Joining…';
  show(await chrome.runtime.sendMessage({ type: 'enroll' }));
});

chrome.runtime.sendMessage({ type: 'getState' }).then(show);
