# Compose Trace

A Manifest V3 Chrome extension for studying how people write when AI suggestions are available. It runs on Reddit and X, randomly assigns each participant to an arm after consent, shows suggestions under the comment box, and logs writing behavior to Supabase so you can see how people actually write with AI instead of relying on self-reports.

I built it as a small working version of a browser extension field experiment, to get hands-on with the pieces such a study depends on: content scripts that survive sites re-rendering, a service worker that never loses events, a backend that participants can write to but never read, and an analysis that compares arms at the participant level.

![A suggestion under a comment box](docs/suggestion.png)

## What it does

- **Consent first.** Nothing is recorded until the participant reads the consent page and ticks both boxes. They can pause recording or withdraw from the toolbar at any time. Withdrawing deletes everything on the device.
- **Random assignment.** Each participant is assigned once, uniformly at random, to `control`, `autocomplete` or `perspective`. Control never sees a suggestion.
- **Suggestions that preserve agency.** After a pause in typing, the extension offers one suggestion in a small card. `autocomplete` continues the sentence; `perspective` offers one sentence that acknowledges another view. Tab inserts it, Escape dismisses it, and typing on simply ignores it.
- **Behavioral logs, not keystrokes.** Events are logged at the level a study needs: a writing session starts, characters are added or deleted (one snapshot per pause), a paste happens, a suggestion is shown, accepted or dismissed, and the post is submitted with its final text and summary counts.
- **Reliable upload.** Events queue in `chrome.storage.local`, upload in batches every minute, retry after failures, and carry device-generated IDs so a retried batch never creates duplicates.
- **A health check for the pilot.** The popup shows how many writing boxes and submit buttons it recognizes on the current page, so a site redesign shows up as a failed check instead of a quiet gap in the data.

| Consent | Popup |
| --- | --- |
| ![Consent page](docs/consent.png) | ![Popup](docs/popup.png) |

## How it fits together

```mermaid
flowchart LR
  subgraph Browser
    CS[Content script<br/>reddit.com, x.com] -- log, suggest --> SW[Service worker]
    POP[Popup] -- state, pause, withdraw --> SW
    ON[Consent page] -- enroll --> SW
    SW <--> ST[(chrome.storage.local<br/>queue + recent log)]
  end
  SW -- insert only, anon key --> DB[(Supabase Postgres<br/>participants, events)]
  SW -- draft text --> FN[Edge Function: suggest]
  FN -- API key stays here --> LLM[LLM API]
```

| File | Role |
| --- | --- |
| `src/content.js` | Finds compose boxes (textareas and contenteditable editors, including inside open shadow roots), shows the suggestion card in its own shadow DOM, detects submits, sends events |
| `src/background.js` | Participant ID and random assignment, serialized event queue, batched upload with retry, suggestion requests, pause and withdraw |
| `src/config.js` | Everything a researcher changes between pilots: arms, thresholds, backend URLs, consent version |
| `src/suggest.js` | Calls the suggestion endpoint, or falls back to built-in demo text when none is set |
| `onboarding/` and `popup/` | Consent flow and the participant's status, pause, export and withdraw controls |
| `supabase/schema.sql` | Tables, constraints, row level security and pilot monitoring views |
| `supabase/functions/suggest/` | Edge Function that turns a draft into one suggestion with an LLM |
| `analysis/` | Simulator and analysis script that compares arms |
| `test/` | Local test page and an end to end test that drives the real extension in Chromium |

## The data

Every row in `events` has `event_id`, `participant_id`, `condition`, `session_id`, `site`, `event_type`, `seq`, `client_ts`, `payload` and `extension_version`. A session is one compose box from first focus to submit, and `seq` numbers its events, so a gap means data was lost on the device.

| Event | Payload highlights |
| --- | --- |
| `compose_start` | editor type, starting length |
| `input` | length, characters added and deleted since the last pause |
| `paste` | pasted length |
| `suggestion_shown` | suggestion ID, kind, source, suggestion text, draft length |
| `suggestion_accepted` / `suggestion_dismissed` | suggestion ID, inserted length or dismissal reason (`escape`, `kept_typing`, `button`, `blur`, `submitted`) |
| `submit` | final text and length, characters added and deleted, pastes, suggestions shown, accepted and dismissed, characters added after the last accept, time spent |

## Run it

**Demo mode (no backend).** Open `chrome://extensions`, turn on Developer mode, click *Load unpacked* and pick this folder. The consent page opens; join, then write a comment on Reddit or X. Suggestions come from built-in demo text, and events stay on the device (the popup can copy them as JSON).

**With Supabase.**

1. Create a Supabase project and run `supabase/schema.sql` in the SQL editor.
2. Deploy the suggestion function and give it a model key:
   `supabase functions deploy suggest` and `supabase secrets set ANTHROPIC_API_KEY=...`
3. Put the project URL, the anon key and the function URL in `src/config.js`, then reload the extension.

The anon key ships inside the extension, so treat it as public. The schema only lets it insert rows for an enrolled participant in the arm that participant was assigned; it cannot read, change or delete anything, and the model key never leaves the Edge Function.

## Tests

```bash
npm install
npx playwright install chromium
npm test
```

`test/e2e.mjs` loads the unpacked extension into Chromium, points it at a mock Supabase, and checks 36 things end to end, including:

- the consent page opens on install and gates enrollment
- each arm behaves correctly in both a textarea and a contenteditable editor (insert with Tab, dismiss with Escape, nothing in control)
- nothing is recorded while paused, and withdrawing deletes local data
- events are numbered without gaps within each session
- a failed upload keeps events queued; a retried batch that partly landed is stored exactly once; a participant row that failed to upload at enrollment is sent before any events

`supabase/schema.sql` was checked against Postgres 16: the anon role can insert a valid participant and event, and is refused for a mismatched arm, an unknown participant, an unknown event type, and any select, update or delete.

## Analysis

```bash
python analysis/simulate.py --participants 300 --out analysis/sample_events.jsonl
python analysis/analyze.py analysis/sample_events.jsonl --out analysis/report
```

`analyze.py` reads the events table (JSON lines, or a CSV export from Supabase) and reports, by arm and at the participant level since participants are what is randomized:

- **Data quality**: arm balance, sessions with missing events, suggestions leaking into control, withdrawals excluded
- **Participation**: posts per participant and share who posted at all, with bootstrap intervals and differences from control
- **Adoption**: suggestions per post, acceptance rate, share of posts with an accepted suggestion
- **Agency**: share of AI-assisted posts the writer kept editing after accepting
- **Heterogeneity**: whether assistance helps quieter users more, when a baseline posting rate is available
- **Content**: post length and how varied posts are within each arm

[`analysis/report/report.md`](analysis/report/report.md) is a sample run on simulated data. Its effect sizes are invented to exercise the code and say nothing about real behavior.

## Limitations and next steps

- **The live sites.** The tests run against a local page that reproduces both editor types. Reddit and X change their markup often, so the selectors in `src/content.js` need a check on the live sites before each pilot wave, and the popup's health check is there to catch breakage during one.
- **Text diversity** uses TF-IDF as a stand-in. For a paper I would switch to sentence embeddings and compare AI-assisted and human-written posts directly.
- **Baseline posting rate** for the quieter-users question would come from an intake survey or a first week where everyone is in control. The extension does not collect it yet.
- **Abuse of the public key.** Row level security stops reads and tampering, but anyone with the anon key could insert junk rows for a fake participant. For a real study I would route enrollment through an Edge Function that checks a study invite code and rate limits by participant.
- **Chrome Web Store review.** A store listing needs a privacy policy that matches the consent text and a narrow permissions justification. The current permissions are `storage`, `alarms` and host access for the two sites plus Supabase.

## Credits

Built by Jacqline Geng with Claude Code. MIT licensed.
