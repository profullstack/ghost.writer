/**
 * Live research for a keyword: what ranks for it right now and what those pages cover.
 *
 * Results come from pit.world search (our own meta search: no paid search API).
 * The top few pages are read for their headings and text; terms that several of
 * them share become "terms to cover", and their headings show the questions the
 * article must answer. Everything here is deterministic and free; the AI only
 * sees the summary.
 */
import { one, q } from './db.js';
import { readHtml, safeFetch } from './net.js';

const SEARCH = () => (process.env.SEARCH_URL || 'https://pit.world/api/search').replace(/\/$/, '');
const CACHE_HOURS = () => Number(process.env.SEARCH_CACHE_HOURS || 12);

let searchStub = null;
export const setSearch = (fn) => { searchStub = fn; };

/** Search results for a query: [{url, title, description, host}]. Cached in Postgres. */
export async function search(query) {
  const key = String(query || '').toLowerCase().trim().slice(0, 300);
  if (!key) return [];
  if (searchStub) return searchStub(key);
  const hit = await one(`SELECT body FROM search_cache WHERE query=$1 AND at > now() - make_interval(hours => $2)`, [key, CACHE_HOURS()]).catch(() => null);
  if (hit) return hit.body;
  try {
    const r = await fetch(`${SEARCH()}?q=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(20_000), headers: { 'user-agent': 'ghost.writer/0.1' } });
    if (!r.ok) return [];
    const d = await r.json();
    const results = (d.results || d.items || []).slice(0, 10).map((x) => ({
      url: String(x.url || ''), title: String(x.title || '').slice(0, 200), description: String(x.description || x.snippet || '').slice(0, 400), host: String(x.host || ''),
    })).filter((x) => x.url);
    if (results.length) await q(`INSERT INTO search_cache (query, body) VALUES ($1,$2) ON CONFLICT (query) DO UPDATE SET body=$2, at=now()`, [key, JSON.stringify(results)]).catch(() => {});
    return results;
  } catch (e) {
    console.error('search failed:', String(e?.message || e).slice(0, 160));
    return [];
  }
}

const STOP = new Set(`a about above after again against all am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers herself him himself his how i if in into is it its itself just me more most my myself no nor not now of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours yourself yourselves also get got one two new best top vs use using used may might many much make made like way ways well need still even every 2024 2025 2026 2027 guide review reviews com www https http`.split(/\s+/));

const tokens = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9][a-z0-9+#'-]*[a-z0-9+#]|[a-z0-9]/g) || [];

/**
 * Terms several competing pages share: single words and two-word phrases,
 * scored by how many documents use them (not raw frequency, so one long page
 * cannot dominate). The keyword's own words are left out.
 */
export function sharedTerms(docs, keyword, { limit = 25 } = {}) {
  const kw = new Set(tokens(keyword));
  const df = new Map();
  for (const d of docs) {
    const t = tokens(d).filter((w) => !STOP.has(w) && w.length > 2 && !/^\d+$/.test(w));
    const seen = new Set();
    for (let i = 0; i < t.length; i++) {
      if (!kw.has(t[i])) seen.add(t[i]);
      if (i + 1 < t.length && !(kw.has(t[i]) && kw.has(t[i + 1]))) seen.add(`${t[i]} ${t[i + 1]}`);
    }
    for (const w of seen) df.set(w, (df.get(w) || 0) + 1);
  }
  const min = docs.length >= 3 ? 2 : 1;
  return [...df.entries()]
    .filter(([, n]) => n >= min)
    .sort((a, b) => b[1] - a[1] || b[0].split(' ').length - a[0].split(' ').length || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([term, n]) => ({ term, pages: n }));
}

/** Questions people ask, from competitor headings and titles. */
export function questions(texts) {
  const out = new Set();
  for (const t of texts) {
    const s = String(t || '').trim();
    if (/^(how|what|why|when|where|which|who|can|is|are|do|does|should|will)\b/i.test(s) && s.length < 120) {
      out.add(s.endsWith('?') ? s : `${s}?`);
    }
  }
  return [...out].slice(0, 12);
}

/** Read up to `pages` of the top results, in parallel, each with its own timeout. */
async function readTop(results, pages) {
  const picks = results.filter((r) => !/(youtube\.com|reddit\.com|facebook\.com|x\.com|twitter\.com|tiktok\.com|instagram\.com|pinterest\.)/i.test(r.host || r.url)).slice(0, pages);
  const read = await Promise.all(picks.map(async (r) => {
    try {
      const f = await safeFetch(r.url, { timeoutMs: 9000, maxBytes: 1_500_000 });
      if (!f.ok || !/html/i.test(f.headers.get('content-type') || 'text/html')) return null;
      const page = readHtml(f.text, f.url);
      return { url: r.url, title: page.title || r.title, headings: page.headings.map((h) => h.text), text: page.text.slice(0, 6000), words: page.text.split(/\s+/).length };
    } catch {
      return null;
    }
  }));
  return read.filter(Boolean);
}

/**
 * The research brief for one keyword.
 * { keyword, results, pages, terms, questions, median_words }
 */
export async function researchKeyword(keyword, { pages = 4, extraQueries = [] } = {}) {
  const results = await search(keyword);
  const extra = (await Promise.all(extraQueries.slice(0, 2).map((x) => search(x)))).flat();
  const all = [...results, ...extra.filter((e) => !results.some((r) => r.url === e.url))].slice(0, 14);
  const read = await readTop(all, pages);
  const docs = [
    ...all.map((r) => `${r.title}. ${r.description}`),
    ...read.map((p) => `${p.headings.join('. ')}. ${p.text.slice(0, 3000)}`),
  ];
  const words = read.map((p) => p.words).filter((n) => n > 200).sort((a, b) => a - b);
  return {
    keyword,
    at: new Date().toISOString(),
    results: all.map(({ url, title, description, host }) => ({ url, title, description, host })),
    pages: read.map(({ url, title, headings, words: w }) => ({ url, title, headings: headings.slice(0, 25), words: w })),
    terms: sharedTerms(docs, keyword),
    questions: questions([...read.flatMap((p) => p.headings), ...all.map((r) => r.title)]),
    median_words: words.length ? words[Math.floor(words.length / 2)] : null,
    excerpts: read.map((p) => ({ url: p.url, text: p.text.slice(0, 1500) })),
  };
}
