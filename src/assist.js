/**
 * Smaller writing tools, all as polled jobs charged in words written:
 *   rewrite  rewrite a passage with an instruction (shorter, friendlier, add an example...)
 *   ideas    article ideas (keyword, type, angle) for a topic or a website
 *   chat     a writing assistant chat, optionally with live search results
 */
import { all, one, q } from './db.js';
import { generate, generateJson } from './ai.js';
import { search } from './research.js';
import { normalizeUrl, readHtml, safeFetch } from './net.js';
import { startJob } from './jobs.js';
import { TYPES } from './writer.js';
import { GwError, countWords, newId, str } from './util.js';

const SYS = 'You are a sharp, honest writing assistant for content marketers and SEO writers. No filler, no clichés, no invented facts.';

export function rewrite(account, { text, instruction, keyword }) {
  const t = String(text || '').slice(0, 12_000).trim();
  if (countWords(t) < 3) throw new GwError('select some text to rewrite');
  const ins = str(instruction, 400) || 'Make it clearer, tighter and more engaging. Keep the meaning and the Markdown formatting.';
  const est = Math.round(countWords(t) * 1.6 + 80);
  return startJob(account, 'rewrite', { instruction: ins, words: countWords(t) }, est, async () => {
    const r = await generate({
      system: SYS,
      user: `Rewrite the passage below. Instruction: ${ins}${keyword ? `\nKeep the keyword "${str(keyword, 120)}" where it already appears.` : ''}\nReply with the rewritten passage only, in Markdown, no preamble.\n\n---\n${t}\n---\n/no_think`,
      maxTokens: Math.min(4000, Math.round(countWords(t) * 2.5) + 200),
      temperature: 0.6,
    });
    const out = r.text.replace(/^```\w*\s*|```\s*$/g, '').replace(/^-{3,}\s*|\s*-{3,}$/g, '').trim();
    return { result: { text: out, model: r.model }, words: countWords(out) };
  });
}

export function ideas(account, { topic, url, count }) {
  const n = Math.min(20, Math.max(3, Number(count) || 10));
  if (!topic && !url) throw new GwError('give a topic or a website');
  return startJob(account, 'ideas', { topic, url, n }, n * 40 + 100, async () => {
    let context = '';
    if (url) {
      const u = normalizeUrl(url);
      const r = await safeFetch(u, { timeoutMs: 12_000 });
      if (!r.ok) throw new GwError(`could not read ${u.origin} (HTTP ${r.status})`);
      const p = readHtml(r.text, r.url);
      context = `Website ${u.origin}: ${p.title}. ${p.description}\nHeadings: ${p.headings.map((h) => h.text).slice(0, 20).join(' | ')}\n${p.text.slice(0, 2000)}`;
    }
    const results = topic ? await search(String(topic)) : [];
    const r = await generateJson({
      system: SYS,
      user: [
        topic ? `Topic: ${str(topic, 200)}` : '',
        context,
        results.length ? `What ranks for it now:\n${results.slice(0, 8).map((x) => `- ${x.title}`).join('\n')}` : '',
        `Suggest ${n} article ideas a site like this could rank for: specific long-tail keywords with clear search intent, a mix of types (${TYPES.map((t) => t.id).join(', ')}).`,
        'Reply with JSON only: {"ideas":[{"keyword":"...","title":"...","type":"blog|listicle|howto|comparison|review|roundup|explainer|local","intent":"informational|commercial|transactional|local","why":"one sentence"}]}',
        '/no_think',
      ].filter(Boolean).join('\n\n'),
      maxTokens: 1600,
      temperature: 0.7,
    });
    const list = (Array.isArray(r.json?.ideas) ? r.json.ideas : Array.isArray(r.json) ? r.json : []).map((x) => ({
      keyword: str(x.keyword, 160), title: str(x.title, 200), type: TYPES.some((t) => t.id === x.type) ? x.type : 'blog', intent: str(x.intent, 30), why: str(x.why, 300),
    })).filter((x) => x.keyword).slice(0, n);
    if (!list.length) throw new Error('no ideas came back');
    return { result: { ideas: list }, words: countWords(JSON.stringify(list)) };
  });
}

/* ---------------------------------------------------------------- chat -- */

export const listChats = (account) => all('SELECT id, title, jsonb_array_length(messages) AS messages, updated_at FROM chats WHERE account_id=$1 ORDER BY updated_at DESC LIMIT 100', [account.id]);
export async function getChat(account, id) {
  const c = await one('SELECT * FROM chats WHERE id=$1 AND account_id=$2', [str(id, 40), account.id]);
  if (!c) throw new GwError('chat not found', 404);
  return c;
}
export async function createChat(account, { title } = {}) {
  const id = newId(10);
  await q('INSERT INTO chats (id, account_id, title) VALUES ($1,$2,$3)', [id, account.id, str(title, 100) || 'New chat']);
  return getChat(account, id);
}
export async function deleteChat(account, id) {
  const c = await getChat(account, id);
  await q('DELETE FROM chats WHERE id=$1', [c.id]);
  return { deleted: c.id };
}

export async function sendChat(account, id, { content, research }) {
  const chat = await getChat(account, id);
  const text = String(content || '').slice(0, 8000).trim();
  if (!text) throw new GwError('say something');
  const history = [...chat.messages, { role: 'user', content: text, at: new Date().toISOString() }];
  await q(`UPDATE chats SET messages=$2, title=CASE WHEN title='New chat' THEN $3 ELSE title END, updated_at=now() WHERE id=$1`,
    [chat.id, JSON.stringify(history), text.slice(0, 60)]);
  return startJob(account, 'chat', { chat: chat.id }, 1500, async () => {
    let sys = `${SYS} Answer in Markdown. Be concise unless asked for long-form.`;
    let sources = [];
    if (research) {
      sources = (await search(text.slice(0, 200))).slice(0, 8);
      if (sources.length) sys += `\n\nLive search results for the latest question (cite them as Markdown links when you use them):\n${sources.map((s, i) => `${i + 1}. ${s.title} - ${s.url}\n   ${s.description}`).join('\n')}`;
    }
    const messages = history.slice(-16).map((m) => ({ role: m.role, content: m.content }));
    messages[messages.length - 1] = { role: 'user', content: `${messages[messages.length - 1].content}\n/no_think` };
    const r = await generate({ system: sys, messages, maxTokens: 1500, temperature: 0.7 });
    const reply = { role: 'assistant', content: r.text, at: new Date().toISOString(), model: r.model, sources: sources.map((s) => ({ url: s.url, title: s.title })) };
    await q('UPDATE chats SET messages = messages || $2::jsonb, updated_at=now() WHERE id=$1', [chat.id, JSON.stringify([reply])]);
    return { result: reply, words: countWords(r.text) };
  });
}
