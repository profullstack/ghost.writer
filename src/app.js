import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { descriptor } from '@profullstack/footer';
import { throttle } from '@profullstack/throttle/hono';
import { clientIp, keyFrom, mountAuth, need, oauthReady, rememberKey, who } from './auth.js';
import * as A from './accounts.js';
import * as W from './writer.js';
import * as B from './brands.js';
import * as X from './assist.js';
import * as P from './publish.js';
import { mountBl0ggers } from './bl0ggers.js';
import * as I from './images.js';
import { getJob } from './jobs.js';
import { scoreArticle } from './seo.js';
import { researchKeyword } from './research.js';
import { renderMarkdown } from './markdown.js';
import { handleMcp, TOOL_NAMES } from './mcp.js';
import { appPage, docsPage, homePage, llmsTxt, pricingPage } from './pages.js';
import { pool } from './db.js';
import { GwError } from './util.js';
import { NAME, SITE, VERSION } from './version.js';

export const app = new Hono();

app.use('*', throttle({
  limit: Number(process.env.RATE_LIMIT_PER_MIN || 240),
  headroom: 1,
  identify: (request) => clientIp(request),
  rules: [{ path: '/health', open: true }, { path: '/static/', open: true }],
}));

app.use('*', async (c, next) => {
  await next();
  c.header('x-content-type-options', 'nosniff');
  c.header('referrer-policy', 'strict-origin-when-cross-origin');
  if (!c.req.path.startsWith('/api/') && c.req.path !== '/mcp') c.header('x-frame-options', 'SAMEORIGIN');
  if (c.req.path.startsWith('/api/') || c.req.path === '/mcp') {
    c.header('access-control-allow-origin', '*');
    c.header('access-control-allow-headers', 'content-type, authorization, mcp-session-id, mcp-protocol-version');
    c.header('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    c.header('access-control-expose-headers', 'mcp-session-id');
  }
});
app.options('/api/*', (c) => c.body(null, 204));
app.options('/mcp', (c) => c.body(null, 204));

app.onError((e, c) => {
  if (e instanceof GwError) return c.json({ error: e.message }, e.status);
  console.error('unhandled', c.req.method, c.req.path, e);
  return c.json({ error: 'something went wrong on our side' }, 500);
});

/* ---------------------------------------------------------- static -- */
const STATIC = {
  'app.js': 'text/javascript; charset=utf-8',
  'site.css': 'text/css; charset=utf-8',
  'icon.svg': 'image/svg+xml',
  'manifest.webmanifest': 'application/manifest+json',
};
const files = new Map(Object.keys(STATIC).map((f) => [f, readFileSync(new URL(`../public/${f}`, import.meta.url))]));
app.get('/static/:file', (c) => {
  const f = c.req.param('file');
  if (!files.has(f)) return c.text('not found', 404);
  return c.body(files.get(f), 200, { 'content-type': STATIC[f], 'cache-control': 'public, max-age=3600' });
});
// Article images: public by unguessable id, so CMSs can hotlink them; the bytes never change.
app.get('/img/:file', async (c) => {
  const m = /^([a-z0-9]{8,40})\.(png|jpg|webp)$/.exec(c.req.param('file'));
  const img = m ? await I.imageBytes(m[1]) : null;
  if (!img) return c.text('not found', 404);
  return c.body(img.bytes, 200, { 'content-type': img.mime, 'cache-control': 'public, max-age=31536000, immutable', 'access-control-allow-origin': '*' });
});
app.get('/favicon.ico', (c) => c.redirect('/static/icon.svg', 301));
app.get('/manifest.webmanifest', (c) => c.body(files.get('manifest.webmanifest'), 200, { 'content-type': STATIC['manifest.webmanifest'] }));

/* ----------------------------------------------------------- pages -- */
app.get('/', async (c) => c.html(await homePage({ signedIn: !!(await who(c).catch(() => null)) })));
app.get('/pricing', async (c) => c.html(await pricingPage()));
app.get('/docs', async (c) => c.html(await docsPage()));
app.get('/app', async (c) => c.html(await appPage({ oauth: oauthReady(), topups: A.coinpayReady() })));
app.get('/llms.txt', (c) => c.text(llmsTxt()));
app.get('/robots.txt', (c) => c.text(`User-agent: *\nAllow: /\nDisallow: /app\nDisallow: /api/\nSitemap: ${SITE}sitemap.xml\n`));
app.get('/sitemap.xml', (c) => c.body(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['', 'pricing', 'docs', 'llms.txt'].map((p) => `<url><loc>${SITE}${p}</loc></url>`).join('')}</urlset>`, 200, { 'content-type': 'application/xml' }));
app.get('/bot', (c) => c.text(`ghost.writer reads a few public pages that rank for a keyword a customer is writing about (titles, headings, text), and a customer's own site when they import their brand. It respects 2 MB per page and does not crawl. Contact: hello@profullstack.com\n`));
app.get('/health', async (c) => {
  try {
    await pool.query('SELECT 1');
    return c.json({ ok: true, name: NAME, version: VERSION });
  } catch {
    return c.json({ ok: false }, 503);
  }
});
app.get('/.well-known/openwebring.json', (c) => c.json(descriptor({ site: SITE, name: NAME, madeBy: 'both' })));
app.get('/.well-known/mcp.json', (c) => c.json({ name: NAME, url: `${SITE}mcp`, transport: 'streamable-http', auth: 'Bearer gw_... account key' }));
app.get('/install.sh', (c) => c.body(
  `#!/bin/sh\n# ghost.writer CLI + TUI: ${SITE}docs\nset -e\nnpm install -g ${SITE}ghostwriter-cli.tgz\necho "installed: run ghostwriter login, then ghostwriter"\n`,
  200, { 'content-type': 'text/x-shellscript; charset=utf-8' },
));
let cliTgz = null;
app.get('/ghostwriter-cli.tgz', async (c) => {
  if (!cliTgz) {
    const { packCli } = await import('./cli-pack.js');
    cliTgz = await packCli();
  }
  return c.body(cliTgz, 200, { 'content-type': 'application/gzip', 'cache-control': 'public, max-age=600' });
});

mountAuth(app);
mountBl0ggers(app);

/* ------------------------------------------------------------- API -- */
const body = async (c) => {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
};

app.get('/api/v1', (c) => c.json({ name: NAME, version: VERSION, docs: `${SITE}docs`, mcp: `${SITE}mcp`, auth: 'Authorization: Bearer gw_...' }));
app.get('/api/v1/options', (c) => c.json({ types: W.TYPES, lengths: W.LENGTHS, tones: W.TONES, povs: W.POVS, packs: A.PACKS, free_words: A.FREE_WORDS(), image_styles: Object.keys(I.STYLES), max_images: I.MAX_IMAGES }));

app.post('/api/v1/signup', async (c) => {
  const b = await body(c);
  const out = await A.signup({ ip: clientIp(c.req.raw), name: b.name });
  if (b.cookie !== false) rememberKey(c, out.key);
  return c.json({ ...out, note: 'Keep this key: it is your account. Sign in with CoinPay later to keep it across devices.' }, 201);
});

app.get('/api/v1/me', async (c) => {
  const a = await need(c);
  return c.json({ account: a, keys: await A.listKeys(a.id), ledger: await A.ledger(a.id, 30), packs: A.PACKS, topups: A.coinpayReady(), coinpay_signin: oauthReady() });
});
app.post('/api/v1/keys', async (c) => {
  const a = await need(c);
  return c.json({ key: await A.mintKey(a.id, (await body(c)).label || 'api key') }, 201);
});
app.delete('/api/v1/keys/:id', async (c) => c.json(await A.revokeKey((await need(c)).id, c.req.param('id'))));

app.post('/api/v1/topup', async (c) => {
  const a = await need(c);
  return c.json(await A.startTopup(a.id, (await body(c)).pack));
});
app.get('/topup/return', async (c) => {
  const id = c.req.query('session') || '';
  const t = id ? await A.topupBySession(id) : null;
  if (t && t.status !== 'paid') await A.settleIfPaid(id);
  const now = t ? await A.topupBySession(id) : null;
  const msg = now?.status === 'paid' ? `Thank you: ${Number(now.words).toLocaleString('en-US')} words were added.` : 'Thank you. Your words are added as soon as the payment confirms; this page updates in a few minutes.';
  return c.redirect(`/app?notice=${encodeURIComponent(msg)}#account`, 302);
});
app.post('/hooks/coinpay', async (c) => c.json(await A.handleWebhook(await c.req.text(), c.req.header('x-coinpay-signature'))));

// Articles
app.get('/api/v1/articles', async (c) => c.json({ articles: await W.listArticles(await need(c), { q: c.req.query('q'), limit: c.req.query('limit'), offset: c.req.query('offset') }) }));
app.post('/api/v1/articles', async (c) => c.json(await W.createArticle(await need(c), await body(c)), 201));
app.get('/api/v1/articles/:id', async (c) => {
  const a = await W.getArticle(await need(c), c.req.param('id'), { research: c.req.query('research') === '1' });
  if (c.req.query('html') === '1') a.html = renderMarkdown(a.markdown);
  return c.json(a);
});
app.patch('/api/v1/articles/:id', async (c) => c.json(await W.updateArticle(await need(c), c.req.param('id'), await body(c))));
app.delete('/api/v1/articles/:id', async (c) => c.json(await W.deleteArticle(await need(c), c.req.param('id'))));
app.get('/api/v1/articles/:id/export', async (c) => {
  const a = await W.getArticle(await need(c), c.req.param('id'));
  const fmt = c.req.query('format') || 'md';
  const name = a.slug || a.id;
  if (fmt === 'html') return c.body(P.articleDocument(a), 200, { 'content-type': 'text/html; charset=utf-8', 'content-disposition': `attachment; filename="${name}.html"` });
  if (fmt === 'json') return c.json(a);
  return c.body(P.articleMarkdown(a), 200, { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': `attachment; filename="${name}.md"` });
});
app.post('/api/v1/articles/:id/publish', async (c) => c.json(await P.publishArticle(await need(c), c.req.param('id'), await body(c))));
app.get('/api/v1/articles/:id/images', async (c) => {
  const a = await W.getArticle(await need(c), c.req.param('id'));
  return c.json({ images: a.images, featured_image: a.featured_image, styles: Object.keys(I.STYLES) });
});
app.post('/api/v1/articles/:id/images', async (c) => {
  const b = await body(c);
  return c.json(await I.addImages(await need(c), c.req.param('id'), { count: b.count, style: b.style }), 202);
});
app.post('/api/v1/articles/:id/images/:image/retry', async (c) => c.json(await I.retryImage(await need(c), c.req.param('id'), c.req.param('image'), { scene: (await body(c)).scene }), 202));
app.get('/api/v1/articles/:id/publications', async (c) => c.json({ publications: await P.publications(await need(c), c.req.param('id')) }));

// Tools
app.post('/api/v1/seo-score', async (c) => {
  const b = await body(c);
  return c.json(scoreArticle({ markdown: String(b.markdown || '').slice(0, 400_000), keyword: b.keyword, title: b.title, meta_description: b.meta_description, slug: b.slug, target_words: b.target_words, terms: b.terms || [], site: b.site }));
});
app.post('/api/v1/research', async (c) => {
  await need(c);
  const b = await body(c);
  if (!b.keyword) throw new GwError('keyword is required');
  const r = await researchKeyword(String(b.keyword).slice(0, 160), { pages: Math.min(5, Number(b.pages) || 3) });
  delete r.excerpts;
  return c.json(r);
});
app.post('/api/v1/rewrite', async (c) => c.json(await X.rewrite(await need(c), await body(c)), 202));
app.post('/api/v1/ideas', async (c) => c.json(await X.ideas(await need(c), await body(c)), 202));
app.get('/api/v1/jobs/:id', async (c) => c.json(await getJob(await need(c), c.req.param('id'))));

// Brands
app.get('/api/v1/brands', async (c) => c.json({ brands: await B.listBrands(await need(c)) }));
app.post('/api/v1/brands', async (c) => c.json(await B.createBrand(await need(c), await body(c)), 201));
app.post('/api/v1/brands/import', async (c) => c.json(await B.importBrand(await need(c), await body(c)), 202));
app.get('/api/v1/brands/:id', async (c) => c.json(await B.getBrand(await need(c), c.req.param('id'))));
app.patch('/api/v1/brands/:id', async (c) => c.json(await B.updateBrand(await need(c), c.req.param('id'), await body(c))));
app.delete('/api/v1/brands/:id', async (c) => c.json(await B.deleteBrand(await need(c), c.req.param('id'))));
app.post('/api/v1/brands/:id/links/refresh', async (c) => c.json(await B.refreshLinks(await need(c), c.req.param('id'))));

// Integrations
app.get('/api/v1/integrations/providers', (c) => c.json({ providers: P.PROVIDERS, webhook_presets: Object.keys(P.WEBHOOK_PRESETS) }));
app.get('/api/v1/integrations', async (c) => c.json({ integrations: await P.listIntegrations(await need(c)) }));
app.post('/api/v1/integrations', async (c) => c.json(await P.addIntegration(await need(c), await body(c)), 201));
app.delete('/api/v1/integrations/:id', async (c) => c.json(await P.removeIntegration(await need(c), c.req.param('id'))));

// Chat
app.get('/api/v1/chats', async (c) => c.json({ chats: await X.listChats(await need(c)) }));
app.post('/api/v1/chats', async (c) => c.json(await X.createChat(await need(c), await body(c)), 201));
app.get('/api/v1/chats/:id', async (c) => c.json(await X.getChat(await need(c), c.req.param('id'))));
app.delete('/api/v1/chats/:id', async (c) => c.json(await X.deleteChat(await need(c), c.req.param('id'))));
app.post('/api/v1/chats/:id/messages', async (c) => c.json(await X.sendChat(await need(c), c.req.param('id'), await body(c)), 202));

/* ------------------------------------------------------------- MCP -- */
app.all('/mcp', async (c) => {
  const account = await who(c).catch(() => null);
  return handleMcp(c.req.raw, account);
});

app.notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ error: 'not found' }, 404) : c.text('not found', 404)));

export { TOOL_NAMES, keyFrom };
