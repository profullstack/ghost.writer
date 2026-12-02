/**
 * Who is calling, and how they sign in.
 *
 * A caller is an account key (gw_...) as `Authorization: Bearer`, or the same
 * key in the `gw` cookie (the web app). Keys are per device and stored hashed.
 *
 * Sign in with CoinPay (OAuth 2.1: code + PKCE S256 + state) binds the account
 * to the CoinPay `sub`, never the email (CoinPay emails are not verified). A
 * browser that already has a trial account links it on first sign-in.
 *
 * CLI / desktop: device login. POST /api/v1/auth/device -> user code + link;
 * the person approves in a browser; the CLI polls /api/v1/auth/device/token.
 */
import { randomBytes } from 'node:crypto';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import {
  exchangeCoinPayCode, fetchCoinPayUserinfo, generateCoinPayPkcePair, generateCoinPayState, getCoinPayAuthorizeUrl, validateCoinPayState,
} from '@profullstack/stack/coinpay';
import { one, q } from './db.js';
import { accountForKey, accountForSub, mintKey } from './accounts.js';
import { GwError, esc, newId, sha } from './util.js';
import { SITE } from './version.js';

export const KEY_COOKIE = 'gw';
const STATE_COOKIE = 'gw_oauth';
const secure = () => SITE.startsWith('https:');

export const clientIp = (req) => req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'local';

export function keyFrom(c) {
  const m = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') || '');
  return m ? m[1] : getCookie(c, KEY_COOKIE) || '';
}

/** The account behind a request, or null. */
export const who = (c) => accountForKey(keyFrom(c));

/** The account behind a request, or a 401 with a way in. */
export async function need(c) {
  const a = await who(c);
  if (!a) throw new GwError(`sign in first: open ${SITE}app, run \`ghostwriter login\`, or send Authorization: Bearer gw_... (POST /api/v1/signup makes a free trial key)`, 401);
  return a;
}

export function rememberKey(c, key) {
  setCookie(c, KEY_COOKIE, key, { path: '/', httpOnly: true, secure: secure(), sameSite: 'Lax', maxAge: 400 * 86400 });
}
export const forgetKey = (c) => deleteCookie(c, KEY_COOKIE, { path: '/' });

export const oauthReady = () => !!(process.env.COINPAY_OAUTH_CLIENT_ID && process.env.COINPAY_OAUTH_CLIENT_SECRET);
const issuer = () => (process.env.COINPAY_OAUTH_ISSUER || 'https://coinpayportal.com').replace(/\/$/, '');
const redirectUri = () => `${SITE}auth/coinpay/callback`;
const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)[^\s\\]*$/.test(n) ? n : '/app');
const withParam = (path, k, v) => `${path}${path.includes('?') ? '&' : '?'}${k}=${encodeURIComponent(v)}`;

export function mountAuth(app, { fetchImpl } = {}) {
  app.get('/signin', (c) => c.redirect(`/auth/coinpay?next=${encodeURIComponent(safeNext(c.req.query('next')))}`, 302));
  app.get('/signout', (c) => {
    forgetKey(c);
    return c.redirect('/', 302);
  });

  app.get('/auth/coinpay', async (c) => {
    const next = safeNext(c.req.query('next'));
    if (!oauthReady()) return c.redirect(withParam(next, 'signin_error', 'Sign-in with CoinPay is not set up yet.'), 302);
    const state = generateCoinPayState();
    const { codeVerifier, codeChallenge } = generateCoinPayPkcePair();
    const device = /^[A-Z0-9-]{4,16}$/.test(c.req.query('device') || '') ? c.req.query('device') : null;
    // A trial account in this browser is linked on first sign-in (one-time intent, never the key itself).
    let link = null;
    const current = await who(c).catch(() => null);
    if (current && !current.coinpay) {
      link = newId(16);
      await q(`INSERT INTO link_intents (id, account_id, expires_at) VALUES ($1,$2, now() + interval '10 minutes')`, [link, current.id]);
    }
    setCookie(c, STATE_COOKIE, Buffer.from(JSON.stringify({ state, codeVerifier, next, link, device })).toString('base64url'), {
      path: '/auth/coinpay', httpOnly: true, secure: secure(), sameSite: 'Lax', maxAge: 600,
    });
    c.header('cache-control', 'no-store');
    return c.redirect(getCoinPayAuthorizeUrl({
      clientId: process.env.COINPAY_OAUTH_CLIENT_ID, redirectUri: redirectUri(), state, codeChallenge, issuer: issuer(), scopes: ['openid', 'profile'],
    }), 302);
  });

  app.get('/auth/coinpay/callback', async (c) => {
    let saved = {};
    try { saved = JSON.parse(Buffer.from(getCookie(c, STATE_COOKIE) || '', 'base64url').toString()); } catch { saved = {}; }
    deleteCookie(c, STATE_COOKIE, { path: '/auth/coinpay' });
    c.header('cache-control', 'no-store');
    const next = safeNext(saved.next);
    const fail = (msg) => c.redirect(withParam(next, 'signin_error', msg), 302);
    if (!oauthReady()) return fail('Sign-in with CoinPay is not set up yet.');
    if (c.req.query('error')) return fail('CoinPay sign-in was cancelled.');
    const code = c.req.query('code');
    if (!code || !validateCoinPayState(c.req.query('state'), saved.state)) return fail('That sign-in link expired. Please try again.');
    let claims;
    try {
      const tokens = await exchangeCoinPayCode({
        code, redirectUri: redirectUri(), clientId: process.env.COINPAY_OAUTH_CLIENT_ID, clientSecret: process.env.COINPAY_OAUTH_CLIENT_SECRET,
        codeVerifier: saved.codeVerifier, issuer: issuer(), ...(fetchImpl ? { fetch: fetchImpl } : {}),
      });
      claims = await fetchCoinPayUserinfo({ accessToken: tokens.access_token, issuer: issuer(), ...(fetchImpl ? { fetch: fetchImpl } : {}) });
    } catch (e) {
      console.error('coinpay sign-in failed', String(e?.message || e).slice(0, 200));
      return fail('CoinPay sign-in did not finish. Please try again.');
    }
    const sub = String(claims?.sub || '');
    if (!sub) return fail('CoinPay did not say who you are. Please try again.');
    const name = String(claims.name || claims.preferred_username || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) || 'Writer';
    let linkAcct = null;
    if (saved.link) {
      const intent = await one('DELETE FROM link_intents WHERE id=$1 AND expires_at > now() RETURNING account_id', [saved.link]);
      linkAcct = intent?.account_id || null;
    }
    const acct = await accountForSub(sub, name, linkAcct, clientIp(c.req.raw));
    if (saved.device) {
      const ok = await approveDevice(saved.device, acct.id);
      return c.html(devicePage(ok ? 'done' : 'expired'));
    }
    rememberKey(c, await mintKey(acct.id, `web sign-in ${new Date().toISOString().slice(0, 10)}`));
    return c.redirect(next, 302);
  });

  /* ---- device login (CLI, desktop) ---- */
  app.post('/api/v1/auth/device', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const device = `gd_${randomBytes(24).toString('base64url')}`;
    const alphabet = 'BCDFGHJKLMNPQRSTVWXZ23456789';
    const pick = () => Array.from(randomBytes(4), (b) => alphabet[b % alphabet.length]).join('');
    const userCode = `${pick()}-${pick()}`;
    await q('DELETE FROM device_logins WHERE expires_at < now()');
    await q(`INSERT INTO device_logins (device_hash, user_code, label, expires_at) VALUES ($1,$2,$3, now() + interval '10 minutes')`,
      [sha(device), userCode, String(body.label || 'cli').slice(0, 60)]);
    return c.json({
      device_code: device, user_code: userCode,
      verification_uri: `${SITE}device`, verification_uri_complete: `${SITE}device?code=${userCode}`,
      expires_in: 600, interval: 3,
    });
  });

  app.post('/api/v1/auth/device/token', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const row = await one('SELECT * FROM device_logins WHERE device_hash=$1', [sha(String(body.device_code || ''))]);
    if (!row || new Date(row.expires_at) < new Date()) return c.json({ error: 'expired_token' }, 400);
    if (row.last_poll && Date.now() - new Date(row.last_poll) < 2000) return c.json({ error: 'slow_down' }, 400);
    await q('UPDATE device_logins SET last_poll=now() WHERE device_hash=$1', [row.device_hash]);
    if (!row.key_plain) return c.json({ error: 'authorization_pending' }, 400);
    await q('DELETE FROM device_logins WHERE device_hash=$1', [row.device_hash]); // deliver once
    return c.json({ key: row.key_plain, token_type: 'account_key' });
  });

  app.get('/device', (c) => c.html(devicePage('ask', c.req.query('code') || '')));
  app.post('/api/v1/auth/device/approve', async (c) => {
    const a = await who(c).catch(() => null);
    if (!a) return c.json({ error: 'sign in first' }, 401);
    const body = await c.req.json().catch(() => ({}));
    const ok = await approveDevice(String(body.user_code || '').toUpperCase().trim(), a.id);
    return ok ? c.json({ ok: true }) : c.json({ error: 'that code expired or was already used' }, 400);
  });
}

async function approveDevice(userCode, accountId) {
  const row = await one('SELECT device_hash, label FROM device_logins WHERE user_code=$1 AND expires_at > now() AND key_plain IS NULL', [userCode]);
  if (!row) return false;
  const key = await mintKey(accountId, row.label || 'device');
  await q('UPDATE device_logins SET key_plain=$2, account_id=$3 WHERE device_hash=$1', [row.device_hash, key, accountId]);
  return true;
}

function devicePage(state, code = '') {
  const body = state === 'done'
    ? '<h1>Done</h1><p>Your terminal is signed in. You can close this tab.</p>'
    : state === 'expired'
      ? '<h1>That code expired</h1><p>Run <code>ghostwriter login</code> again.</p>'
      : `<h1>Sign in a device</h1><p>Confirm the code shown in your terminal:</p>
<form id="f"><input name="code" value="${esc(code)}" placeholder="ABCD-EFGH" required style="font-size:22px;letter-spacing:.1em;text-transform:uppercase;width:12em">
<p><button class="btn primary">Sign in with CoinPay</button> <button class="btn" id="here" type="button">Use the account in this browser</button></p></form>
<p id="msg"></p>
<script>
const f=document.getElementById('f'),msg=document.getElementById('msg');
f.addEventListener('submit',e=>{e.preventDefault();location.href='/auth/coinpay?device='+encodeURIComponent(f.code.value.trim().toUpperCase())+'&next=/device';});
document.getElementById('here').addEventListener('click',async()=>{const r=await fetch('/api/v1/auth/device/approve',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({user_code:f.code.value})});
const j=await r.json();msg.textContent=r.ok?'Done. Your terminal is signed in; you can close this tab.':(j.error||'That did not work.');});
</script>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in a device · ghost.writer</title>
<link rel="stylesheet" href="/static/site.css"></head><body><main class="narrow">${body}</main></body></html>`;
}
