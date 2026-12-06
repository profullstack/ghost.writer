/**
 * MCP server (stateless streamable HTTP at /mcp). Auth: Bearer gw_... account key.
 * Long work (articles, rewrites, ideas, brand import) returns an id to poll,
 * because a model takes longer than the gateway holds a request.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import * as A from './accounts.js';
import * as W from './writer.js';
import * as B from './brands.js';
import * as X from './assist.js';
import * as P from './publish.js';
import { getJob } from './jobs.js';
import { scoreArticle } from './seo.js';
import { researchKeyword } from './research.js';
import * as I from './images.js';
import { GwError } from './util.js';
import { SITE, VERSION } from './version.js';

const text = (v) => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] });

export const TOOL_NAMES = ['account', 'write_article', 'article_status', 'get_article', 'list_articles', 'update_article', 'export_article', 'seo_score', 'research_keyword', 'article_ideas', 'rewrite', 'job_status', 'list_brands', 'create_brand', 'import_brand', 'update_brand', 'list_integrations', 'publish_article', 'article_images'];

export function buildMcpServer(account) {
  const server = new McpServer({ name: 'ghost.writer', version: VERSION }, {
    instructions:
      'ghost.writer writes SEO articles: it researches what ranks for a keyword today, outlines, writes section by section, adds key takeaways, FAQ, sources and internal links, and scores the result. ' +
      'Typical loop: write_article (returns an id) -> poll article_status every 20-30 s until state is done (a long article takes several minutes) -> get_article -> optionally update_article, then publish_article to WordPress/Ghost/webhook or export_article. ' +
      'Brands (create_brand / import_brand) carry voice and internal links; pass brand_id to write_article. Charges are in words written; account shows the balance. ' +
      `Auth: Bearer gw_... account key (free trial key: POST ${SITE}api/v1/signup).`,
  });
  const run = (fn) => async (args) => {
    try {
      if (!account) throw new GwError(`this needs your account key as the Bearer token (get one at ${SITE}app or POST ${SITE}api/v1/signup)`, 401);
      return text(await fn(args));
    } catch (e) {
      if (e instanceof GwError) return fail(e.message);
      console.error('mcp tool error:', e);
      return fail('Something went wrong');
    }
  };
  const reg = (name, description, inputSchema, fn) => server.registerTool(name, { description, inputSchema }, run(fn));

  reg('account', 'Your word balance, recent charges and the word packs you can buy.', {}, async () => ({ account: account, ledger: await A.ledger(account.id, 15), packs: A.PACKS }));
  reg('write_article', 'Start writing an SEO article for a keyword. Returns the article id at once; poll article_status.', {
    keyword: z.string().describe('The search keyword or topic'),
    type: z.enum(W.TYPES.map((t) => t.id)).optional().describe('Article type (default blog)'),
    length: z.enum(W.LENGTHS.map((l) => l.id)).optional().describe('short ~800, medium ~1500, long ~2500, epic ~4000 words'),
    words: z.number().optional().describe('Exact target length in words (300-6000); overrides length'),
    tone: z.string().optional(),
    pov: z.enum(W.POVS.map((p) => p.id)).optional(),
    language: z.string().optional().describe('Language to write in (default English)'),
    audience: z.string().optional(),
    title: z.string().optional().describe('Use this title instead of generating one'),
    secondary: z.array(z.string()).optional().describe('Secondary keywords'),
    instructions: z.string().optional().describe('Extra instructions for the writer'),
    brand_id: z.string().optional(),
    faq: z.boolean().optional(), takeaways: z.boolean().optional(), sources: z.boolean().optional(), research: z.boolean().optional(), internal_links: z.boolean().optional(),
    images: z.number().int().min(0).max(3).optional().describe('Images drawn after the text: 0 none, 1 cover only, 2-3 cover + in-article (default 3). Free; a few minutes each on c0mpute.'),
    image_style: z.enum(Object.keys(I.STYLES)).optional().describe('Look of the images (default photo)'),
  }, async (args) => {
    const a = await W.createArticle(account, args);
    return { id: a.id, state: a.state, step: a.step, reserved_words: a.charged, poll: 'article_status' };
  });
  reg('article_status', 'Progress of an article being written.', { id: z.string() }, async ({ id }) => {
    const a = await W.getArticle(account, id);
    return { id: a.id, state: a.state, step: a.step, progress: a.progress, queue_position: a.queue_position, error: a.error, title: a.title, words: a.words, seo_score: a.seo?.score ?? null };
  });
  reg('get_article', 'A finished article: title, meta description, slug, Markdown, SEO checks.', { id: z.string() }, ({ id }) => W.getArticle(account, id));
  reg('list_articles', 'Your articles, newest first.', { q: z.string().optional(), limit: z.number().optional() }, (a) => W.listArticles(account, a));
  reg('update_article', 'Save edits to a finished article (title, meta_description, slug, markdown). Rescored; free.', {
    id: z.string(), title: z.string().optional(), meta_description: z.string().optional(), slug: z.string().optional(), markdown: z.string().optional(),
  }, ({ id, ...patch }) => W.updateArticle(account, id, patch));
  reg('export_article', 'An article as Markdown with front matter, or as a standalone HTML document.', { id: z.string(), format: z.enum(['md', 'html']).optional() }, async ({ id, format }) => {
    const a = await W.getArticle(account, id);
    return format === 'html' ? P.articleDocument(a) : P.articleMarkdown(a);
  });
  reg('seo_score', 'Score any Markdown article for on-page SEO (free, instant).', {
    markdown: z.string(), keyword: z.string(), title: z.string().optional(), meta_description: z.string().optional(), slug: z.string().optional(), target_words: z.number().optional(), site: z.string().optional(),
  }, async (a) => scoreArticle(a));
  reg('research_keyword', 'What ranks for a keyword now: results, competitor headings, shared terms, questions, median length (free).', { keyword: z.string(), pages: z.number().optional() }, async ({ keyword, pages }) => {
    const r = await researchKeyword(keyword, { pages: Math.min(5, pages || 3) });
    delete r.excerpts;
    return r;
  });
  reg('article_ideas', 'Article ideas (keywords with intent and type) for a topic or a website. Returns a job id; poll job_status.', { topic: z.string().optional(), url: z.string().optional(), count: z.number().optional() }, (a) => X.ideas(account, a));
  reg('rewrite', 'Rewrite a passage with an instruction. Returns a job id; poll job_status.', { text: z.string(), instruction: z.string().optional(), keyword: z.string().optional() }, (a) => X.rewrite(account, a));
  reg('job_status', 'Result of a rewrite, ideas or brand import job.', { id: z.string() }, ({ id }) => getJob(account, id));
  reg('list_brands', 'Your brands.', {}, () => B.listBrands(account));
  reg('create_brand', 'Create a brand: voice, audience, offers, and how much articles may mention it (none, light, heavy).', {
    name: z.string(), url: z.string().optional(), about: z.string().optional(), audience: z.string().optional(), voice: z.string().optional(), offers: z.string().optional(), mention: z.enum(['none', 'light', 'heavy']).optional(),
  }, (a) => B.createBrand(account, a));
  reg('import_brand', 'Draft a brand profile and internal links from a website. Returns a job id; the result is a profile to pass to create_brand.', { url: z.string() }, (a) => B.importBrand(account, a));
  reg('update_brand', 'Edit a brand.', {
    id: z.string(), name: z.string().optional(), url: z.string().optional(), about: z.string().optional(), audience: z.string().optional(), voice: z.string().optional(), offers: z.string().optional(), mention: z.enum(['none', 'light', 'heavy']).optional(),
  }, ({ id, ...p }) => B.updateBrand(account, id, p));
  reg('list_integrations', 'Your publishing targets (bl0ggers, WordPress, Ghost, DEV, Hashnode, Micropub, webhooks). bl0ggers is connected by signing in on the Publishing page of the web app.', {}, () => P.listIntegrations(account));
  reg('article_images', 'Images of an article (cover + in-article, with public URLs once drawn). action "add" draws a new set (count 1-3, style), "redraw" re-renders one image_id, optionally with a new scene description. Drawing takes a few minutes; call again with no action to check.', {
    id: z.string(), action: z.enum(['list', 'add', 'redraw']).optional(), count: z.number().int().min(1).max(3).optional(),
    style: z.enum(Object.keys(I.STYLES)).optional(), image_id: z.string().optional(), scene: z.string().optional(),
  }, async ({ id, action = 'list', count, style, image_id: imageId, scene }) => {
    if (action === 'add') return I.addImages(account, id, { count, style });
    if (action === 'redraw') return I.retryImage(account, id, imageId || '', { scene });
    const a = await W.getArticle(account, id);
    return { images: a.images, featured_image: a.featured_image };
  });
  reg('publish_article', 'Send a finished article to a publishing target as a draft (default) or published.', { id: z.string(), integration_id: z.string(), status: z.enum(['draft', 'publish']).optional() }, ({ id, ...o }) => P.publishArticle(account, id, o));
  return server;
}

export async function handleMcp(request, account) {
  const server = buildMcpServer(account);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    server.close().catch(() => {});
  }
}
