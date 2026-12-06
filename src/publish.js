/**
 * Publishing: bl0ggers (OAuth, bl0ggers.js), WordPress (REST API + application
 * password), Ghost (Admin API key), DEV (API key), Hashnode (personal access
 * token), Micropub (Micro.blog and any IndieWeb site, app token), or any
 * webhook (JSON, HMAC-SHA256 signed; presets for Zapier, Make, n8n, Pipedream). Credentials are encrypted
 * at rest (AES-256-GCM) with a key from SECRETS_KEY or, failing that, a key
 * file in the app's state directory (/data, snapshotted with the database).
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderMarkdown } from './markdown.js';
import { all, one, q } from './db.js';
import { normalizeUrl, safeFetch } from './net.js';
import { getArticle } from './writer.js';
import { sendBl0ggers } from './bl0ggers.js';
import { imageBytes } from './images.js';
import { GwError, esc, newId, str } from './util.js';

export const KINDS = ['bl0ggers', 'wordpress', 'ghost', 'devto', 'hashnode', 'micropub', 'webhook'];

/** What each target needs, for the app, the API and agents (GET /api/v1/integrations/providers). */
export const PROVIDERS = [
  { kind: 'bl0ggers', name: 'bl0ggers', auth: 'oauth', connect: '/integrations/bl0ggers/start', fields: [], help: 'Sign in at bl0ggers.com and pick a publication. Re-publishing updates the same post.' },
  { kind: 'wordpress', name: 'WordPress', auth: 'fields', fields: ['site', 'username', 'app_password'], help: 'Users > Profile > Application Passwords.' },
  { kind: 'ghost', name: 'Ghost', auth: 'fields', fields: ['site', 'admin_key'], help: 'Settings > Integrations > Add custom integration; copy the Admin API key.' },
  { kind: 'devto', name: 'DEV (dev.to)', auth: 'fields', fields: ['api_key'], help: 'dev.to/settings/extensions > DEV Community API Keys.' },
  { kind: 'hashnode', name: 'Hashnode', auth: 'fields', fields: ['site', 'token'], help: 'hashnode.com/settings/developer > Personal Access Token; site is your blog host, e.g. blog.example.com.' },
  { kind: 'micropub', name: 'Micro.blog / Micropub', auth: 'fields', fields: ['url', 'token'], help: 'Micro.blog: Account > App tokens, endpoint https://micro.blog/micropub. Any other IndieWeb site: its Micropub endpoint and a token.' },
  { kind: 'webhook', name: 'Webhook', auth: 'fields', fields: ['url', 'name', 'secret', 'preset'], help: 'A signed JSON POST to any URL.', presets: ['custom', 'zapier', 'make', 'n8n', 'pipedream'] },
];

/** Automation hubs that take a plain JSON webhook; only the default name and URL check differ. */
export const WEBHOOK_PRESETS = {
  custom: { name: 'Webhook', hosts: null },
  zapier: { name: 'Zapier', hosts: ['hooks.zapier.com'] },
  make: { name: 'Make', hosts: ['hook.make.com', 'hook.eu1.make.com', 'hook.eu2.make.com', 'hook.us1.make.com', 'hook.us2.make.com', 'hook.integromat.com'] },
  n8n: { name: 'n8n', hosts: null },
  pipedream: { name: 'Pipedream', hosts: [], suffix: '.m.pipedream.net' },
};

const hostOf = (raw) => { try { return normalizeUrl(raw).host; } catch { return ''; } };

let key = null;
function secretKey() {
  if (key) return key;
  if (process.env.SECRETS_KEY) {
    key = createHash('sha256').update(process.env.SECRETS_KEY).digest();
    return key;
  }
  const dir = process.env.DATA_DIR || '/data';
  const file = join(dir, 'secrets.key');
  try {
    if (!existsSync(file)) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
    }
    key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
  } catch (e) {
    if (e.code === 'EEXIST') return secretKey();
    throw new GwError('publishing credentials cannot be stored on this server (no SECRETS_KEY and no writable DATA_DIR)', 500);
  }
  return key;
}

export function seal(plain) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', secretKey(), iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`;
}
export function unseal(box) {
  const [v, iv, tag, enc] = String(box || '').split('.');
  if (v !== 'v1') throw new GwError('stored credentials are unreadable; add the integration again', 500);
  const d = createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64url')), d.final()]).toString('utf8');
}

export const listIntegrations = (account) => all('SELECT id, kind, name, target, created_at FROM integrations WHERE account_id=$1 ORDER BY created_at DESC', [account.id]);

/** Store a target with an already-checked secret object (bl0ggers OAuth lands here). */
export async function addSealed(account, { kind, name, target, secret }) {
  const id = newId(10);
  await q('INSERT INTO integrations (id, account_id, kind, name, target, secret_enc) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, account.id, kind, str(name, 80), target, seal(JSON.stringify(secret))]);
  return one('SELECT id, kind, name, target, created_at FROM integrations WHERE id=$1', [id]);
}

/**
 * wordpress: { site, username, app_password }
 * ghost:     { site, admin_key }   (the "id:secret" Admin API key)
 * devto:     { api_key }
 * hashnode:  { site, token }       (site = the blog host; its publication id is looked up now)
 * micropub:  { url, token }        (url = the Micropub endpoint)
 * webhook:   { url, secret?, preset? } (a secret is generated when not given)
 * bl0ggers is OAuth only: GET /integrations/bl0ggers/start in a browser.
 */
export async function addIntegration(account, input) {
  const kind = String(input.kind || '');
  if (!KINDS.includes(kind)) throw new GwError(`kind must be one of ${KINDS.join(', ')}`);
  if (kind === 'bl0ggers') throw new GwError('bl0ggers connects with OAuth: open /integrations/bl0ggers/start in a signed-in browser (the Publishing page has the button)');
  let target;
  let secret;
  let defaultName = '';
  if (kind === 'wordpress') {
    target = normalizeUrl(input.site).origin + normalizeUrl(input.site).pathname.replace(/\/wp-admin.*$|\/$/g, '');
    if (!input.username || !input.app_password) throw new GwError('WordPress needs a username and an application password (Users > Profile > Application Passwords)');
    secret = JSON.stringify({ username: str(input.username, 120), app_password: String(input.app_password).replace(/\s+/g, '') });
  } else if (kind === 'ghost') {
    target = normalizeUrl(input.site).origin;
    if (!/^[0-9a-f]{24}:[0-9a-f]{64}$/i.test(String(input.admin_key || '').trim())) throw new GwError('Ghost needs its Admin API key (Settings > Integrations > Add custom integration), shaped id:secret');
    secret = JSON.stringify({ admin_key: String(input.admin_key).trim() });
  } else if (kind === 'devto') {
    const apiKey = String(input.api_key || '').trim();
    if (!/^[A-Za-z0-9]{16,64}$/.test(apiKey)) throw new GwError('DEV needs an API key (dev.to/settings/extensions)');
    const r = await safeFetch('https://dev.to/api/users/me', { headers: { 'api-key': apiKey, accept: 'application/vnd.forem.api-v1+json' }, timeoutMs: 15_000 });
    if (!r.ok) throw new GwError(`DEV did not accept that key (${r.status})`);
    let me = {};
    try { me = JSON.parse(r.text); } catch { /* keep going */ }
    target = me.username ? `https://dev.to/${me.username}` : 'https://dev.to';
    defaultName = me.username ? `DEV @${me.username}` : 'DEV';
    secret = JSON.stringify({ api_key: apiKey });
  } else if (kind === 'hashnode') {
    const token = String(input.token || '').trim();
    const host = hostOf(input.site);
    if (!token || !host) throw new GwError('Hashnode needs your blog host (blog.example.com or name.hashnode.dev) and a personal access token');
    const d = await hashnodeGql(token, 'query($host:String!){publication(host:$host){id url title}}', { host });
    const p = d.publication;
    if (!p?.id) throw new GwError(`Hashnode has no publication at ${host}`);
    target = p.url || `https://${host}`;
    defaultName = `Hashnode ${p.title || host}`;
    secret = JSON.stringify({ token, publication_id: p.id });
  } else if (kind === 'micropub') {
    target = normalizeUrl(input.url || 'https://micro.blog/micropub').toString();
    const token = String(input.token || '').trim();
    if (!token) throw new GwError('Micropub needs an app token (Micro.blog: Account > App tokens)');
    const r = await safeFetch(`${target}${target.includes('?') ? '&' : '?'}q=config`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, timeoutMs: 15_000 });
    if (r.status === 401 || r.status === 403) throw new GwError('the Micropub endpoint did not accept that token');
    defaultName = new URL(target).host === 'micro.blog' ? 'Micro.blog' : `Micropub ${new URL(target).host}`;
    secret = JSON.stringify({ token });
  } else {
    const preset = Object.hasOwn(WEBHOOK_PRESETS, input.preset || '') ? input.preset : 'custom';
    const p = WEBHOOK_PRESETS[preset];
    target = normalizeUrl(input.url).toString();
    const host = new URL(target).host;
    if (p.hosts && !p.hosts.includes(host) && !(p.suffix && host.endsWith(p.suffix))) {
      throw new GwError(`that does not look like a ${p.name} webhook URL`);
    }
    defaultName = preset === 'custom' ? `webhook ${host}` : p.name;
    secret = JSON.stringify({ secret: str(input.secret, 200) || randomBytes(24).toString('base64url') });
  }
  const id = newId(10);
  await q('INSERT INTO integrations (id, account_id, kind, name, target, secret_enc) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, account.id, kind, str(input.name, 80) || defaultName || `${kind} ${new URL(target).host}`, target, seal(secret)]);
  const out = await one('SELECT id, kind, name, target, created_at FROM integrations WHERE id=$1', [id]);
  if (kind === 'webhook') out.signing_secret = JSON.parse(secret).secret; // shown once
  return out;
}

export async function removeIntegration(account, id) {
  const r = await q('DELETE FROM integrations WHERE id=$1 AND account_id=$2', [str(id, 40), account.id]);
  if (!r.rowCount) throw new GwError('integration not found', 404);
  return { deleted: id };
}

/** Article as HTML (body only, no H1: CMSs render the title themselves). */
export function articleHtml(a) {
  return renderMarkdown(a.markdown);
}

/** Full standalone HTML document (export). */
export function articleDocument(a) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(a.title)}</title><meta name="description" content="${esc(a.meta_description)}">
</head><body><article><h1>${esc(a.title)}</h1>
${articleHtml(a)}</article></body></html>
`;
}

export function articleMarkdown(a) {
  return `---\ntitle: ${JSON.stringify(a.title)}\ndescription: ${JSON.stringify(a.meta_description)}\nslug: ${a.slug}\nkeyword: ${JSON.stringify(a.keyword)}\n${a.featured_image?.url ? `image: ${JSON.stringify(a.featured_image.url)}\n` : ''}---\n\n# ${a.title}\n\n${a.markdown}`;
}

/** Ghost Admin API token: a 5-minute HS256 JWT signed with the key's hex secret. */
export function ghostToken(adminKey, now = Math.floor(Date.now() / 1000)) {
  const [id, secret] = adminKey.split(':');
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'HS256', typ: 'JWT', kid: id });
  const body = b64({ iat: now, exp: now + 300, aud: '/admin/' });
  const sig = createHmac('sha256', Buffer.from(secret, 'hex')).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

async function hashnodeGql(token, query, variables) {
  const r = await safeFetch('https://gql.hashnode.com/', {
    method: 'POST', timeoutMs: 30_000,
    headers: { 'content-type': 'application/json', authorization: token, accept: 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  let d = {};
  try { d = JSON.parse(r.text); } catch { /* not json */ }
  if (!r.ok || d.errors?.length) throw new GwError(`Hashnode said ${r.status}: ${str(d.errors?.[0]?.message || r.text, 200)}`, 502);
  return d.data || {};
}

async function send(integration, a, status) {
  const secret = JSON.parse(unseal(integration.secret_enc));
  if (integration.kind === 'bl0ggers') return sendBl0ggers(integration, secret, a, status);
  const html = articleHtml(a);
  const live = status === 'publish';
  const cover = a.featured_image?.url ? a.featured_image : null;
  if (integration.kind === 'devto') {
    const r = await safeFetch('https://dev.to/api/articles', {
      method: 'POST', timeoutMs: 30_000,
      headers: { 'content-type': 'application/json', 'api-key': secret.api_key, accept: 'application/vnd.forem.api-v1+json' },
      body: JSON.stringify({ article: { title: a.title, body_markdown: a.markdown, published: live, description: str(a.meta_description, 250), ...(cover ? { main_image: cover.url } : {}) } }),
    });
    let d = {};
    try { d = JSON.parse(r.text); } catch { /* not json */ }
    if (!r.ok) throw new GwError(`DEV said ${r.status}: ${str(d.error || r.text, 200)}`, 502);
    return { remote_url: live ? (d.url || '') : 'https://dev.to/dashboard', remote_id: d.id };
  }
  if (integration.kind === 'hashnode') {
    const input = {
      title: a.title, contentMarkdown: a.markdown, publicationId: secret.publication_id, slug: a.slug,
      metaTags: { title: a.title, description: str(a.meta_description, 300), ...(cover ? { image: cover.url } : {}) },
      ...(cover ? { coverImageOptions: { coverImageURL: cover.url } } : {}),
    };
    if (live) {
      const d = await hashnodeGql(secret.token, 'mutation($input:PublishPostInput!){publishPost(input:$input){post{id url}}}', { input: { ...input, tags: [] } });
      return { remote_url: d.publishPost?.post?.url || integration.target, remote_id: d.publishPost?.post?.id };
    }
    const d = await hashnodeGql(secret.token, 'mutation($input:CreateDraftInput!){createDraft(input:$input){draft{id}}}', { input });
    const draftId = d.createDraft?.draft?.id;
    return { remote_url: draftId ? `https://hashnode.com/draft/${draftId}` : integration.target, remote_id: draftId };
  }
  if (integration.kind === 'micropub') {
    const r = await safeFetch(integration.target, {
      method: 'POST', timeoutMs: 30_000,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${secret.token}`, accept: 'application/json' },
      body: JSON.stringify({
        type: ['h-entry'],
        properties: { name: [a.title], content: [{ html }], summary: [a.meta_description], 'mp-slug': [a.slug], 'post-status': [live ? 'published' : 'draft'], ...(cover ? { photo: [{ value: cover.url, alt: cover.alt }] } : {}) },
      }),
    });
    if (!r.ok) throw new GwError(`the Micropub endpoint said ${r.status}: ${str(r.text, 200)}`, 502);
    return { remote_url: r.headers.get('location') || '' };
  }
  if (integration.kind === 'wordpress') {
    const basic = `Basic ${Buffer.from(`${secret.username}:${secret.app_password}`).toString('base64')}`;
    // The cover is uploaded to the Media Library (featured_media needs a local attachment); in-article images stay hotlinked.
    let featuredMedia = null;
    const img = cover ? await imageBytes(cover.id) : null;
    if (img) {
      const ext = img.mime === 'image/jpeg' ? 'jpg' : img.mime === 'image/webp' ? 'webp' : 'png';
      const up = await safeFetch(`${integration.target}/wp-json/wp/v2/media`, {
        method: 'POST', body: img.bytes, timeoutMs: 60_000,
        headers: { 'content-type': img.mime, 'content-disposition': `attachment; filename="${a.slug || 'cover'}.${ext}"`, authorization: basic, accept: 'application/json' },
      });
      try {
        const m = JSON.parse(up.text);
        if (up.ok && m.id) {
          featuredMedia = m.id;
          await safeFetch(`${integration.target}/wp-json/wp/v2/media/${m.id}`, {
            method: 'POST', timeoutMs: 20_000, headers: { 'content-type': 'application/json', authorization: basic },
            body: JSON.stringify({ alt_text: cover.alt || a.title }),
          }).catch(() => {});
        }
      } catch { /* publish without a cover rather than fail */ }
    }
    const r = await safeFetch(`${integration.target}/wp-json/wp/v2/posts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: basic, accept: 'application/json' },
      body: JSON.stringify({ title: a.title, content: html, excerpt: a.meta_description, slug: a.slug, status: status === 'publish' ? 'publish' : 'draft', ...(featuredMedia ? { featured_media: featuredMedia } : {}) }),
      timeoutMs: 30_000,
    });
    let d = {};
    try { d = JSON.parse(r.text); } catch { /* not json */ }
    if (!r.ok) throw new GwError(`WordPress said ${r.status}: ${str(d.message || r.text, 200)}`, 502);
    return { remote_url: d.link || `${integration.target}/?p=${d.id}`, remote_id: d.id };
  }
  if (integration.kind === 'ghost') {
    const r = await safeFetch(`${integration.target}/ghost/api/admin/posts/?source=html`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Ghost ${ghostToken(secret.admin_key)}`, 'accept-version': 'v5.0' },
      body: JSON.stringify({ posts: [{ title: a.title, html, slug: a.slug, custom_excerpt: a.meta_description.slice(0, 300), meta_description: a.meta_description, status: status === 'publish' ? 'published' : 'draft', ...(cover ? { feature_image: cover.url, feature_image_alt: str(cover.alt, 190) } : {}) }] }),
      timeoutMs: 30_000,
    });
    let d = {};
    try { d = JSON.parse(r.text); } catch { /* not json */ }
    if (!r.ok) throw new GwError(`Ghost said ${r.status}: ${str(d.errors?.[0]?.message || r.text, 200)}`, 502);
    return { remote_url: d.posts?.[0]?.url || integration.target, remote_id: d.posts?.[0]?.id };
  }
  const payload = JSON.stringify({
    event: 'article.publish', status, id: a.id, title: a.title, slug: a.slug, meta_description: a.meta_description, keyword: a.keyword,
    markdown: a.markdown, html, words: a.words,
    featured_image: cover ? { url: cover.url, alt: cover.alt } : null,
    images: (a.images || []).filter((i) => i.url).map((i) => ({ url: i.url, alt: i.alt, role: i.role, heading: i.heading })), seo_score: a.seo?.score ?? null, sent_at: new Date().toISOString(),
  });
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', secret.secret).update(`${ts}.${payload}`).digest('hex');
  const r = await safeFetch(integration.target, {
    method: 'POST', body: payload, timeoutMs: 20_000,
    headers: { 'content-type': 'application/json', 'x-ghostwriter-signature': `t=${ts},v1=${sig}` },
  });
  if (!r.ok) throw new GwError(`the webhook answered ${r.status}`, 502);
  let remote = '';
  try { remote = JSON.parse(r.text).url || ''; } catch { /* plain answer */ }
  return { remote_url: remote };
}

export async function publishArticle(account, articleId, { integration_id: integrationId, status = 'draft' }) {
  const a = await getArticle(account, articleId);
  if (a.state !== 'done') throw new GwError('the article is not finished yet', 409);
  const integ = await one('SELECT * FROM integrations WHERE id=$1 AND account_id=$2', [str(integrationId, 40), account.id]);
  if (!integ) throw new GwError('integration not found', 404);
  const id = newId(10);
  try {
    const out = await send(integ, a, status === 'publish' ? 'publish' : 'draft');
    await q('INSERT INTO publications (id, article_id, integration_id, status, remote_url) VALUES ($1,$2,$3,$4,$5)', [id, a.id, integ.id, status, out.remote_url || '']);
    return { published: true, status, integration: integ.name, ...out };
  } catch (e) {
    await q('INSERT INTO publications (id, article_id, integration_id, status, error) VALUES ($1,$2,$3,$4,$5)', [id, a.id, integ.id, 'failed', String(e.message).slice(0, 300)]);
    if (e instanceof GwError) throw e;
    throw new GwError(`could not reach ${hostOf(integ.target) || integ.kind}: ${String(e.message).slice(0, 120)}`, 502);
  }
}

export const publications = (account, articleId) => all(`SELECT p.id, p.status, p.remote_url, p.error, p.at, i.name AS integration FROM publications p
  JOIN articles a ON a.id=p.article_id LEFT JOIN integrations i ON i.id=p.integration_id WHERE a.id=$1 AND a.account_id=$2 ORDER BY p.at DESC`, [str(articleId, 40), account.id]);
