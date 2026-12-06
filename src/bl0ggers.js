/**
 * bl0ggers.com publishing, signed in with OAuth instead of a pasted key.
 *
 * bl0ggers is an OAuth 2.1 authorization server (RFC 8414 metadata, RFC 7591
 * dynamic registration of public clients, code + PKCE S256, RFC 9207 `iss`,
 * rotating refresh tokens). A grant is one bl0ggers user x one publication,
 * chosen on bl0ggers' consent page, and its access token (`blgoat_...`) is
 * accepted by the bl0ggers MCP endpoint, so posts go out as JSON-RPC
 * `tools/call create_post` with `external_id` = the article id (a re-publish
 * updates the same post instead of making a duplicate).
 *
 * ghost.writer registers itself once per redirect URI and keeps the client_id
 * in `kv`. The in-flight PKCE verifier lives in `oauth_pending`, keyed by
 * state and tied to this browser by a cookie. Tokens are sealed like every
 * other publishing credential (AES-256-GCM, publish.js).
 */
import { createHash, randomBytes } from 'node:crypto';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { one, q } from './db.js';
import { who } from './auth.js';
import { GwError, newId, str } from './util.js';
import { NAME, SITE } from './version.js';

const STATE_COOKIE = 'gw_blg';
const CALLBACK_PATH = '/integrations/bl0ggers/callback';

export const origin = () => (process.env.BL0GGERS_ORIGIN || 'https://bl0ggers.com').replace(/\/+$/, '');
const redirectUri = () => `${SITE.replace(/\/$/, '')}${CALLBACK_PATH}`;
const secure = () => SITE.startsWith('https:');

/** Fetch for bl0ggers itself: a fixed, trusted origin, so no SSRF guard (tests point it at localhost). */
let fetchImpl = (...a) => fetch(...a);
export const setFetch = (f) => { fetchImpl = f; };

async function call(url, { method = 'GET', headers = {}, body, form } = {}) {
  const init = { method, headers: { accept: 'application/json', 'user-agent': `${NAME} (+${SITE})`, ...headers }, signal: AbortSignal.timeout(30_000) };
  if (form) {
    init.headers['content-type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let r;
  try {
    r = await fetchImpl(url, init);
  } catch (e) {
    throw new GwError(`could not reach bl0ggers: ${String(e.message).slice(0, 120)}`, 502);
  }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, ok: r.ok, json, text };
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
export const pkcePair = () => {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
};

/** Our client_id at bl0ggers, registered on first use (per redirect URI, so a SITE_URL change re-registers). */
async function clientId() {
  const k = `bl0ggers_client:${origin()}:${redirectUri()}`;
  const row = await one('SELECT v FROM kv WHERE k=$1', [k]);
  if (row) return row.v;
  const r = await call(`${origin()}/api/oauth/register`, {
    method: 'POST',
    body: {
      client_name: NAME, client_uri: SITE, logo_uri: `${SITE}static/icon.svg`,
      redirect_uris: [redirectUri()], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    },
  });
  if (!r.ok || !r.json?.client_id) throw new GwError(`bl0ggers would not register ${NAME}: ${str(r.json?.error_description || r.text, 200)}`, 502);
  await q('INSERT INTO kv (k, v) VALUES ($1,$2) ON CONFLICT (k) DO NOTHING', [k, r.json.client_id]);
  return (await one('SELECT v FROM kv WHERE k=$1', [k])).v;
}

/** Forget the registration (bl0ggers answered invalid_client: it was deleted there). */
const forgetClient = () => q('DELETE FROM kv WHERE k=$1', [`bl0ggers_client:${origin()}:${redirectUri()}`]);

const backToApp = (msg, ok) => `/app?${ok ? 'connected' : 'publish_error'}=${encodeURIComponent(msg)}#publish`;

/** One MCP tool call with an access token. Returns the tool's `data`, or throws. */
async function tool(accessToken, name, args) {
  const r = await call(`${origin()}/api/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  if (r.status === 401) {
    const e = new GwError('bl0ggers sign-in expired', 401);
    e.expired = true;
    throw e;
  }
  if (!r.ok) throw new GwError(`bl0ggers said ${r.status}: ${str(r.json?.error?.message || r.text, 200)}`, 502);
  if (r.json?.error) throw new GwError(`bl0ggers: ${str(r.json.error.message, 200)}`, 502);
  const res = r.json?.result;
  if (res?.isError) throw new GwError(`bl0ggers: ${str(res.content?.[0]?.text, 300)}`, 502);
  return res?.structuredContent?.data ?? (() => { try { return JSON.parse(res?.content?.[0]?.text); } catch { return {}; } })();
}

async function token(form) {
  const r = await call(`${origin()}/api/oauth/token`, { method: 'POST', form });
  if (!r.ok || !r.json?.access_token) {
    const e = new GwError(`bl0ggers token: ${str(r.json?.error_description || r.json?.error || r.text, 200)}`, 502);
    e.code = r.json?.error;
    throw e;
  }
  return { access_token: r.json.access_token, refresh_token: r.json.refresh_token, expires_at: Date.now() + (Number.isFinite(Number(r.json.expires_in ?? NaN)) ? Number(r.json.expires_in) : 3600) * 1000 };
}

export function mountBl0ggers(app) {
  app.get('/integrations/bl0ggers/start', async (c) => {
    const account = await who(c).catch(() => null);
    if (!account) return c.redirect(backToApp('Sign in to ghost.writer first, then connect bl0ggers.', false), 302);
    let cid;
    try {
      cid = await clientId();
    } catch (e) {
      return c.redirect(backToApp(e.message, false), 302);
    }
    const state = newId(24);
    const { verifier, challenge } = pkcePair();
    await q(`INSERT INTO oauth_pending (state, account_id, provider, verifier, client_id, expires_at) VALUES ($1,$2,'bl0ggers',$3,$4, now() + interval '10 minutes')`,
      [state, account.id, verifier, cid]);
    setCookie(c, STATE_COOKIE, state, { path: '/integrations/bl0ggers', httpOnly: true, secure: secure(), sameSite: 'Lax', maxAge: 600 });
    const u = new URL(`${origin()}/oauth/authorize`);
    for (const [k, v] of Object.entries({
      response_type: 'code', client_id: cid, redirect_uri: redirectUri(), code_challenge: challenge, code_challenge_method: 'S256',
      state, scope: 'mcp', resource: `${origin()}/api/mcp`,
    })) u.searchParams.set(k, v);
    c.header('cache-control', 'no-store');
    return c.redirect(u.toString(), 302);
  });

  app.get(CALLBACK_PATH, async (c) => {
    const state = c.req.query('state') || '';
    const cookie = getCookie(c, STATE_COOKIE) || '';
    deleteCookie(c, STATE_COOKIE, { path: '/integrations/bl0ggers' });
    c.header('cache-control', 'no-store');
    if (!state || state !== cookie) return c.redirect(backToApp('That bl0ggers sign-in was started in another browser or has expired. Try again.', false), 302);
    const pending = await one(`DELETE FROM oauth_pending WHERE state=$1 AND provider='bl0ggers' AND expires_at > now() RETURNING *`, [state]);
    if (!pending) return c.redirect(backToApp('That bl0ggers sign-in expired. Try again.', false), 302);
    const account = await who(c).catch(() => null);
    if (!account || account.id !== pending.account_id) return c.redirect(backToApp('Signed in as someone else now. Try again.', false), 302);
    if (c.req.query('error')) {
      if (c.req.query('error') === 'invalid_client') await forgetClient();
      return c.redirect(backToApp(`bl0ggers: ${str(c.req.query('error_description') || c.req.query('error'), 200)}`, false), 302);
    }
    const iss = c.req.query('iss');
    if (iss && iss.replace(/\/+$/, '') !== origin()) return c.redirect(backToApp('That answer did not come from bl0ggers.', false), 302);
    const code = c.req.query('code');
    if (!code) return c.redirect(backToApp('bl0ggers sent no code back.', false), 302);
    try {
      const tok = await token({ grant_type: 'authorization_code', code, code_verifier: pending.verifier, redirect_uri: redirectUri(), client_id: pending.client_id });
      const pub = await tool(tok.access_token, 'get_publication', {});
      const { addSealed } = await import('./publish.js');
      const target = str(pub.url, 300) || origin();
      const name = `bl0ggers: ${str(pub.title || pub.slug, 60) || new URL(target).host}`;
      // Reconnecting the same publication replaces the old grant rather than adding a twin.
      await q(`DELETE FROM integrations WHERE account_id=$1 AND kind='bl0ggers' AND target=$2`, [account.id, target]);
      await addSealed(account, { kind: 'bl0ggers', name, target, secret: { ...tok, client_id: pending.client_id } });
      return c.redirect(backToApp(`Connected ${name}`, true), 302);
    } catch (e) {
      return c.redirect(backToApp(e.message, false), 302);
    }
  });
}

/* ------------------------------------------------------------ publishing -- */

const refreshing = new Map();

/** A live access token for an integration, refreshing (and re-sealing) when it is near expiry or `force`. */
async function liveToken(integration, secret, { force = false } = {}) {
  if (!force && secret.expires_at - Date.now() > 60_000) return secret.access_token;
  // One refresh at a time per integration: refresh tokens rotate, so a second racer would lose the grant.
  if (!refreshing.has(integration.id)) {
    refreshing.set(integration.id, (async () => {
      const { seal, unseal } = await import('./publish.js');
      // Another request may have refreshed already; read the latest sealed copy first.
      const row = await one('SELECT secret_enc FROM integrations WHERE id=$1', [integration.id]);
      const cur = row ? JSON.parse(unseal(row.secret_enc)) : secret;
      if (!force && cur.expires_at - Date.now() > 60_000) return cur.access_token;
      if (force && cur.access_token !== secret.access_token) return cur.access_token;
      let tok;
      try {
        tok = await token({ grant_type: 'refresh_token', refresh_token: cur.refresh_token, client_id: cur.client_id });
      } catch (e) {
        if (e.code === 'invalid_grant') throw new GwError('the bl0ggers sign-in was revoked or expired: remove this target and connect bl0ggers again', 401);
        throw e;
      }
      await q('UPDATE integrations SET secret_enc=$1 WHERE id=$2', [seal(JSON.stringify({ ...cur, ...tok })), integration.id]);
      return tok.access_token;
    })().finally(() => refreshing.delete(integration.id)));
  }
  return refreshing.get(integration.id);
}

export async function sendBl0ggers(integration, secret, a, status) {
  const args = {
    title: a.title, markdown: a.markdown, excerpt: str(a.meta_description, 300), slug: a.slug,
    status: status === 'publish' ? 'published' : 'draft', external_id: `ghostwriter:${a.id}`,
    ...(a.featured_image?.url ? { image_url: a.featured_image.url } : {}),
  };
  let access = await liveToken(integration, secret);
  let d;
  try {
    d = await tool(access, 'create_post', args);
  } catch (e) {
    if (!e.expired) throw e;
    access = await liveToken(integration, secret, { force: true });
    d = await tool(access, 'create_post', args);
  }
  return { remote_url: d.url || integration.target, remote_id: d.id };
}
