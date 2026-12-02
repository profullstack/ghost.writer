/**
 * Publishing: WordPress (REST API + application password), Ghost (Admin API
 * key), or any webhook (JSON, HMAC-SHA256 signed). Credentials are encrypted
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
import { GwError, esc, newId, str } from './util.js';

export const KINDS = ['wordpress', 'ghost', 'webhook'];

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

/**
 * wordpress: { site, username, app_password }
 * ghost:     { site, admin_key }   (the "id:secret" Admin API key)
 * webhook:   { url, secret? }      (a secret is generated when not given)
 */
export async function addIntegration(account, input) {
  const kind = String(input.kind || '');
  if (!KINDS.includes(kind)) throw new GwError(`kind must be one of ${KINDS.join(', ')}`);
  let target;
  let secret;
  if (kind === 'wordpress') {
    target = normalizeUrl(input.site).origin + normalizeUrl(input.site).pathname.replace(/\/wp-admin.*$|\/$/g, '');
    if (!input.username || !input.app_password) throw new GwError('WordPress needs a username and an application password (Users > Profile > Application Passwords)');
    secret = JSON.stringify({ username: str(input.username, 120), app_password: String(input.app_password).replace(/\s+/g, '') });
  } else if (kind === 'ghost') {
    target = normalizeUrl(input.site).origin;
    if (!/^[0-9a-f]{24}:[0-9a-f]{64}$/i.test(String(input.admin_key || '').trim())) throw new GwError('Ghost needs its Admin API key (Settings > Integrations > Add custom integration), shaped id:secret');
    secret = JSON.stringify({ admin_key: String(input.admin_key).trim() });
  } else {
    target = normalizeUrl(input.url).toString();
    secret = JSON.stringify({ secret: str(input.secret, 200) || randomBytes(24).toString('base64url') });
  }
  const id = newId(10);
  await q('INSERT INTO integrations (id, account_id, kind, name, target, secret_enc) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, account.id, kind, str(input.name, 80) || `${kind} ${new URL(target).host}`, target, seal(secret)]);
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
  return `---\ntitle: ${JSON.stringify(a.title)}\ndescription: ${JSON.stringify(a.meta_description)}\nslug: ${a.slug}\nkeyword: ${JSON.stringify(a.keyword)}\n---\n\n# ${a.title}\n\n${a.markdown}`;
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

async function send(integration, a, status) {
  const secret = JSON.parse(unseal(integration.secret_enc));
  const html = articleHtml(a);
  if (integration.kind === 'wordpress') {
    const r = await safeFetch(`${integration.target}/wp-json/wp/v2/posts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${secret.username}:${secret.app_password}`).toString('base64')}`, accept: 'application/json' },
      body: JSON.stringify({ title: a.title, content: html, excerpt: a.meta_description, slug: a.slug, status: status === 'publish' ? 'publish' : 'draft' }),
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
      body: JSON.stringify({ posts: [{ title: a.title, html, slug: a.slug, custom_excerpt: a.meta_description.slice(0, 300), meta_description: a.meta_description, status: status === 'publish' ? 'published' : 'draft' }] }),
      timeoutMs: 30_000,
    });
    let d = {};
    try { d = JSON.parse(r.text); } catch { /* not json */ }
    if (!r.ok) throw new GwError(`Ghost said ${r.status}: ${str(d.errors?.[0]?.message || r.text, 200)}`, 502);
    return { remote_url: d.posts?.[0]?.url || integration.target, remote_id: d.posts?.[0]?.id };
  }
  const payload = JSON.stringify({
    event: 'article.publish', status, id: a.id, title: a.title, slug: a.slug, meta_description: a.meta_description, keyword: a.keyword,
    markdown: a.markdown, html, words: a.words, seo_score: a.seo?.score ?? null, sent_at: new Date().toISOString(),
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
    throw new GwError(`could not reach ${new URL(integ.target).host}: ${String(e.message).slice(0, 120)}`, 502);
  }
}

export const publications = (account, articleId) => all(`SELECT p.id, p.status, p.remote_url, p.error, p.at, i.name AS integration FROM publications p
  JOIN articles a ON a.id=p.article_id LEFT JOIN integrations i ON i.id=p.integration_id WHERE a.id=$1 AND a.account_id=$2 ORDER BY p.at DESC`, [str(articleId, 40), account.id]);
