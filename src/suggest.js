// Suggestion providers. The content script never talks to an LLM directly; it asks the
// background worker, which calls the configured endpoint or falls back to demo text.

const DEMO = {
  autocomplete: [
    ' and I think that is the part most people overlook.',
    ', which is why I would want to see more evidence first.',
    ' and honestly it depends a lot on the context.',
    ', so it is worth thinking about who this affects most.',
  ],
  perspective: [
    'Someone who disagrees might say the opposite is true for smaller communities. Worth a sentence?',
    'A fair point on the other side: the costs may land on people who are not in this thread.',
    'You could acknowledge what the other view gets right before making your case.',
    'Is there a concrete example that would make this easier for a skeptical reader to accept?',
  ],
};

// Small stable hash so the same draft gets the same demo suggestion.
function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export function demoSuggestion(condition, text) {
  const pool = DEMO[condition];
  if (!pool) return null;
  const text_ = pool[hash(text) % pool.length];
  // Autocomplete continues the draft; perspective is a note the writer can insert or ignore.
  return { text: text_, kind: condition === 'autocomplete' ? 'continuation' : 'note', source: 'demo' };
}

export async function fetchSuggestion({ url, anonKey, condition, text, site }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(anonKey ? { apikey: anonKey, authorization: `Bearer ${anonKey}` } : {}) },
      body: JSON.stringify({ condition, text: text.slice(-1500), site }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`suggest ${res.status}`);
    const data = await res.json();
    if (!data || typeof data.suggestion !== 'string' || !data.suggestion.trim()) return null;
    return { text: data.suggestion, kind: condition === 'autocomplete' ? 'continuation' : 'note', source: 'llm' };
  } finally {
    clearTimeout(timer);
  }
}
