/**
 * Fetching other people's pages from the server, safely.
 *
 * Brand import, sitemap reading, competitor research, WordPress/Ghost publishing
 * and webhooks all fetch a URL a user typed. safeFetch refuses anything that
 * resolves to a private, loopback, link-local or metadata address (SSRF), caps
 * the body, and follows redirects by hand so every hop is checked.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { GwError } from './util.js';

const UA = 'ghost.writer/0.1 (+https://ghost.writer.pit.world/bot)';

export function privateAddress(ip) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const s = ip.toLowerCase();
  if (s.startsWith('::ffff:')) return privateAddress(s.slice(7));
  return s === '::1' || s === '::' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80') || s.startsWith('ff');
}

let allowPrivate = false;
/** Tests talk to a local server. */
export const setAllowPrivate = (v) => { allowPrivate = !!v; };

export function normalizeUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new GwError('a URL is needed');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new GwError(`not a URL: ${String(raw).slice(0, 100)}`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new GwError('only http and https URLs');
  u.hash = '';
  return u;
}

async function checkHost(u) {
  if (allowPrivate) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) throw new GwError('that address is not reachable from here');
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw new GwError(`could not find ${host}`);
  if (addrs.some((a) => privateAddress(a.address))) throw new GwError('that address is not reachable from here');
}

/**
 * fetch() with SSRF checks on every hop, a timeout and a body cap.
 * Returns { status, ok, url, headers, text }.
 */
export async function safeFetch(raw, { method = 'GET', headers = {}, body, timeoutMs = 12_000, maxBytes = 2_000_000, redirects = 4 } = {}) {
  let u = normalizeUrl(raw);
  for (let hop = 0; ; hop++) {
    await checkHost(u);
    const r = await fetch(u, {
      method, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.5', ...headers },
    });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location') && method === 'GET') {
      if (hop >= redirects) throw new GwError('too many redirects');
      u = new URL(r.headers.get('location'), u);
      continue;
    }
    const reader = r.body?.getReader();
    const chunks = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    }
    const text = new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
    return { status: r.status, ok: r.ok, url: u.toString(), headers: r.headers, text };
  }
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
export const decode = (s) => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&([a-z0-9#]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);

const strip = (s) => decode(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Readable parts of an HTML page: title, description, headings, main text, links. */
export function readHtml(html, baseUrl) {
  const h = String(html || '');
  const meta = (name) => {
    const m = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*>`, 'i').exec(h);
    return m ? decode((/content=["']([^"']*)["']/i.exec(m[0]) || [])[1] || '').trim() : '';
  };
  const title = strip((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h) || [])[1] || '') || meta('og:title');
  const description = meta('description') || meta('og:description');
  const headings = [];
  for (const m of h.matchAll(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const t = strip(m[2]);
    if (t && t.length < 160) headings.push({ level: Number(m[1]), text: t });
  }
  const body = h
    .replace(/<(script|style|noscript|svg|nav|footer|header|form|aside)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const main = (/<(main|article)[^>]*>([\s\S]*?)<\/\1>/i.exec(body) || [])[2] || body;
  const text = strip(main.replace(/<\/(p|li|h[1-6]|div|br|tr)>/gi, '\n'));
  const links = [];
  for (const m of h.matchAll(/<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const u = new URL(decode(m[1]), baseUrl);
      if (/^https?:$/.test(u.protocol)) links.push({ url: u.toString(), text: strip(m[2]).slice(0, 120) });
    } catch { /* not a link */ }
  }
  return { title, description, headings: headings.slice(0, 40), text: text.slice(0, 20_000), links };
}

/** URLs from a sitemap (or sitemap index: follows up to 3 child sitemaps). */
export async function readSitemap(siteUrl, { limit = 300 } = {}) {
  const base = normalizeUrl(siteUrl);
  const tryUrls = [new URL('/sitemap.xml', base), new URL('/sitemap_index.xml', base), new URL('/wp-sitemap.xml', base)];
  try {
    const robots = await safeFetch(new URL('/robots.txt', base), { timeoutMs: 6000, maxBytes: 100_000 });
    for (const m of robots.text.matchAll(/^sitemap:\s*(\S+)/gim)) tryUrls.unshift(new URL(m[1]));
  } catch { /* no robots.txt */ }
  const seen = new Set();
  const urls = [];
  const queue = [...new Set(tryUrls.map(String))];
  let fetched = 0;
  while (queue.length && fetched < 5 && urls.length < limit) {
    const sm = queue.shift();
    if (seen.has(sm)) continue;
    seen.add(sm);
    let r;
    try {
      r = await safeFetch(sm, { timeoutMs: 8000, maxBytes: 5_000_000 });
    } catch {
      continue;
    }
    if (!r.ok || !/<(urlset|sitemapindex)/i.test(r.text)) continue;
    fetched++;
    const locs = [...r.text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decode(m[1]));
    if (/<sitemapindex/i.test(r.text)) queue.push(...locs.filter((l) => !/(image|video|tag|author|category)/i.test(l)).slice(0, 3));
    else for (const l of locs) if (urls.length < limit) urls.push(l);
  }
  return [...new Set(urls)];
}

/** A readable title for a URL path when the page itself was not fetched. */
export function titleFromUrl(u) {
  try {
    const p = new URL(u).pathname.replace(/\/$/, '').split('/').pop() || '';
    return decodeURIComponent(p).replace(/\.[a-z]+$/i, '').replace(/[-_]+/g, ' ').trim();
  } catch {
    return '';
  }
}
