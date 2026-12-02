/**
 * Brands: who an article is written for. A brand carries its voice, audience,
 * what it offers, how much the articles may mention it, and its own pages
 * (from its sitemap) for internal links.
 *
 * "Import from website" reads the home page and an about page, asks the model
 * for a profile, and collects the sitemap. The person reviews and edits it.
 */
import { all, one, q } from './db.js';
import { generateJson } from './ai.js';
import { normalizeUrl, readHtml, readSitemap, safeFetch, titleFromUrl } from './net.js';
import { startJob } from './jobs.js';
import { GwError, countWords, newId, str } from './util.js';

const FIELDS = ['name', 'url', 'about', 'audience', 'voice', 'offers', 'mention'];
const MENTION = ['none', 'light', 'heavy'];
const MAX_BRANDS = () => Number(process.env.MAX_BRANDS || 50);

export const listBrands = (account) => all(`SELECT id, name, url, about, audience, voice, offers, mention, jsonb_array_length(links) AS link_count, created_at, updated_at FROM brands WHERE account_id=$1 ORDER BY updated_at DESC`, [account.id]);

export async function getBrand(account, id) {
  const b = await one('SELECT * FROM brands WHERE id=$1 AND account_id=$2', [str(id, 40), account.id]);
  if (!b) throw new GwError('brand not found', 404);
  return b;
}

function clean(input) {
  const out = {};
  for (const f of FIELDS) if (input[f] != null) out[f] = str(input[f], f === 'about' || f === 'voice' || f === 'offers' ? 2000 : 300);
  if (out.mention && !MENTION.includes(out.mention)) out.mention = 'light';
  if (out.url) {
    try { out.url = normalizeUrl(out.url).origin; } catch { out.url = ''; }
  }
  return out;
}

export async function createBrand(account, input) {
  const n = await one('SELECT count(*)::int AS n FROM brands WHERE account_id=$1', [account.id]);
  if (n.n >= MAX_BRANDS()) throw new GwError(`at most ${MAX_BRANDS()} brands per account`);
  const b = clean(input);
  if (!b.name) throw new GwError('a brand needs a name');
  const id = newId(10);
  const links = Array.isArray(input.links) ? input.links.slice(0, 2000).map((l) => ({ url: str(l.url || l, 500), title: str(l.title || titleFromUrl(l.url || l), 200) })).filter((l) => /^https?:\/\//.test(l.url)) : [];
  await q(`INSERT INTO brands (id, account_id, name, url, about, audience, voice, offers, mention, links) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, account.id, b.name, b.url || '', b.about || '', b.audience || '', b.voice || '', b.offers || '', b.mention || 'light', JSON.stringify(links)]);
  return getBrand(account, id);
}

export async function updateBrand(account, id, input) {
  const cur = await getBrand(account, id);
  const b = { ...cur, ...clean(input) };
  const links = Array.isArray(input.links) ? input.links.slice(0, 2000).map((l) => ({ url: str(l.url || l, 500), title: str(l.title || titleFromUrl(l.url || l), 200) })).filter((l) => /^https?:\/\//.test(l.url)) : cur.links;
  await q(`UPDATE brands SET name=$3, url=$4, about=$5, audience=$6, voice=$7, offers=$8, mention=$9, links=$10, updated_at=now() WHERE id=$1 AND account_id=$2`,
    [cur.id, account.id, b.name, b.url, b.about, b.audience, b.voice, b.offers, b.mention, JSON.stringify(links)]);
  return getBrand(account, id);
}

export async function deleteBrand(account, id) {
  const b = await getBrand(account, id);
  await q('DELETE FROM brands WHERE id=$1', [b.id]);
  return { deleted: b.id };
}

/** Re-read the sitemap of a brand's site (free; no AI). */
export async function refreshLinks(account, id) {
  const b = await getBrand(account, id);
  if (!b.url) throw new GwError('this brand has no website');
  const urls = await readSitemap(b.url, { limit: 1500 });
  const links = urls.map((u) => ({ url: u, title: titleFromUrl(u) })).filter((l) => l.title);
  await q('UPDATE brands SET links=$2, updated_at=now() WHERE id=$1', [b.id, JSON.stringify(links)]);
  return { links: links.length };
}

const tok = (s) => new Set(String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
/** The brand pages most related to `text`, by shared words in title and URL. */
export function pickLinks(links, text, n = 5) {
  const want = tok(text);
  if (!want.size) return [];
  return (links || [])
    .map((l) => {
      const have = tok(`${l.title} ${l.url}`);
      let s = 0;
      for (const w of want) if (have.has(w)) s++;
      return { ...l, s };
    })
    .filter((l) => l.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, n)
    .map(({ url, title }) => ({ url, title }));
}

/** Read a site and draft a brand profile (AI job, about 400 words). */
export async function importBrand(account, { url }) {
  const base = normalizeUrl(url);
  return startJob(account, 'brand_import', { url: base.origin }, 500, async () => {
    const home = await safeFetch(base, { timeoutMs: 12_000 });
    if (!home.ok) throw new GwError(`could not read ${base.origin} (HTTP ${home.status})`);
    const page = readHtml(home.text, home.url);
    const aboutLink = page.links.find((l) => new URL(l.url).host === new URL(home.url).host && /about|company|who-we-are|our-story/i.test(`${l.url} ${l.text}`));
    let about = null;
    if (aboutLink) {
      try {
        const r = await safeFetch(aboutLink.url, { timeoutMs: 10_000 });
        if (r.ok) about = readHtml(r.text, r.url);
      } catch { /* home page is enough */ }
    }
    const [r, urls] = await Promise.all([
      generateJson({
        system: 'You are a brand strategist. You describe a business accurately from its own website, without inventing anything.',
        user: [
          `Website: ${home.url}`,
          `Title: ${page.title}\nDescription: ${page.description}`,
          `Headings: ${page.headings.map((h) => h.text).slice(0, 25).join(' | ')}`,
          `Home page text:\n${page.text.slice(0, 3500)}`,
          about ? `About page text:\n${about.text.slice(0, 2500)}` : '',
          'Reply with JSON only: {"name":"brand name","about":"2-3 sentences: what they do, for whom, where","audience":"who their customers are","voice":"how they write: tone, formality, words they use or avoid, 2-3 sentences","offers":"their products or services, comma separated"}',
          '/no_think',
        ].filter(Boolean).join('\n\n'),
        maxTokens: 700,
        temperature: 0.3,
      }),
      readSitemap(base.origin, { limit: 1500 }).catch(() => []),
    ]);
    const profile = clean({ ...r.json, url: base.origin, mention: 'light' });
    profile.links = urls.map((u) => ({ url: u, title: titleFromUrl(u) })).filter((l) => l.title);
    return { result: profile, words: countWords(JSON.stringify(r.json)) };
  });
}
