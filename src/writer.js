/**
 * The article pipeline.
 *
 *   research  live results for the keyword (pit.world search) + what the top pages cover
 *   outline   title, meta description, sections with talking points, FAQ questions
 *   write     intro, every section (3 at a time), key takeaways, FAQ answers
 *   finish    sources, internal links, SEO score, settle the word charge
 *
 * Small c0mpute models write one section at a time much better than a whole
 * article at once, and a section that fails is retried on its own.
 * The account is charged the words actually written; a reservation is taken at
 * the start and the rest refunded at the end (all of it when the job fails).
 */
import { all, one, q } from './db.js';
import { generate, generateJson, pool } from './ai.js';
import { researchKeyword } from './research.js';
import { scoreArticle } from './seo.js';
import { pickLinks } from './brands.js';
import { reserve, settle } from './accounts.js';
import { imagesFor, queueImages, readImageSettings } from './images.js';
import { GwError, clamp, countWords, newId, slugify, str } from './util.js';

export const TYPES = [
  { id: 'blog', label: 'Blog post', hint: 'An in-depth blog post that fully answers the search intent.' },
  { id: 'listicle', label: 'Listicle', hint: 'A numbered list article: each section is one list item, with a number and a name in its heading.' },
  { id: 'howto', label: 'How-to guide', hint: 'A step-by-step guide: prerequisites, then numbered steps as sections, then troubleshooting.' },
  { id: 'comparison', label: 'Comparison (X vs Y)', hint: 'A fair comparison: overview of each option, a side-by-side table, differences by criterion, who should pick which.' },
  { id: 'review', label: 'Product review', hint: 'An honest review: what it is, who it is for, hands-on style evaluation by criterion, pros and cons, verdict. Do not claim to have personally tested anything.' },
  { id: 'roundup', label: 'Best-of roundup', hint: 'A "best X" roundup: how we chose, then one section per pick with who it suits, standout features, drawbacks, then a buying guide.' },
  { id: 'explainer', label: 'Explainer', hint: 'Explain a topic clearly to a newcomer: definition, why it matters, how it works, examples, common misconceptions.' },
  { id: 'local', label: 'Local guide', hint: 'A guide for a place or local service: what to know, options, costs, how to choose, local tips.' },
];
export const LENGTHS = [
  { id: 'short', label: 'Short', words: 800 },
  { id: 'medium', label: 'Medium', words: 1500 },
  { id: 'long', label: 'Long', words: 2500 },
  { id: 'epic', label: 'Epic', words: 4000 },
];
export const TONES = ['friendly', 'professional', 'conversational', 'authoritative', 'witty', 'persuasive', 'academic', 'casual'];
export const POVS = [
  { id: 'second', label: 'Second person (you)' },
  { id: 'first-plural', label: 'First person plural (we)' },
  { id: 'first', label: 'First person (I)' },
  { id: 'third', label: 'Third person' },
];

const MAX_RUNNING = () => Number(process.env.MAX_RUNNING_ARTICLES || 4);
const PER_ACCOUNT = () => Number(process.env.MAX_RUNNING_PER_ACCOUNT || 2);
const SECTION_CONCURRENCY = () => Number(process.env.SECTION_CONCURRENCY || 3);

/** Settings with defaults, validated. */
export function readSettings(input = {}) {
  const keyword = str(input.keyword, 160);
  if (keyword.length < 2) throw new GwError('a keyword or topic is needed');
  const type = TYPES.find((t) => t.id === input.type)?.id || 'blog';
  const len = LENGTHS.find((l) => l.id === input.length);
  const words = clamp(Number(input.words) || len?.words || 1500, 300, 6000);
  const pov = POVS.find((p) => p.id === input.pov)?.id || 'second';
  return {
    keyword,
    type,
    words,
    tone: str(input.tone, 40) || 'friendly',
    pov,
    language: str(input.language, 40) || 'English',
    audience: str(input.audience, 200),
    instructions: str(input.instructions, 1500),
    title: str(input.title, 160),
    secondary: (Array.isArray(input.secondary) ? input.secondary : String(input.secondary || '').split(',')).map((s) => str(s, 80)).filter(Boolean).slice(0, 8),
    takeaways: input.takeaways !== false,
    faq: input.faq !== false,
    sources: input.sources !== false,
    research: input.research !== false,
    internal_links: input.internal_links !== false,
    brand_id: input.brand_id ? str(input.brand_id, 40) : null,
    ...readImageSettings(input),
  };
}

/** Words to reserve: the target plus room for takeaways, FAQ and the meta. */
export const estimate = (s) => Math.round(s.words * 1.25 + 150);

const running = new Map(); // article id -> account id
const waiting = [];
const articleAccounts = new Map(); // article id -> account id, while queued or running

export async function createArticle(account, input) {
  const s = readSettings(input);
  let brand = null;
  if (s.brand_id) {
    brand = await one('SELECT * FROM brands WHERE id=$1 AND account_id=$2', [s.brand_id, account.id]);
    if (!brand) throw new GwError('brand not found', 404);
  }
  const id = newId(12);
  const reserved = await reserve(account.id, estimate(s), `article:${id}`, `article: ${s.keyword}`);
  await q(`INSERT INTO articles (id, account_id, brand_id, keyword, settings, state, step, charged) VALUES ($1,$2,$3,$4,$5,'queued','waiting for a writer',$6)`,
    [id, account.id, brand?.id || null, s.keyword, s, reserved]);
  articleAccounts.set(id, account.id);
  waiting.push(id);
  pump();
  return getArticle(account, id);
}

function pump() {
  for (let i = 0; i < waiting.length && running.size < MAX_RUNNING(); i++) {
    const id = waiting[i];
    // Per-account fairness: one account cannot hold every writer.
    const acct = articleAccounts.get(id) || '';
    if (acct && [...running.values()].filter((a) => a === acct).length >= PER_ACCOUNT()) continue;
    waiting.splice(i, 1);
    i--;
    running.set(id, acct);
    runArticle(id).finally(() => {
      running.delete(id);
      articleAccounts.delete(id);
      pump();
    });
  }
}

async function step(id, stepText, progress, extra = {}) {
  const sets = ['step=$2', 'progress=$3', 'updated_at=now()'];
  const vals = [id, stepText, progress];
  for (const [k, v] of Object.entries(extra)) {
    vals.push(v && typeof v === 'object' ? JSON.stringify(v) : v);
    sets.push(`${k}=$${vals.length}`);
  }
  await q(`UPDATE articles SET ${sets.join(', ')} WHERE id=$1`, vals);
}

function voice(s, brand) {
  const pov = { second: 'Address the reader as "you".', 'first-plural': 'Write as "we" (the publisher).', first: 'Write in the first person ("I").', third: 'Write in the third person; do not address the reader directly.' }[s.pov];
  return [
    `Write in ${s.language}. Tone: ${s.tone}. ${pov}`,
    s.audience ? `Audience: ${s.audience}.` : '',
    brand ? `You write for ${brand.name}${brand.url ? ` (${brand.url})` : ''}. ${brand.about ? `About them: ${brand.about}` : ''}` : '',
    brand?.voice ? `Brand voice: ${brand.voice}` : '',
    brand?.audience && !s.audience ? `Their audience: ${brand.audience}.` : '',
    brand && brand.mention !== 'none' && brand.offers ? `What they offer: ${brand.offers}. ${brand.mention === 'heavy' ? 'Recommend them where it genuinely fits, a few times.' : 'Mention them at most once or twice, only where it genuinely helps the reader.'}` : '',
    brand?.mention === 'none' ? 'Do not mention the brand.' : '',
    s.instructions ? `Extra instructions from the editor: ${s.instructions}` : '',
  ].filter(Boolean).join('\n');
}

const SYSTEM = [
  'You are a senior content writer and SEO editor. You write accurate, specific, genuinely useful articles that answer the search intent better than the pages that rank today.',
  'Rules: no filler, no clichés ("in today\'s fast-paced world", "delve", "game-changer", "unlock", "elevate", "navigate the landscape"), no hype, no fake personal anecdotes, no invented statistics, prices, dates or quotes.',
  'Prefer concrete examples, numbers you were given, short paragraphs (2-4 sentences), bullet or numbered lists where they help, and a table when comparing.',
  'Output clean Markdown only. Never wrap the answer in code fences. Never add a top-level # heading.',
].join(' ');

function researchBrief(r, max = 3500) {
  if (!r) return '';
  const parts = [];
  if (r.results?.length) parts.push(`Pages ranking now:\n${r.results.slice(0, 8).map((x, i) => `${i + 1}. ${x.title} (${x.host}): ${x.description}`).join('\n')}`);
  if (r.pages?.length) parts.push(`Subheadings the top pages use:\n${[...new Set(r.pages.flatMap((p) => p.headings))].slice(0, 30).map((h) => `- ${h}`).join('\n')}`);
  if (r.terms?.length) parts.push(`Terms the competition shares (cover the relevant ones naturally): ${r.terms.map((t) => t.term).join(', ')}`);
  if (r.questions?.length) parts.push(`Questions people ask:\n${r.questions.map((x) => `- ${x}`).join('\n')}`);
  return parts.join('\n\n').slice(0, max);
}

function excerptsFor(r, heading, max = 1800) {
  if (!r?.excerpts?.length) return '';
  const words = String(heading).toLowerCase().split(/\W+/).filter((w) => w.length > 3);
  const scored = r.excerpts.map((e) => {
    const paras = e.text.split(/(?<=[.!?])\s+/);
    const hits = paras.filter((p) => words.some((w) => p.toLowerCase().includes(w))).slice(0, 6).join(' ');
    return { url: e.url, text: hits || paras.slice(0, 3).join(' ') };
  });
  return scored.map((e) => `From ${e.url}:\n${e.text.slice(0, 600)}`).join('\n\n').slice(0, max);
}

function sectionCount(s) {
  return clamp(Math.round(s.words / 320), 3, 14);
}

export function outlinePrompt(s, research, brand) {
  const n = sectionCount(s);
  const type = TYPES.find((t) => t.id === s.type);
  return [
    `Plan an article for the search keyword: "${s.keyword}".`,
    s.secondary.length ? `Secondary keywords to work in: ${s.secondary.join(', ')}.` : '',
    `Article type: ${type.label}. ${type.hint}`,
    `Target length: about ${s.words} words, so ${n} sections (the last one wraps up: a verdict, next steps or bottom line, not a generic "Conclusion").`,
    s.title ? `Use this title: ${s.title}` : 'Write a click-worthy, honest title (30-65 characters) that contains the keyword.',
    brand ? `Publisher: ${brand.name}.` : '',
    researchBrief(research),
    s.faq ? 'Also list 4-6 FAQ questions real searchers ask that the sections do not already answer.' : '',
    'Reply with JSON only, exactly this shape:',
    '{"title":"...","meta_description":"110-160 characters, contains the keyword, makes people click","sections":[{"heading":"...","points":["what this section must cover","..."]}],"faq":["question?"]}',
    '/no_think',
  ].filter(Boolean).join('\n\n');
}

export function normalizeOutline(o, s) {
  const sections = (Array.isArray(o?.sections) ? o.sections : [])
    .map((x) => (typeof x === 'string' ? { heading: x, points: [] } : x))
    .map((x) => ({ heading: str(x.heading || x.title || x.h2, 140).replace(/^#+\s*/, ''), points: (Array.isArray(x.points) ? x.points : Array.isArray(x.bullets) ? x.bullets : []).map((p) => str(p, 240)).filter(Boolean).slice(0, 6) }))
    .filter((x) => x.heading)
    .slice(0, 16);
  if (sections.length < 2) throw new Error('the outline had too few sections');
  let title = str(o.title, 160) || s.title || s.keyword;
  title = title.replace(/^#+\s*/, '').replace(/^"|"$/g, '');
  let meta = str(o.meta_description || o.description, 300);
  if (meta.length > 165) meta = `${meta.slice(0, 160).replace(/\s+\S*$/, '')}…`;
  const faq = (Array.isArray(o.faq) ? o.faq : []).map((x) => str(typeof x === 'string' ? x : x.question || x.q, 200)).filter(Boolean).slice(0, 6);
  return { title, meta_description: meta, sections, faq };
}

const normText = (x) => ` ${String(x || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()} `;
export const hasPhrase = (text, phrase) => normText(text).includes(normText(phrase));

/** Keyword-first title from the model's subtitle, when the model will not spell the keyword. */
export function keywordTitle(keyword, modelTitle) {
  const k = keyword.charAt(0).toUpperCase() + keyword.slice(1);
  const tail = String(modelTitle || '').split(/[:|–—-]\s+/).slice(1).join(' ').trim();
  const t = tail && `${k}: ${tail}`.length <= 70 ? `${k}: ${tail}` : k;
  return t.slice(0, 160);
}

/** Clean a model's section: drop fences, a repeated heading, and any # H1. */
export function cleanSection(text, heading) {
  let s = String(text || '').replace(/^```(?:markdown|md)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const lines = s.split('\n');
  while (lines.length && (/^#{1,2}\s/.test(lines[0]) || lines[0].trim().replace(/[*#]/g, '').trim().toLowerCase() === heading.toLowerCase())) lines.shift();
  s = lines.join('\n').replace(/^#\s+/gm, '### ').replace(/^##\s+/gm, '### ').trim();
  return s;
}

function sectionPrompt(s, outline, sec, i, ctx) {
  const words = Math.round((s.words * 0.82) / outline.sections.length);
  return [
    `Article: "${outline.title}" (keyword: "${s.keyword}").`,
    `Full outline, for context: ${outline.sections.map((x, j) => `${j + 1}. ${x.heading}`).join(' | ')}`,
    `Write ONLY section ${i + 1}: "${sec.heading}". About ${words} words.`,
    sec.points.length ? `It must cover:\n${sec.points.map((p) => `- ${p}`).join('\n')}` : '',
    i === outline.sections.length - 1 ? 'This is the last section: wrap up with a clear verdict or next steps. Do not start with "In conclusion".' : '',
    ctx.terms ? `Work in relevant terms where natural: ${ctx.terms}` : '',
    ctx.excerpts ? `Facts you may use (cite the source as a Markdown link when you use one):\n${ctx.excerpts}` : '',
    ctx.links ? `Internal links you may add where genuinely relevant (at most 2, as Markdown links with natural anchor text):\n${ctx.links}` : '',
    'Start directly with the content (no heading for the section itself; use ### for sub-points if needed).',
    '/no_think',
  ].filter(Boolean).join('\n\n');
}

async function runArticle(id) {
  const art = await one('SELECT * FROM articles WHERE id=$1', [id]);
  if (!art || art.state !== 'queued') return;
  const s = art.settings;
  const brand = art.brand_id ? await one('SELECT * FROM brands WHERE id=$1', [art.brand_id]) : null;
  const ref = `article:${id}`;
  const models = new Set();
  const note = (r) => { if (r?.model) models.add(`${r.provider}:${r.model}`); return r; };
  try {
    await q(`UPDATE articles SET state='working', updated_at=now() WHERE id=$1`, [id]);

    // 1. Research
    let research = null;
    if (s.research) {
      await step(id, 'researching what ranks today', 5);
      research = await researchKeyword(s.keyword, { pages: 4, extraQueries: s.secondary.slice(0, 1) });
      await step(id, `read ${research.pages.length} top pages`, 15, { research });
    }

    // 2. Outline
    await step(id, 'planning the outline', 18);
    const sys = `${SYSTEM}\n\n${voice(s, brand)}`;
    let outline;
    for (let attempt = 1; ; attempt++) {
      try {
        const o = note(await generateJson({ system: sys, user: outlinePrompt(s, research, brand), maxTokens: 2200, temperature: attempt === 1 ? 0.5 : 0.3 }));
        outline = normalizeOutline(o.json, s);
        break;
      } catch (e) {
        if (attempt >= 3) throw e;
        await step(id, `planning the outline (try ${attempt + 1})`, 18);
      }
    }
    if (!s.title && !hasPhrase(outline.title, s.keyword)) {
      // Small models misspell the keyword in titles ("Descal"); the title is where it matters most.
      try {
        const t = note(await generate({ system: sys, maxTokens: 120, temperature: 0.3, attempts: 2, user: `Rewrite this article title so it contains the exact phrase "${s.keyword}" (same spelling), stays under 65 characters and stays click-worthy. Reply with the title only.\n\nTitle: ${outline.title}\n/no_think` }));
        const fixed = str(t.text.split('\n').find((l) => l.trim()) || '', 160).replace(/^#+\s*|^"|"$|^title:\s*/gi, '');
        outline.title = hasPhrase(fixed, s.keyword) ? fixed : keywordTitle(s.keyword, outline.title);
      } catch {
        outline.title = keywordTitle(s.keyword, outline.title);
      }
    }
    const slug = slugify(s.keyword.length > 6 ? s.keyword : outline.title);
    await step(id, `writing ${outline.sections.length} sections`, 25, { outline, title: outline.title, meta_description: outline.meta_description, slug });

    // 3. Write
    const links = s.internal_links && brand ? pickLinks(brand.links || [], `${s.keyword} ${outline.title}`, 12) : [];
    const termList = research?.terms?.map((t) => t.term).slice(0, 18).join(', ') || '';
    let done = 0;
    const total = outline.sections.length + 1 + (s.takeaways ? 1 : 0) + (s.faq && outline.faq.length ? 1 : 0);
    const tick = async (what) => {
      done++;
      await step(id, what, 25 + Math.round((done / total) * 65));
    };

    const introP = generate({
      system: sys, maxTokens: 500, temperature: 0.7,
      user: [
        `Write the introduction for "${outline.title}" (keyword: "${s.keyword}"). 80-140 words.`,
        'Use the exact keyword in the first or second sentence. Hook the reader with the problem or the payoff, then say what the article covers. No heading.',
        `Sections that follow: ${outline.sections.map((x) => x.heading).join(' | ')}`,
        '/no_think',
      ].join('\n\n'),
    }).then(async (r) => { note(r); await tick('wrote the introduction'); return cleanSection(r.text, outline.title); });

    const bodyP = pool(outline.sections, SECTION_CONCURRENCY(), async (sec, i) => {
      const linkText = links.length ? pickLinks(links, sec.heading, 4).map((l) => `- ${l.title}: ${l.url}`).join('\n') : '';
      const r = note(await generate({
        system: sys, maxTokens: clamp(Math.round((s.words / outline.sections.length) * 2.4), 500, 1800), temperature: 0.65,
        user: sectionPrompt(s, outline, sec, i, { terms: termList, excerpts: s.sources ? excerptsFor(research, sec.heading) : '', links: linkText }),
      }));
      await tick(`wrote “${sec.heading}”`);
      return cleanSection(r.text, sec.heading);
    });

    const [intro, bodies] = await Promise.all([introP, bodyP]);

    const extras = [];
    if (s.takeaways) {
      extras.push(generate({
        system: sys, maxTokens: 400, temperature: 0.4,
        user: `Here is an article's outline:\n${outline.sections.map((x) => `- ${x.heading}: ${x.points.join('; ')}`).join('\n')}\n\nWrite 4-5 "key takeaways" as a Markdown bullet list, one sentence each, specific not generic. Only the list. /no_think`,
      }).then(async (r) => { note(r); await tick('wrote the key takeaways'); return r.text.split('\n').filter((l) => /^\s*[-*]\s/.test(l)).join('\n'); }));
    } else extras.push(Promise.resolve(''));
    if (s.faq && outline.faq.length) {
      extras.push(generate({
        system: sys, maxTokens: 1000, temperature: 0.5,
        user: `Answer these FAQ questions for an article about "${s.keyword}". For each: a "### " heading with the question, then a 40-80 word direct answer.\n${outline.faq.map((x) => `- ${x}`).join('\n')}\n/no_think`,
      }).then(async (r) => { note(r); await tick('answered the FAQ'); return r.text.replace(/^#{1,2}\s/gm, '### ').replace(/^```\w*|```$/gm, '').trim(); }));
    } else extras.push(Promise.resolve(''));
    const [takeaways, faq] = await Promise.all(extras);

    // 4. Assemble
    const parts = [intro];
    if (takeaways) parts.push(`## Key takeaways\n\n${takeaways}`);
    outline.sections.forEach((sec, i) => parts.push(`## ${sec.heading}\n\n${bodies[i]}`));
    if (faq) parts.push(`## Frequently asked questions\n\n${faq}`);
    if (s.sources && (research?.pages?.length || research?.results?.length)) {
      // Pages actually read first, then search results; cited ones win, else the top three.
      const pool_ = [...(research.pages || []), ...(research.results || []).filter((r) => !(research.pages || []).some((p) => p.url === r.url))];
      const text = parts.join('\n');
      const cited = pool_.filter((p) => text.includes(p.url));
      const list = (cited.length ? cited : pool_.slice(0, 3)).slice(0, 8).map((p) => `- [${String(p.title || p.url).replace(/[[\]]/g, '')}](${p.url})`);
      parts.push(`## Sources\n\n${list.join('\n')}`);
    }
    const markdown = parts.filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
    const words = countWords(markdown) + countWords(outline.title) + countWords(outline.meta_description);
    const seo = scoreArticle({ markdown, keyword: s.keyword, title: outline.title, meta_description: outline.meta_description, slug, target_words: s.words, terms: research?.terms || [], site: brand?.url || '' });
    const charged = await settle(art.account_id, ref, Number(art.charged), words);
    await q(`UPDATE articles SET state='done', step='done', progress=100, markdown=$2, words=$3, charged=$4, seo=$5, model=$6, updated_at=now(), finished_at=now() WHERE id=$1`,
      [id, markdown, words, charged, JSON.stringify(seo), [...models].join(', ').slice(0, 300)]);
    // Images come after: they take minutes on c0mpute and never hold up (or fail) the article.
    if (s.images) queueImages(id).catch((e) => console.error('images not queued', id, e.message));
  } catch (e) {
    console.error('article failed', id, String(e?.stack || e).slice(0, 400));
    await settle(art.account_id, ref, Number(art.charged), 0).catch(() => {});
    await q(`UPDATE articles SET state='failed', charged=0, error=$2, updated_at=now(), finished_at=now() WHERE id=$1`,
      [id, `The writer could not finish this article (${String(e?.message || e).slice(0, 180)}). Nothing was charged; try again.`]);
  }
}

/** On boot: anything that was mid-write is gone with the old process. */
export async function recover() {
  const stuck = await all(`SELECT id, account_id, charged, state FROM articles WHERE state IN ('queued','working')`);
  for (const a of stuck) {
    if (a.state === 'queued') {
      articleAccounts.set(a.id, a.account_id);
      waiting.push(a.id);
      continue;
    }
    await settle(a.account_id, `article:${a.id}`, Number(a.charged), 0).catch(() => {});
    await q(`UPDATE articles SET state='failed', charged=0, error='the server restarted while this was being written; nothing was charged, try again', finished_at=now() WHERE id=$1`, [a.id]);
  }
  pump();
}

const PUBLIC_COLS = 'id, brand_id, keyword, settings, state, step, progress, error, title, slug, meta_description, outline, markdown, words, charged, seo, model, created_at, updated_at, finished_at';

export async function getArticle(account, id, { research = false } = {}) {
  const a = await one(`SELECT ${PUBLIC_COLS}${research ? ', research' : ''} FROM articles WHERE id=$1 AND account_id=$2`, [str(id, 40), account.id]);
  if (!a) throw new GwError('article not found', 404);
  if (a.state === 'queued') a.queue_position = waiting.indexOf(a.id) + 1 || null;
  a.images = await imagesFor(a.id);
  const featured = a.images.find((i) => i.role === 'featured' && i.url);
  a.featured_image = featured ? { id: featured.id, url: featured.url, alt: featured.alt, mime: featured.mime } : null;
  return a;
}

export function listArticles(account, { q: query, limit = 50, offset = 0 } = {}) {
  const params = [account.id, clamp(Number(limit) || 50, 1, 200), Math.max(0, Number(offset) || 0)];
  let where = 'account_id=$1';
  if (query) {
    params.push(`%${str(query, 100)}%`);
    where += ` AND (title ILIKE $4 OR keyword ILIKE $4)`;
  }
  return all(`SELECT id, keyword, state, step, progress, title, slug, words, charged, (seo->>'score')::int AS seo_score, created_at, finished_at FROM articles WHERE ${where} ORDER BY created_at DESC LIMIT $2 OFFSET $3`, params);
}

/** Save edits (title, meta, slug, markdown); rescore. Editing is free. */
export async function updateArticle(account, id, patch) {
  const a = await getArticle(account, id, { research: true });
  if (a.state !== 'done') throw new GwError('wait until the article is finished before editing it', 409);
  const next = {
    title: patch.title != null ? str(patch.title, 200) : a.title,
    meta_description: patch.meta_description != null ? str(patch.meta_description, 320) : a.meta_description,
    slug: patch.slug != null ? slugify(patch.slug) : a.slug,
    markdown: patch.markdown != null ? String(patch.markdown).slice(0, 400_000) : a.markdown,
  };
  const brand = a.brand_id ? await one('SELECT url FROM brands WHERE id=$1', [a.brand_id]) : null;
  const seo = scoreArticle({ ...next, keyword: a.keyword, target_words: a.settings.words, terms: a.research?.terms || [], site: brand?.url || '' });
  await q('UPDATE articles SET title=$2, meta_description=$3, slug=$4, markdown=$5, seo=$6, updated_at=now() WHERE id=$1', [a.id, next.title, next.meta_description, next.slug, next.markdown, JSON.stringify(seo)]);
  return getArticle(account, id);
}

export async function deleteArticle(account, id) {
  const a = await getArticle(account, id);
  if (a.state === 'working') throw new GwError('this article is still being written', 409);
  const i = waiting.indexOf(a.id);
  if (i >= 0) {
    waiting.splice(i, 1);
    await settle(account.id, `article:${a.id}`, Number(a.charged), 0);
  }
  await q('DELETE FROM articles WHERE id=$1', [a.id]);
  return { deleted: a.id };
}
