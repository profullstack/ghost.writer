/**
 * Short AI jobs (brand import, rewrite, chat reply): reserve words, run in the
 * background, settle what was used, poll by id. The c0mpute gateway closes a
 * request held ~15 s, so nothing that waits on a model answers inline.
 */
import { one, q } from './db.js';
import { reserve, settle } from './accounts.js';
import { GwError, newId } from './util.js';

export async function startJob(account, kind, input, reserveWords, fn) {
  const id = newId(14);
  const ref = `job:${id}`;
  if (reserveWords > 0) await reserve(account.id, reserveWords, ref, kind);
  await q('INSERT INTO jobs (id, account_id, kind, input, charged) VALUES ($1,$2,$3,$4,$5)', [id, account.id, kind, JSON.stringify(input || {}), reserveWords]);
  (async () => {
    try {
      const { result, words = 0 } = await fn();
      const charged = reserveWords > 0 ? await settle(account.id, ref, reserveWords, words) : 0;
      await q(`UPDATE jobs SET state='done', result=$2, charged=$3, finished_at=now() WHERE id=$1`, [id, JSON.stringify(result ?? null), charged]);
    } catch (e) {
      console.error(`job ${kind} failed:`, String(e?.message || e).slice(0, 300));
      if (reserveWords > 0) await settle(account.id, ref, reserveWords, 0).catch(() => {});
      const msg = e instanceof GwError ? e.message : `the AI could not finish this (${String(e?.message || e).slice(0, 160)}); nothing was charged, try again`;
      await q(`UPDATE jobs SET state='failed', error=$2, charged=0, finished_at=now() WHERE id=$1`, [id, msg]);
    }
  })();
  return { job: id, state: 'working', poll: `/api/v1/jobs/${id}` };
}

export async function getJob(account, id) {
  const j = await one('SELECT id, kind, state, result, error, charged, created_at, finished_at FROM jobs WHERE id=$1 AND account_id=$2', [String(id || '').slice(0, 40), account.id]);
  if (!j) throw new GwError('job not found', 404);
  return j;
}

export async function recoverJobs() {
  const stuck = await q(`SELECT id, account_id, charged FROM jobs WHERE state='working'`);
  for (const j of stuck.rows) {
    if (Number(j.charged) > 0) await settle(j.account_id, `job:${j.id}`, Number(j.charged), 0).catch(() => {});
    await q(`UPDATE jobs SET state='failed', charged=0, error='the server restarted while this ran; nothing was charged, try again', finished_at=now() WHERE id=$1`, [j.id]);
  }
}
