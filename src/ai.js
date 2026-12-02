/**
 * The model layer: @profullstack/ai-providers, c0mpute first (house rule),
 * OpenAI / Anthropic alternating as the fallback when their keys are set.
 *
 * c0mpute answers in 20-90 s, longer than the c0mpute gateway holds a request
 * (~15 s), so everything that calls a model runs as a job the client polls.
 * A fresh router per call: a shared one parks c0mpute for 30 s after one
 * dropped job, which would push a whole article onto the paid fallback.
 */
import { createAiProviders } from '@profullstack/ai-providers';
import { jsonrepair } from 'jsonrepair';

const build = () => createAiProviders({
  env: {
    ...process.env,
    // What Infernet's GPU workers actually serve (2026-12-02: the 9B answers in ~30 s; the 4B names got no bids).
    C0MPUTE_MODELS: process.env.C0MPUTE_MODELS || 'eriktonon/qwen3.8-uncensored:9b,qwen3:4b,qwen2.5:7b',
    C0MPUTE_TIMEOUT_MS: process.env.C0MPUTE_TIMEOUT_MS || '150000',
  },
});

let stub = null;
/** Tests swap the model layer: fn({system, user, messages, maxTokens}) -> {text, provider, model}. */
export const setAi = (fn) => { stub = fn; };

/** Reasoning models stream their thinking first; keep only the answer. */
export function stripThink(text) {
  let s = String(text ?? '');
  const end = s.lastIndexOf('</think>');
  if (end >= 0) s = s.slice(end + 8);
  else if (/^\s*<think>/i.test(s)) return '';
  return s.replace(/^\s*<think>[\s\S]*$/i, '').trim();
}

/** One model call with retries. Returns {text, provider, model}. */
export async function generate({ system, user, messages, maxTokens = 1200, temperature = 0.6, attempts = 3 }) {
  let last;
  for (let i = 1; i <= attempts; i++) {
    try {
      const r = stub
        ? await stub({ system, user, messages, maxTokens, temperature })
        : await build().generateText({ system, user, messages, maxTokens, temperature });
      const text = stripThink(r.text ?? r);
      if (text.length < 2) throw new Error('the model returned nothing');
      return { text, provider: r.provider || '', model: r.model || '' };
    } catch (e) {
      last = e;
      if (i < attempts) await new Promise((res) => setTimeout(res, 1500 * i));
    }
  }
  throw last;
}

/** The first JSON object (or array) in a reply, wherever the model put it. */
export function parseJson(text) {
  const all = stripThink(text).replace(/```(?:json)?/gi, '');
  const startObj = all.indexOf('{');
  const startArr = all.indexOf('[');
  const start = startObj < 0 ? startArr : startArr < 0 ? startObj : Math.min(startObj, startArr);
  if (start < 0) throw new Error('no JSON in the reply');
  const close = all[start] === '{' ? '}' : ']';
  const end = all.lastIndexOf(close);
  if (end > start) {
    const s = all.slice(start, end + 1);
    try { return JSON.parse(s); } catch { /* repaired below */ }
    try { return JSON.parse(s.replace(/,\s*([}\]])/g, '$1').replace(/[“”]/g, '"')); } catch { /* repaired below */ }
  }
  // Small models leave unescaped inner quotes, missing commas and cut-off output.
  try {
    return JSON.parse(jsonrepair(all.slice(start).trim()));
  } catch {
    throw new Error('the model returned JSON that could not be repaired');
  }
}

/** Ask for JSON; one repair round on the same conversation when it does not parse. */
export async function generateJson(req) {
  const first = await generate(req);
  try {
    return { ...first, json: parseJson(first.text) };
  } catch {
    const again = await generate({ ...req, user: `${req.user}\n\nYour last reply was not valid JSON. Reply with the JSON only.` });
    return { ...again, json: parseJson(again.text) };
  }
}

/** Run async tasks with at most `n` at a time, in order of the input. */
export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}
