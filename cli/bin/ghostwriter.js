#!/usr/bin/env node
// ghostwriter: the ghost.writer CLI and terminal UI. Zero dependencies.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, argv, env, exit } from 'node:process';

const CONF_DIR = join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'ghostwriter');
const CONF = join(CONF_DIR, 'config.json');
const conf = existsSync(CONF) ? JSON.parse(readFileSync(CONF, 'utf8')) : {};
const BASE = (env.GHOSTWRITER_URL || conf.url || 'https://ghost.writer.pit.world').replace(/\/$/, '');
const KEY = env.GHOSTWRITER_KEY || env.GW_KEY || conf.key || '';
const save = (c) => { mkdirSync(CONF_DIR, { recursive: true }); writeFileSync(CONF, JSON.stringify({ ...conf, ...c }, null, 2), { mode: 0o600 }); };
const tty = stdout.isTTY;
const c = (n, s) => (tty ? `\x1b[${n}m${s}\x1b[0m` : s);
const dim = (s) => c(2, s), bold = (s) => c(1, s), green = (s) => c(32, s), red = (s) => c(31, s), cyan = (s) => c(36, s);
const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, { method = 'GET', body, key = KEY, raw = false } = {}) {
  const r = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.text();
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401) throw new Error(`${j.error || 'not signed in'}\nRun: ghostwriter login`);
    throw new Error(j.error || `HTTP ${r.status}`);
  }
  return j;
}

function flags(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v != null) out[k] = v;
      else if (args[i + 1] && !args[i + 1].startsWith('--')) out[k] = args[++i];
      else out[k] = true;
    } else out._.push(a);
  }
  return out;
}

const HELP = `${bold('ghostwriter')} ${dim('· ghost.writer from the terminal')}

  ghostwriter                       terminal UI
  ghostwriter login                 sign in (opens a link; or --trial for a free trial key)
  ghostwriter write "<keyword>"     write an article and follow its progress
      --type blog|listicle|howto|comparison|review|roundup|explainer|local
      --length short|medium|long|epic   --words N   --tone friendly   --pov second
      --language English  --brand <id>  --title "..."  --instructions "..."  --no-wait
  ghostwriter ls [query]            your articles
  ghostwriter status <id>           progress of one article
  ghostwriter get <id> [--html]     print the article (Markdown with front matter)
  ghostwriter seo <id>              SEO checks
  ghostwriter publish <id> --to <integration-id> [--status draft|publish]
  ghostwriter integrations          publishing targets
  ghostwriter brands                your brands
  ghostwriter ideas "<topic>"       article ideas
  ghostwriter research "<keyword>"  what ranks now (free)
  ghostwriter balance               words left and recent charges
  ghostwriter key                   print the saved key (for the API / MCP)

  ${dim(`Server ${BASE} · config ${CONF}`)}`;

async function login(f) {
  if (f.trial) {
    const r = await api('/signup', { method: 'POST', body: { cookie: false, name: f.name || 'CLI' }, key: '' });
    save({ key: r.key, url: BASE });
    console.log(green(`Signed in with a free trial: ${fmt(r.account.words)} words.`), dim(`Key saved to ${CONF}`));
    return;
  }
  const d = await api('/auth/device', { method: 'POST', body: { label: `cli ${homedir().split('/').pop()}` }, key: '' });
  console.log(`Open ${cyan(d.verification_uri_complete)}\nand confirm the code ${bold(d.user_code)}.`);
  const end = Date.now() + d.expires_in * 1000;
  while (Date.now() < end) {
    await sleep((d.interval || 3) * 1000);
    const r = await fetch(`${BASE}/api/v1/auth/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code: d.device_code }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.key) {
      save({ key: j.key, url: BASE });
      console.log(green('Signed in.'), dim(`Key saved to ${CONF}`));
      return;
    }
    if (j.error && !['authorization_pending', 'slow_down'].includes(j.error)) throw new Error(`sign-in failed: ${j.error}`);
  }
  throw new Error('the code expired; run ghostwriter login again');
}

async function follow(id) {
  let last = '';
  for (;;) {
    const a = await api(`/articles/${id}`);
    const line = `${a.progress}% ${a.step || a.state}${a.queue_position ? ` (queue ${a.queue_position})` : ''}`;
    if (line !== last) {
      if (tty) stdout.write(`\r\x1b[K${cyan('◌')} ${line}`);
      else console.log(line);
      last = line;
    }
    if (a.state === 'done') {
      if (tty) stdout.write('\n');
      console.log(green(`✓ ${a.title}`), dim(`${fmt(a.words)} words · SEO ${a.seo?.score ?? '?'}/100 · id ${a.id}`));
      console.log(dim(`  ghostwriter get ${a.id} > ${a.slug}.md`));
      return a;
    }
    if (a.state === 'failed') {
      if (tty) stdout.write('\n');
      throw new Error(a.error);
    }
    await sleep(4000);
  }
}

async function write(f) {
  const keyword = f._.join(' ');
  if (!keyword) throw new Error('usage: ghostwriter write "<keyword>"');
  const body = { keyword };
  for (const k of ['type', 'length', 'tone', 'pov', 'language', 'title', 'instructions', 'audience']) if (f[k]) body[k] = f[k];
  if (f.words) body.words = Number(f.words);
  if (f.brand) body.brand_id = f.brand;
  for (const k of ['faq', 'takeaways', 'sources', 'research']) if (f[`no-${k}`]) body[k] = false;
  const a = await api('/articles', { method: 'POST', body });
  console.log(dim(`Started ${a.id}, reserved ${fmt(a.charged)} words (you pay only what is written).`));
  if (f['no-wait']) return console.log(a.id);
  return follow(a.id);
}

async function ls(f) {
  const { articles } = await api(`/articles?limit=50${f._[0] ? `&q=${encodeURIComponent(f._.join(' '))}` : ''}`);
  if (!articles.length) return console.log(dim('No articles yet. ghostwriter write "<keyword>"'));
  for (const a of articles) {
    const st = a.state === 'done' ? green('done') : a.state === 'failed' ? red('failed') : cyan(`${a.progress}%`);
    console.log(`${dim(a.id)}  ${st.padEnd(tty ? 15 : 6)} ${String(a.seo_score ?? '').padStart(3)}  ${a.title || a.keyword}`);
  }
}

async function balance() {
  const m = await api('/me');
  console.log(`${bold(fmt(m.account.words))} words  ${dim(m.account.name)}`);
  for (const l of m.ledger.slice(0, 10)) console.log(dim(`  ${(l.delta > 0 ? '+' : '') + fmt(l.delta)}`.padEnd(14)), l.note || l.reason);
  console.log(dim(`Buy words: ${BASE}/app#account`));
}

async function pollJob(job) {
  for (let i = 0; i < 150; i++) {
    await sleep(3000);
    const j = await api(`/jobs/${job}`);
    if (j.state === 'done') return j.result;
    if (j.state === 'failed') throw new Error(j.error);
  }
  throw new Error('timed out');
}

async function tui() {
  const rl = createInterface({ input: stdin, output: stdout });
  const ask = async (q, d = '') => ((await rl.question(`${q}${d ? dim(` [${d}]`) : ''}: `)).trim() || d);
  console.log(`\n${bold('👻 ghost.writer')} ${dim(BASE)}`);
  if (!KEY) {
    console.log(dim('Not signed in.'));
    const t = await ask('Sign in with the browser (b) or start a free trial (t)?', 'b');
    rl.close();
    return login({ trial: t.startsWith('t') });
  }
  for (;;) {
    let m;
    try { m = await api('/me'); } catch (e) { console.log(red(e.message)); break; }
    console.log(`\n${bold(fmt(m.account.words))} words · ${dim(m.account.name)}`);
    console.log('  1 write an article   2 my articles   3 ideas   4 research a keyword   5 balance   q quit');
    const ch = await ask('›');
    try {
      if (ch === '1') {
        const keyword = await ask('Keyword');
        if (!keyword) continue;
        const type = await ask('Type (blog listicle howto comparison review roundup explainer local)', 'blog');
        const length = await ask('Length (short medium long epic)', 'medium');
        const tone = await ask('Tone', 'friendly');
        const language = await ask('Language', 'English');
        const a = await api('/articles', { method: 'POST', body: { keyword, type, length, tone, language } });
        await follow(a.id);
      } else if (ch === '2') {
        await ls({ _: [] });
        const id = await ask('Article id to print (enter to skip)');
        if (id) console.log(await api(`/articles/${id}/export?format=md`, { raw: true }));
      } else if (ch === '3') {
        const topic = await ask('Topic');
        const j = await api('/ideas', { method: 'POST', body: { topic } });
        console.log(dim('thinking…'));
        const r = await pollJob(j.job);
        r.ideas.forEach((x, i) => console.log(`${String(i + 1).padStart(2)}. ${bold(x.keyword)} ${dim(`${x.type} · ${x.intent}`)}`));
      } else if (ch === '4') {
        const keyword = await ask('Keyword');
        console.log(dim('reading what ranks…'));
        const r = await api('/research', { method: 'POST', body: { keyword } });
        r.results.slice(0, 8).forEach((x, i) => console.log(`${String(i + 1).padStart(2)}. ${x.title} ${dim(x.host)}`));
        console.log(`${bold('Terms:')} ${r.terms.map((t) => t.term).join(', ')}`);
        if (r.median_words) console.log(dim(`Median length: ${fmt(r.median_words)} words`));
      } else if (ch === '5') await balance();
      else if (ch === 'q' || ch === 'quit') break;
    } catch (e) {
      console.log(red(e.message));
    }
  }
  rl.close();
}

async function main() {
  const [cmd, ...rest] = argv.slice(2);
  const f = flags(rest);
  switch (cmd) {
    case undefined: return tui();
    case 'help': case '-h': case '--help': return console.log(HELP);
    case '--version': case '-v': return console.log('0.1.0');
    case 'login': return login(f);
    case 'logout': save({ key: '' }); return console.log('Signed out.');
    case 'key': return console.log(KEY || '(none: ghostwriter login)');
    case 'write': return write(f);
    case 'ls': case 'list': return ls(f);
    case 'status': return follow(f._[0]);
    case 'get': return stdout.write(await api(`/articles/${f._[0]}/export?format=${f.html ? 'html' : 'md'}`, { raw: true }));
    case 'seo': {
      const a = await api(`/articles/${f._[0]}`);
      console.log(`${bold(`${a.seo.score}/100`)} grade ${a.seo.grade}`);
      for (const ch of a.seo.checks) console.log(`${ch.ok ? green('✓') : red('✗')} ${ch.label} ${dim(ch.detail || '')}`);
      return;
    }
    case 'publish': {
      const r = await api(`/articles/${f._[0]}/publish`, { method: 'POST', body: { integration_id: f.to, status: f.status || 'draft' } });
      return console.log(green(`Sent to ${r.integration}`), r.remote_url || '');
    }
    case 'integrations': for (const i of (await api('/integrations')).integrations) console.log(`${dim(i.id)}  ${i.kind.padEnd(9)} ${i.name}`); return;
    case 'brands': for (const b of (await api('/brands')).brands) console.log(`${dim(b.id)}  ${b.name} ${dim(b.url)}`); return;
    case 'balance': return balance();
    case 'ideas': {
      const j = await api('/ideas', { method: 'POST', body: { topic: f._.join(' ') } });
      const r = await pollJob(j.job);
      return r.ideas.forEach((x) => console.log(`${bold(x.keyword)} ${dim(`${x.type} · ${x.intent} · ${x.why}`)}`));
    }
    case 'research': {
      const r = await api('/research', { method: 'POST', body: { keyword: f._.join(' ') } });
      return console.log(JSON.stringify(r, null, 2));
    }
    default: console.log(HELP); exit(1);
  }
}

main().catch((e) => {
  console.error(red(e.message));
  exit(1);
});
