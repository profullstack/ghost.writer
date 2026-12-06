/**
 * Article images: one featured image plus up to two in-article images, made
 * for this article (its title, keyword and section headings), rendered on the
 * c0mpute network first (house rule) and stored here.
 *
 * - The text model turns the article into concrete scene descriptions; a
 *   fixed style suffix asks for magazine-quality output with no text in the
 *   picture (diffusion models garble lettering).
 * - c0mpute: Infernet's image route (Z-Image-Turbo on CPU workers), async:
 *   POST -> 202 {id}, then poll until image/png. A render takes ~2-10 min and
 *   the network may queue, so images arrive after the article is done; the
 *   job id is stored so a restart resumes polling instead of re-paying.
 * - Fallback: OpenAI gpt-image (OPENAI_IMAGE_MODEL) only when OPENAI_API_KEY is
 *   set and c0mpute failed; with no key the image is marked failed and can be
 *   retried.
 * - Images are served at /img/<random id>.<ext>, unguessable and public, so
 *   WordPress, Ghost, bl0ggers, DEV and Hashnode can hotlink them. In-article
 *   images go under their H2; the featured one is sent as the cover.
 */
import { all, one, q } from './db.js';
import { generateJson } from './ai.js';
import { GwError, newId, str } from './util.js';
import { SITE } from './version.js';

export const STYLES = {
  photo: 'professional editorial photograph, photorealistic, natural light, sharp focus, rich detail, shallow depth of field, 35mm, magazine quality',
  illustration: 'modern flat editorial illustration, clean shapes, cohesive limited color palette, soft gradients, high detail, magazine quality',
  '3d': 'polished 3D render, soft studio lighting, clay and glass materials, isometric composition, high detail',
  cinematic: 'cinematic still, dramatic lighting, wide angle, rich color grading, film grain, high detail',
};
const NEGATIVE = 'no text, no letters, no words, no captions, no watermark, no logos, no signature, no frames';
export const MAX_IMAGES = 3;

const infernet = () => (process.env.C0MPUTE_IMAGE_URL || process.env.INFERNET_URL || 'https://infernetprotocol.com').replace(/\/+$/, '');
const key = () => process.env.C0MPUTE_IMAGE_KEY || process.env.C0MPUTE_API_KEY || '';
const POLL_MS = () => Number(process.env.IMAGE_POLL_MS || 10_000);
const MAX_WAIT_MS = () => Number(process.env.IMAGE_MAX_WAIT_MS || 45 * 60_000);
const CONCURRENCY = () => Number(process.env.IMAGE_CONCURRENCY || 2);

export const imageUrl = (img) => `${SITE}img/${img.id}.${img.mime === 'image/jpeg' ? 'jpg' : img.mime === 'image/webp' ? 'webp' : 'png'}`;

/** Settings: how many images (0-3, the first is the featured one) and the look. */
export function readImageSettings(input = {}) {
  const n = input.images === false ? 0 : input.images == null || input.images === true ? MAX_IMAGES : Number(input.images);
  return {
    images: Number.isFinite(n) ? Math.max(0, Math.min(MAX_IMAGES, Math.round(n))) : MAX_IMAGES,
    image_style: Object.hasOwn(STYLES, input.image_style || '') ? input.image_style : 'photo',
  };
}

/* ----------------------------------------------------------------- render -- */
let renderImpl = null;
/** Tests swap the renderer: fn({prompt, size, jobId, onJob}) -> {bytes: Buffer, mime, provider}. */
export const setRender = (fn) => { renderImpl = fn; };

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function c0mputeRender({ prompt, size, jobId, onJob }) {
  if (!key()) throw new Error('no c0mpute key');
  const auth = { authorization: `Bearer ${key()}` };
  let id = jobId;
  if (!id) {
    const r = await fetch(`${infernet()}/api/chat/image`, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, size }), signal: AbortSignal.timeout(30_000),
    });
    const d = await r.json().catch(() => ({}));
    if (r.status !== 202 || typeof d.id !== 'string') throw new Error(`c0mpute would not start the image (${r.status}${d.error ? `: ${String(d.error).slice(0, 160)}` : ''})`);
    id = d.id;
    await onJob?.(id);
  }
  const end = Date.now() + MAX_WAIT_MS();
  let misses = 0;
  while (Date.now() < end) {
    let r;
    try {
      r = await fetch(`${infernet()}/api/chat/image/${encodeURIComponent(id)}`, { headers: auth, signal: AbortSignal.timeout(30_000) });
    } catch {
      if (++misses > 12) throw new Error('lost contact with c0mpute while it drew the image');
      await wait(POLL_MS());
      continue;
    }
    misses = 0;
    const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (r.status === 200 && /^image\/(png|jpeg|webp)$/.test(type)) {
      const bytes = Buffer.from(await r.arrayBuffer());
      if (bytes.length < 1000) throw new Error('c0mpute returned an empty image');
      return { bytes, mime: type, provider: 'c0mpute' };
    }
    if (r.status === 202 || r.status === 503 || r.status === 502) {
      await r.body?.cancel().catch(() => {});
      await wait(POLL_MS());
      continue;
    }
    const d = await r.json().catch(() => ({}));
    throw new Error(`c0mpute: ${String(d.error?.message || d.error || `HTTP ${r.status}`).slice(0, 200)}`);
  }
  throw new Error('c0mpute took too long to draw the image');
}

async function openaiRender({ prompt, size }) {
  const k = process.env.OPENAI_API_KEY;
  if (!k) throw new Error('no fallback image provider is configured');
  const r = await fetch('https://api.openai.com/v1/images/generations', {
    method: 'POST',
    headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2', prompt, n: 1, size: size === 'square' ? '1024x1024' : size === 'portrait' ? '1024x1536' : '1536x1024' }),
    signal: AbortSignal.timeout(240_000),
  });
  const d = await r.json().catch(() => ({}));
  const b64 = d.data?.[0]?.b64_json;
  if (!r.ok || !b64) throw new Error(`OpenAI images: ${String(d.error?.message || `HTTP ${r.status}`).slice(0, 160)}`);
  return { bytes: Buffer.from(b64, 'base64'), mime: 'image/png', provider: 'openai' };
}

async function render(req) {
  if (renderImpl) return renderImpl(req);
  try {
    return await c0mputeRender(req);
  } catch (e) {
    if (!process.env.OPENAI_API_KEY) throw e;
    console.error('c0mpute image failed, falling back:', e.message);
    return openaiRender(req);
  }
}

/* ---------------------------------------------------------------- prompts -- */
export function imagePrompt(scene, style) {
  return `${str(scene, 600)}. ${STYLES[style] || STYLES.photo}. ${NEGATIVE}.`;
}

/** Scene ideas from the model; plain templates when it fails. */
export async function planImages(article, count, style) {
  const headings = String(article.markdown || '').split('\n').filter((l) => /^## /.test(l)).map((l) => l.slice(3).trim())
    .filter((h) => !/^(key takeaways|frequently asked questions|faq|sources|conclusion|references)$/i.test(h));
  const inlineHeads = pickSpread(headings, count - 1);
  const fallback = {
    featured: { scene: `A striking, realistic scene that illustrates "${article.title}" (topic: ${article.keyword})`, alt: article.title },
    sections: inlineHeads.map((h) => ({ heading: h, scene: `A realistic scene that illustrates "${h}" in an article about ${article.keyword}`, alt: h })),
  };
  if (count < 1) return [];
  let plan = fallback;
  try {
    const { json: out } = await generateJson({
      system: 'You are a photo editor for an online magazine. You describe pictures a camera or illustrator could make. Reply with JSON only.',
      user: `Article title: ${article.title}\nTopic: ${article.keyword}\nSummary: ${article.meta_description || ''}\n${inlineHeads.length ? `Sections that get a picture:\n${inlineHeads.map((h, i) => `${i + 1}. ${h}`).join('\n')}\n` : ''}
Describe ${count} picture${count > 1 ? 's' : ''}: one featured image for the whole article${inlineHeads.length ? ', then one for each listed section, in order' : ''}.
Each scene: one or two concrete sentences naming the subject, setting, action, composition and mood, specific to this article (not a generic stock photo). Never ask for text, labels, screens with words, logos or real people's faces. Also give short alt text (under 120 characters) describing the picture.
JSON: {"featured":{"scene":"...","alt":"..."},"sections":[{"scene":"...","alt":"..."}]}`,
      maxTokens: 900, attempts: 2,
    });
    if (out?.featured?.scene) {
      plan = {
        featured: { scene: str(out.featured.scene, 600), alt: str(out.featured.alt, 160) || article.title },
        sections: inlineHeads.map((h, i) => ({ heading: h, scene: str(out.sections?.[i]?.scene, 600) || fallback.sections[i].scene, alt: str(out.sections?.[i]?.alt, 160) || h })),
      };
    }
  } catch (e) {
    console.error('image plan fell back to templates:', String(e.message).slice(0, 120));
  }
  return [
    { role: 'featured', heading: null, prompt: imagePrompt(plan.featured.scene, style), alt: plan.featured.alt, size: 'landscape' },
    ...plan.sections.map((s) => ({ role: 'section', heading: s.heading, prompt: imagePrompt(s.scene, style), alt: s.alt, size: 'landscape' })),
  ];
}

/** n headings spread through the article (not all at the top). */
export function pickSpread(list, n) {
  if (n <= 0 || !list.length) return [];
  if (list.length <= n) return list.slice(0, n);
  return Array.from({ length: n }, (_, i) => list[Math.floor(((i + 0.5) * list.length) / n)]);
}

/** Put an image under its H2 (once). */
export function insertImage(markdown, heading, url, alt) {
  const md = String(markdown || '');
  if (md.includes(url)) return md;
  const lines = md.split('\n');
  const at = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (at < 0) return md;
  lines.splice(at + 1, 0, '', `![${String(alt).replace(/[[\]\n]/g, ' ')}](${url})`);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

/* ------------------------------------------------------------------ queue -- */
const queue = [];
let active = 0;

function pump() {
  while (active < CONCURRENCY() && queue.length) {
    const id = queue.shift();
    active++;
    runImage(id).finally(() => {
      active--;
      pump();
    });
  }
}

async function runImage(id) {
  const img = await one('SELECT * FROM article_images WHERE id=$1', [id]);
  if (!img || img.state === 'done') return;
  await q(`UPDATE article_images SET state='working', updated_at=now() WHERE id=$1`, [id]);
  try {
    const out = await render({
      prompt: img.prompt, size: img.size || 'landscape', jobId: img.job_id,
      onJob: (jobId) => q('UPDATE article_images SET job_id=$2 WHERE id=$1', [id, jobId]),
    });
    await q(`UPDATE article_images SET state='done', bytes=$2, mime=$3, provider=$4, error=NULL, updated_at=now() WHERE id=$1`, [id, out.bytes, out.mime, out.provider]);
    if (img.role === 'section' && img.heading) {
      const url = imageUrl({ id, mime: out.mime });
      const a = await one('SELECT markdown FROM articles WHERE id=$1', [img.article_id]);
      if (a) await q('UPDATE articles SET markdown=$2, updated_at=now() WHERE id=$1', [img.article_id, insertImage(a.markdown, img.heading, url, img.alt)]);
    }
  } catch (e) {
    console.error('image failed', id, String(e.message).slice(0, 200));
    await q(`UPDATE article_images SET state='failed', job_id=NULL, error=$2, updated_at=now() WHERE id=$1`, [id, String(e.message).slice(0, 300)]);
  }
}

/** Plan and queue images for a finished article. Replaces earlier ones of the same role when asked again. */
export async function queueImages(articleId, { count, style } = {}) {
  const a = await one('SELECT id, account_id, title, keyword, meta_description, markdown, settings FROM articles WHERE id=$1', [articleId]);
  if (!a) return [];
  const s = readImageSettings({ images: count ?? a.settings?.images, image_style: style ?? a.settings?.image_style });
  if (!s.images) return [];
  const plan = await planImages(a, s.images, s.image_style);
  const ids = [];
  for (const [i, p] of plan.entries()) {
    const id = newId(20);
    await q(`INSERT INTO article_images (id, article_id, account_id, role, position, heading, prompt, alt, size, state) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued')`,
      [id, a.id, a.account_id, p.role, i, p.heading, p.prompt, p.alt, p.size]);
    ids.push(id);
  }
  // Older images of this article stop being the current set (still served, so published posts keep working).
  await q(`UPDATE article_images SET current=false WHERE article_id=$1 AND NOT (id = ANY($2))`, [a.id, ids]);
  queue.push(...ids);
  pump();
  return ids;
}

/** Re-render one image with the same prompt (or a new scene). */
export async function retryImage(account, articleId, imageId, { scene } = {}) {
  const img = await one('SELECT * FROM article_images WHERE id=$1 AND article_id=$2 AND account_id=$3', [str(imageId, 40), str(articleId, 40), account.id]);
  if (!img) throw new GwError('image not found', 404);
  if (img.state === 'queued' || img.state === 'working') throw new GwError('this image is still being drawn', 409);
  const recent = await one(`SELECT count(*)::int AS n FROM article_images WHERE article_id=$1 AND created_at > now() - interval '1 day'`, [img.article_id]);
  if (recent.n >= 15) throw new GwError('that is enough new images for this article today', 429);
  const a = await one('SELECT settings FROM articles WHERE id=$1', [img.article_id]);
  const id = newId(20);
  const prompt = scene ? imagePrompt(scene, readImageSettings(a?.settings || {}).image_style) : img.prompt;
  await q(`INSERT INTO article_images (id, article_id, account_id, role, position, heading, prompt, alt, size, state) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'queued')`,
    [id, img.article_id, img.account_id, img.role, img.position, img.heading, prompt, img.alt, img.size]);
  await q('UPDATE article_images SET current=false WHERE id=$1', [img.id]);
  // The old in-article picture leaves the text; the new one goes in when it is drawn.
  if (img.role === 'section' && img.state === 'done') {
    const art = await one('SELECT markdown FROM articles WHERE id=$1', [img.article_id]);
    const old = imageUrl(img);
    const md = String(art.markdown).split('\n').filter((l) => !l.includes(old)).join('\n').replace(/\n{3,}/g, '\n\n');
    await q('UPDATE articles SET markdown=$2 WHERE id=$1', [img.article_id, md]);
  }
  queue.push(id);
  pump();
  return { id, state: 'queued' };
}

/** Add images to an article that has none (or replace the whole set). */
export async function addImages(account, articleId, { count, style } = {}) {
  const a = await one('SELECT id, state FROM articles WHERE id=$1 AND account_id=$2', [str(articleId, 40), account.id]);
  if (!a) throw new GwError('article not found', 404);
  if (a.state !== 'done') throw new GwError('wait until the article is finished', 409);
  const busy = await one(`SELECT 1 FROM article_images WHERE article_id=$1 AND state IN ('queued','working') LIMIT 1`, [a.id]);
  if (busy) throw new GwError('images for this article are still being drawn', 409);
  if (style != null || count != null) {
    const s = readImageSettings({ images: count ?? MAX_IMAGES, image_style: style });
    await q(`UPDATE articles SET settings = settings || $2::jsonb WHERE id=$1`, [a.id, JSON.stringify(s)]);
  }
  const ids = await queueImages(a.id, { count: count ?? MAX_IMAGES, style });
  return { queued: ids.length };
}

/** The current images of an article, without bytes. */
export async function imagesFor(articleId) {
  const rows = await all(`SELECT id, role, position, heading, alt, state, provider, mime, error, created_at, updated_at FROM article_images
    WHERE article_id=$1 AND current ORDER BY position, created_at`, [articleId]);
  return rows.map((r) => ({ ...r, url: r.state === 'done' ? imageUrl(r) : null }));
}

export async function imageBytes(id) {
  return one(`SELECT bytes, mime FROM article_images WHERE id=$1 AND state='done'`, [str(id, 40)]);
}

/** On boot: resume renders (a stored c0mpute job id is polled, not re-ordered). */
export async function recoverImages() {
  const rows = await all(`SELECT id FROM article_images WHERE state IN ('queued','working') ORDER BY created_at`);
  queue.push(...rows.map((r) => r.id));
  pump();
}

/** Tests: wait until nothing is queued or drawing. */
export const idle = () => !queue.length && !active;
