// Supabase Edge Function (Deno): returns one writing suggestion for a draft.
// The API key stays on the server; the extension only ever sees the suggestion text.
//
//   supabase functions deploy suggest
//   supabase secrets set ANTHROPIC_API_KEY=sk-ant-...      # optional: SUGGEST_MODEL=...
//
// Request:  POST { condition: "autocomplete" | "perspective", text: string, site: string }
// Response: { suggestion: string | null }

const SYSTEM: Record<string, string> = {
  autocomplete:
    "You help someone finish the sentence they are writing in a Reddit or X comment. " +
    "Continue their draft in their own voice with at most 20 words. Do not add claims they did not imply. " +
    "Return only the continuation text, with no quotes or commentary.",
  perspective:
    "You help someone write a more balanced Reddit or X comment. Read their draft and write one sentence, " +
    "under 30 words, that fairly acknowledges a reasonable opposing view or a consideration they missed. " +
    "Write it so they could add it to their comment as is. Return only that sentence.",
};

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "content-type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ suggestion: null, error: "POST only" }, 405);

  let body: { condition?: string; text?: string };
  try { body = await req.json(); } catch { return json({ suggestion: null, error: "bad json" }, 400); }
  const system = SYSTEM[body.condition ?? ""];
  const text = (body.text ?? "").slice(-1500);
  if (!system || text.trim().length < 5) return json({ suggestion: null }, 400);

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": Deno.env.get("ANTHROPIC_API_KEY") ?? "",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: Deno.env.get("SUGGEST_MODEL") ?? "claude-haiku-5-5",
      max_tokens: 80,
      temperature: 0.7,
      system,
      messages: [{ role: "user", content: `Draft:\n${text}` }],
    }),
  });
  if (!res.ok) return json({ suggestion: null, error: `model ${res.status}` }, 502);
  const data = await res.json();
  const suggestion = (data.content ?? [])
    .filter((b: { type: string }) => b.type === "text")
    .map((b: { text: string }) => b.text)
    .join("")
    .trim()
    .replace(/^["“]|["”]$/g, "");
  return json({ suggestion: suggestion || null });
});
