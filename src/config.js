// Study configuration. Everything a researcher changes between pilots lives here.
// Never put an LLM API key in this file: the extension ships to participants, so anything
// here is public. LLM calls go through SUGGEST_URL (a server you control, such as the
// Supabase Edge Function in supabase/functions/suggest).

export const CONFIG = {
  // Supabase project. The anon key is designed to be public; row level security in
  // supabase/schema.sql only lets it insert rows, never read them.
  SUPABASE_URL: '',        // e.g. https://abcd1234.supabase.co
  SUPABASE_ANON_KEY: '',

  // Where suggestions come from. Empty string = built in demo suggestions (no network).
  SUGGEST_URL: '',         // e.g. https://abcd1234.supabase.co/functions/v1/suggest

  // Experimental arms. Assignment is uniform at random, once, when a participant consents.
  CONDITIONS: ['control', 'autocomplete', 'perspective'],

  CONSENT_VERSION: '2026-12-pilot-v1',

  // Show the assigned arm in the popup. Useful while piloting; turn off for the real study so
  // participants are not primed by the name of their condition.
  SHOW_CONDITION: true,

  // Logging behaviour
  LOG_SUBMITTED_TEXT: true,    // store the final text of submitted posts (covered by consent)
  SUGGEST_AFTER_PAUSE_MS: 1200,
  SUGGEST_MIN_CHARS: 15,
  FLUSH_EVERY_MINUTES: 1,
  FLUSH_BATCH_SIZE: 50,
  LOCAL_LOG_LIMIT: 500,        // recent events kept on the device for the participant's own export
};

export const EVENT_TYPES = [
  'enrolled', 'compose_start', 'input', 'paste', 'suggestion_shown', 'suggestion_accepted',
  'suggestion_dismissed', 'submit', 'logging_paused', 'logging_resumed', 'withdrawn',
];
