/**
 * Accounts, keys and the word balance.
 *
 * A balance is counted in words. Everything that writes (articles, rewrites,
 * chat, brand import) reserves words up front, then settles: the unused part of
 * a reservation is refunded, and a failed job refunds all of it. Every change is
 * a ledger row whose (reason, ref) is unique, so retries never double-count.
 *
 * Keys (gw_...) are stored hashed. An anonymous trial account is one POST away;
 * Sign in with CoinPay binds an account to a CoinPay `sub` (never the email).
 */
import { randomBytes } from 'node:crypto';
import { CoinPay, readWebhook, verifyWebhook } from '@profullstack/coinpay-onboard';
import { all, one, q, tx } from './db.js';
import { GwError, newId, sha, str } from './util.js';
import { SITE } from './version.js';

export const FREE_WORDS = () => Number(process.env.FREE_WORDS || 3000);
export const SIGNUPS_PER_IP_PER_DAY = () => Number(process.env.SIGNUPS_PER_IP_PER_DAY || 3);

/** Pay-as-you-go packs. Words never expire. */
export const PACKS = [
  { id: 'starter', label: 'Starter', cents: 500, words: 50_000, blurb: 'about 25 long articles' },
  { id: 'writer', label: 'Writer', cents: 2000, words: 250_000, blurb: 'about 125 long articles' },
  { id: 'studio', label: 'Studio', cents: 5000, words: 750_000, blurb: 'about 375 long articles' },
  { id: 'agency', label: 'Agency', cents: 15000, words: 3_000_000, blurb: 'about 1,500 long articles' },
];

const newKey = () => `gw_${randomBytes(24).toString('base64url')}`;

export async function mintKey(accountId, label) {
  const key = newKey();
  await q('INSERT INTO account_keys (key_hash, account_id, label) VALUES ($1,$2,$3)', [sha(key), accountId, str(label, 80)]);
  return key;
}

export async function accountForKey(key) {
  if (!key || !String(key).startsWith('gw_')) return null;
  const k = await one('UPDATE account_keys SET last_used=now() WHERE key_hash=$1 RETURNING account_id', [sha(key)]);
  if (!k) return null;
  return one('UPDATE accounts SET seen_at=now() WHERE id=$1 RETURNING id, name, words, coinpay_sub IS NOT NULL AS coinpay, created_at', [k.account_id]);
}

export const getAccount = (id) => one('SELECT id, name, words, coinpay_sub IS NOT NULL AS coinpay, created_at FROM accounts WHERE id=$1', [id]);

async function createAccount(c, { name, sub = null, ip = '' }) {
  const id = newId(12);
  await c.query('INSERT INTO accounts (id, name, coinpay_sub, signup_ip) VALUES ($1,$2,$3,$4)', [id, name, sub, ip]);
  await c.query('INSERT INTO ledger (account_id, delta, reason, ref, note) VALUES ($1,$2,$3,$4,$5)', [id, FREE_WORDS(), 'trial', id, 'free trial words']);
  await c.query('UPDATE accounts SET words = words + $2 WHERE id=$1', [id, FREE_WORDS()]);
  return id;
}

/** A trial account with FREE_WORDS, a few per IP per day. */
export async function signup({ ip, name }) {
  const n = await one(`SELECT count(*)::int AS n FROM accounts WHERE signup_ip=$1 AND created_at > now() - interval '1 day'`, [ip]);
  if (n.n >= SIGNUPS_PER_IP_PER_DAY()) throw new GwError('too many new accounts from this address today; sign in with CoinPay instead', 429);
  const id = await tx((c) => createAccount(c, { name: str(name, 60) || 'Writer', ip }));
  const key = await mintKey(id, 'first key');
  return { account: await getAccount(id), key };
}

/** Find or create the account for a CoinPay subject; link an existing trial account when asked. */
export async function accountForSub(sub, name, linkAccountId, ip = '') {
  let a = await one('SELECT id FROM accounts WHERE coinpay_sub=$1', [sub]);
  if (!a && linkAccountId) a = await one('UPDATE accounts SET coinpay_sub=$2, name=$3 WHERE id=$1 AND coinpay_sub IS NULL RETURNING id', [linkAccountId, sub, name]);
  if (!a) a = { id: await tx((c) => createAccount(c, { name, sub, ip })) };
  return a;
}

/** Apply a ledger change once. Returns false when (reason, ref) was already applied. */
export async function applyLedger(accountId, delta, reason, ref, note = '') {
  return tx(async (c) => {
    const r = await c.query('INSERT INTO ledger (account_id, delta, reason, ref, note) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (reason, ref) DO NOTHING RETURNING id',
      [accountId, delta, reason, ref, str(note, 200)]);
    if (!r.rowCount) return false;
    await c.query('UPDATE accounts SET words = words + $2 WHERE id=$1', [accountId, delta]);
    return true;
  });
}

/** Take `words` from the balance for job `ref`, or refuse with a clear message. */
export async function reserve(accountId, words, ref, note) {
  return tx(async (c) => {
    const a = (await c.query('SELECT words FROM accounts WHERE id=$1 FOR UPDATE', [accountId])).rows[0];
    if (!a) throw new GwError('account not found', 404);
    if (Number(a.words) < words) {
      throw new GwError(`this needs about ${words.toLocaleString('en-US')} words and your balance is ${Number(a.words).toLocaleString('en-US')}. Add words at ${SITE}app#account`, 402);
    }
    await c.query('INSERT INTO ledger (account_id, delta, reason, ref, note) VALUES ($1,$2,$3,$4,$5)', [accountId, -words, 'reserve', ref, str(note, 200)]);
    await c.query('UPDATE accounts SET words = words - $2 WHERE id=$1', [accountId, words]);
    return words;
  });
}

/** Settle a reservation: keep what was used, refund the rest (all of it when used = 0). */
export async function settle(accountId, ref, reserved, used) {
  const back = Math.max(0, reserved - Math.max(0, used));
  if (back > 0) await applyLedger(accountId, back, 'refund', ref, used ? `unused part of ${reserved}` : 'nothing was written');
  return reserved - back;
}

export const ledger = (accountId, limit = 50) => all('SELECT delta, reason, ref, note, at FROM ledger WHERE account_id=$1 ORDER BY at DESC, id DESC LIMIT $2', [accountId, limit]);
export const listKeys = (accountId) => all('SELECT left(key_hash, 10) AS id, label, created_at, last_used FROM account_keys WHERE account_id=$1 ORDER BY created_at DESC', [accountId]);
export async function revokeKey(accountId, id) {
  const r = await q('DELETE FROM account_keys WHERE account_id=$1 AND left(key_hash, 10)=$2', [accountId, str(id, 20)]);
  if (!r.rowCount) throw new GwError('no such key', 404);
  return { revoked: id };
}

/* ------------------------------------------------------------ CoinPay -- */

export const coinpayReady = () => !!(process.env.COINPAY_API_KEY && process.env.COINPAY_WEBHOOK_SECRET);
let cpStub = null;
export const setCoinPay = (x) => { cpStub = x; };
const coinpay = () => cpStub || new CoinPay({
  token: process.env.COINPAY_API_KEY,
  base: (process.env.COINPAY_API_URL || 'https://coinpayportal.com').replace(/\/api\/?$/, '').replace(/\/$/, ''),
});
const sessionPaid = (s) => !!s && (!!s.paidAt || /^(paid|complete|completed|succeeded|confirmed)$/i.test(String(s.status || '')));

export async function startTopup(accountId, packId) {
  if (!coinpayReady()) throw new GwError('buying words is not switched on yet', 503);
  const pack = PACKS.find((p) => p.id === packId);
  if (!pack) throw new GwError(`pick a pack: ${PACKS.map((p) => p.id).join(', ')}`);
  const session = await coinpay().createCheckoutSession({
    amount: pack.cents / 100,
    description: `ghost.writer: ${pack.words.toLocaleString('en-US')} words (${pack.label})`,
    customerEmail: `account-${accountId.slice(0, 8)}@users.ghost.writer.pit.world`,
    accountId,
    property: new URL(SITE).host,
    metadata: { account_id: accountId, kind: 'words', pack: pack.id, words: pack.words },
    successUrl: `${SITE}topup/return?session={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${SITE}app#account`,
  });
  await q('INSERT INTO topups (session_id, account_id, pack, cents, words) VALUES ($1,$2,$3,$4,$5)', [session.id, accountId, pack.id, pack.cents, pack.words]);
  return { url: session.url, checkout_session_id: session.id, pack };
}

/** Credit a paid top-up once (webhook, return page and manual checks all land here). */
export async function creditTopup(sessionId) {
  const t = await one('SELECT * FROM topups WHERE session_id=$1', [sessionId]);
  if (!t) return false;
  const credited = await applyLedger(t.account_id, Number(t.words), 'topup', sessionId, `${t.pack} pack, $${(t.cents / 100).toFixed(2)}`);
  await q(`UPDATE topups SET status='paid', paid_at=coalesce(paid_at, now()) WHERE session_id=$1`, [sessionId]);
  return credited;
}

export async function settleIfPaid(sessionId) {
  try {
    const s = await coinpay().checkoutSession(sessionId);
    if (sessionPaid(s)) return creditTopup(sessionId);
  } catch (e) {
    console.error('checkout session check failed', sessionId, String(e?.message || e).slice(0, 200));
  }
  return false;
}

export const topupBySession = (id) => one('SELECT * FROM topups WHERE session_id=$1', [id]);

export async function handleWebhook(raw, signature) {
  const secret = process.env.COINPAY_WEBHOOK_SECRET;
  if (!secret || !verifyWebhook(raw, signature, secret)) throw new GwError('bad signature', 401);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new GwError('bad json');
  }
  const ev = readWebhook(payload);
  if (ev.paid && ev.checkoutSessionId && (await topupBySession(ev.checkoutSessionId))) {
    const credited = await creditTopup(ev.checkoutSessionId);
    console.log('coinpay webhook', ev.type, ev.checkoutSessionId, credited ? 'credited' : 'already credited');
  }
  return { ok: true };
}
