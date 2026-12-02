import { footerHtml } from '@profullstack/footer';
import { FREE_WORDS, PACKS } from './accounts.js';
import { LENGTHS, POVS, TONES, TYPES } from './writer.js';
import { TOOL_NAMES } from './mcp.js';
import { esc } from './util.js';
import { ASSET_V, HOST, NAME, SITE, VERSION } from './version.js';

let pitFooter = { html: '', at: 0 };
/** The pit.world network footer (Moshpit names and *.pit.world only). Cached 1 h; never blocks a page. */
async function pitWorldFooter() {
  if (Date.now() - pitFooter.at < 3600_000) return pitFooter.html;
  try {
    const r = await fetch(`https://pit.world/snippets/footer.html?site=${encodeURIComponent(HOST)}`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) pitFooter = { html: await r.text(), at: Date.now() };
    else pitFooter.at = Date.now() - 3000_000;
  } catch {
    pitFooter.at = Date.now() - 3000_000;
  }
  return pitFooter.html;
}

let ringFooter = { html: '', at: 0 };
/** Site links + the Profullstack webring row (server-rendered so the ring verifier sees it). */
async function siteFooter() {
  if (Date.now() - ringFooter.at < 900_000 && ringFooter.html) return ringFooter.html;
  try {
    const html = await footerHtml({
      site: SITE, name: NAME, since: 2026,
      links: [
        { label: 'Pricing', href: '/pricing' },
        { label: 'Docs', href: '/docs' },
        { label: 'MCP', href: '/docs#mcp' },
        { label: 'llms.txt', href: '/llms.txt' },
      ],
    });
    ringFooter = { html, at: Date.now() };
  } catch {
    ringFooter = { html: '<footer class="site"><p>ghost.writer · <a href="/docs">Docs</a> · <a href="/llms.txt">llms.txt</a></p></footer>', at: Date.now() - 600_000 };
  }
  return ringFooter.html;
}

const LOGO = `<svg viewBox="0 0 32 32" width="28" height="28" aria-hidden="true"><path d="M16 3c-6 0-10 4.6-10 10.5V27l3-2.2 2.6 2.2 2.4-2.2 2 2.2 2-2.2 2.4 2.2 2.6-2.2 3 2.2V13.5C26 7.6 22 3 16 3z" fill="currentColor" opacity=".92"/><circle cx="12.3" cy="13.5" r="1.8" fill="#0d0b16"/><circle cx="19.7" cy="13.5" r="1.8" fill="#0d0b16"/><path d="M24.5 4.5l3 3-9 9-3.6.6.6-3.6z" fill="#7cf5c9" stroke="#0d0b16" stroke-width="1"/></svg>`;

function head(title, desc, { canonical = '', noindex = false } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(desc)}">
${canonical ? `<link rel="canonical" href="${SITE}${canonical}">` : ''}${noindex ? '<meta name="robots" content="noindex">' : ''}
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:type" content="website"><meta property="og:url" content="${SITE}${canonical}">
<meta name="theme-color" content="#0d0b16"><link rel="icon" href="/static/icon.svg" type="image/svg+xml"><link rel="manifest" href="/manifest.webmanifest">
<link rel="stylesheet" href="/static/site.css?v=${ASSET_V}"></head>`;
}

function nav(active = '') {
  const a = (href, label) => `<a href="${href}"${active === href ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<header class="top"><a class="brand" href="/">${LOGO}<span>ghost<b>.writer</b></span></a>
<nav>${a('/pricing', 'Pricing')}${a('/docs', 'Docs')}<a class="btn small primary" href="/app">Open the app</a></nav></header>`;
}

async function foot() {
  const [ring, pit] = await Promise.all([siteFooter(), pitWorldFooter()]);
  return `${ring}${pit}`;
}

const fmt = (n) => Number(n).toLocaleString('en-US');
const perK = (p) => ((p.cents / 100) / (p.words / 1000)).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');

function packCards() {
  return PACKS.map((p, i) => `<div class="pack${i === 1 ? ' featured' : ''}"><h3>${esc(p.label)}</h3><p class="price">$${(p.cents / 100).toFixed(0)}</p>
<p><b>${fmt(p.words)}</b> words</p><p class="mute">${esc(p.blurb)} · $${perK(p)} per 1,000 words</p></div>`).join('');
}

export async function homePage({ signedIn }) {
  const title = 'ghost.writer: AI SEO article writer that researches before it writes';
  const desc = 'Write long-form SEO articles from a keyword: live research of what ranks today, outlines, section-by-section drafts, FAQ, sources, internal links and an SEO score. Publish to bl0ggers, WordPress, Ghost, DEV, Hashnode, Micro.blog or a webhook. Pay per word, no subscription.';
  return `${head(title, desc, { canonical: '' })}<body>${nav()}
<main>
<section class="hero">
  <p class="eyebrow">AI ghostwriter for SEO</p>
  <h1>Articles that rank,<br>written by a ghost.</h1>
  <p class="lede">Give it a keyword. ghost.writer reads what ranks for it right now, plans a better article, writes it section by section in your brand's voice, links your own pages, and scores it before you publish to bl0ggers, WordPress, Ghost, DEV, Hashnode or Micro.blog.</p>
  <form class="quick" action="/app" method="get">
    <input name="keyword" placeholder="best standing desk for a small office" aria-label="Keyword" required>
    <button class="btn primary">Write it</button>
  </form>
  <p class="mute small">${fmt(FREE_WORDS())} free words to start${signedIn ? '' : ', no sign-up'}. Then pay as you go from $5. Words never expire.</p>
</section>

<section class="steps">
  <div><span>1</span><h3>Research</h3><p>Live search results for your keyword, the headings and length of the pages that rank, the terms they all cover, and the questions people ask.</p></div>
  <div><span>2</span><h3>Outline</h3><p>A title, meta description and section plan built to beat those pages, for the article type you pick: guide, listicle, how-to, comparison, review, roundup, explainer, local.</p></div>
  <div><span>3</span><h3>Write</h3><p>Each section written on its own with the facts it needs, cited as links, in your tone, point of view and language. Key takeaways, FAQ and sources included.</p></div>
  <div><span>4</span><h3>Score and publish</h3><p>An on-page SEO score with what to fix, an editor with AI rewrite, then one click to bl0ggers, WordPress, Ghost, DEV, Hashnode, Micro.blog, a webhook (Zapier, Make, n8n, Pipedream), Markdown or HTML.</p></div>
</section>

<section class="features">
  <h2>Everything a content team needs, nothing it pays for monthly</h2>
  <div class="grid">
    <article><h3>Brand voice</h3><p>Import a brand from its website: what it does, who it serves, how it talks, what it sells. Choose how often articles mention it, from never to often.</p></article>
    <article><h3>Internal links</h3><p>ghost.writer reads your sitemap and links the pages that fit each section, with natural anchor text.</p></article>
    <article><h3>Real sources, no made-up numbers</h3><p>Facts come from pages it actually read and are linked. The writer is told never to invent statistics, prices or quotes.</p></article>
    <article><h3>SEO score</h3><p>${15} checks: keyword placement, length against the competition, structure, readability, links, and coverage of the terms ranking pages share.</p></article>
    <article><h3>Article ideas</h3><p>Point it at a topic or a website and get long-tail keywords with intent and the best article type for each.</p></article>
    <article><h3>Writing chat</h3><p>A chat for briefs, titles, intros and rewrites, with live search results when you want them.</p></article>
    <article><h3>API, MCP, CLI</h3><p>Every feature is an API call, an MCP tool for your AI agent, and a <code>ghostwriter</code> command with a terminal UI.</p></article>
    <article><h3>Runs on c0mpute</h3><p>Open models on the c0mpute peer network write your articles; the app and its Postgres run replicated across c0mpute nodes. That is why a word costs a fraction of a cent.</p></article>
  </div>
</section>

<section class="pricing-teaser">
  <h2>Pay for words, not seats</h2>
  <p class="lede">No subscription. Buy words when you need them with CoinPay; they never expire. A 2,000-word article uses about 2,000 words. Failed or unused words are refunded automatically.</p>
  <div class="packs">${packCards()}</div>
  <p><a href="/pricing">How pricing works</a></p>
</section>

<section class="faq">
  <h2>Questions</h2>
  <details><summary>Is the writing original?</summary><p>Yes. Every article is written fresh for your keyword and settings. Competitor pages are read for structure and facts, never copied, and facts that come from them are cited.</p></details>
  <details><summary>Which AI writes the articles?</summary><p>Open models served by the c0mpute peer network first. If c0mpute cannot answer in time, a hosted model is used as a fallback so your article still gets written.</p></details>
  <details><summary>Can it write in other languages?</summary><p>Yes: set the language on each article (Spanish, German, French, Portuguese, Japanese and more).</p></details>
  <details><summary>How do I publish?</summary><p>Sign in to bl0ggers with OAuth (no key to paste). Connect WordPress with an application password, Ghost with an Admin API key, DEV and Hashnode with an API token, Micro.blog or any Micropub site with an app token, or anything else (Zapier, Make, n8n, Pipedream, your own CMS) with a signed webhook. Or export Markdown and HTML.</p></details>
  <details><summary>Do I need an account?</summary><p>No: the free words come with a private key stored in your browser. Sign in with CoinPay to use the same account on other devices and the CLI.</p></details>
</section>
</main>
${await foot()}</body></html>`;
}

export async function pricingPage() {
  const desc = 'ghost.writer pricing: pay as you go in words, from $5 for 50,000 words. No subscription, words never expire, failed jobs are refunded.';
  return `${head('Pricing · ghost.writer', desc, { canonical: 'pricing' })}<body>${nav('/pricing')}<main>
<h1>Pricing</h1>
<p class="lede">One balance in words for everything: articles, rewrites, chat, ideas and brand imports. Start with ${fmt(FREE_WORDS())} free words.</p>
<div class="packs">${packCards()}</div>
<h2>How words are counted</h2>
<ul>
<li>An article reserves its target length plus a little room when it starts, then you are charged the words actually written. The rest goes back to your balance the moment it finishes.</li>
<li>If anything fails, every reserved word is refunded.</li>
<li>Rewrites and chat replies count the words in the answer. Research, the SEO score, editing, exports and publishing are free.</li>
<li>Payment is by CoinPay (crypto or card where available). Words never expire.</li>
</ul>
<p><a class="btn primary" href="/app#account">Get words</a></p>
</main>${await foot()}</body></html>`;
}

export async function docsPage() {
  const desc = 'ghost.writer API, MCP server and CLI: write SEO articles, research keywords, score articles and publish from code or an AI agent.';
  const ex = (s) => `<pre><code>${esc(s)}</code></pre>`;
  return `${head('Docs · ghost.writer API, MCP and CLI', desc, { canonical: 'docs' })}<body>${nav('/docs')}<main class="docs">
<h1>API, MCP and CLI</h1>
<p class="lede">Everything in the app is available over HTTP, as MCP tools and from the terminal. Auth is one account key, <code>gw_…</code>, sent as <code>Authorization: Bearer</code>.</p>
<h2 id="keys">Get a key</h2>
<p>In the app: Account → API keys. Or make a free trial account from code:</p>
${ex(`curl -s -X POST ${SITE}api/v1/signup -H 'content-type: application/json' -d '{"cookie":false}'`)}
<h2 id="articles">Write an article</h2>
${ex(`curl -s -X POST ${SITE}api/v1/articles \\
  -H "authorization: Bearer $GW_KEY" -H 'content-type: application/json' \\
  -d '{"keyword":"how to descale an espresso machine","type":"howto","length":"medium","tone":"friendly","language":"English"}'`)}
<p>It answers at once with the article and <code>state: "queued"</code>. Poll <code>GET /api/v1/articles/:id</code> until <code>state</code> is <code>done</code> (or <code>failed</code>, which refunds every word). <code>step</code> and <code>progress</code> say what it is doing. A medium article takes a few minutes.</p>
<table><thead><tr><th>Field</th><th>Values</th></tr></thead><tbody>
<tr><td><code>keyword</code></td><td>required</td></tr>
<tr><td><code>type</code></td><td>${TYPES.map((t) => `<code>${t.id}</code>`).join(' ')}</td></tr>
<tr><td><code>length</code> / <code>words</code></td><td>${LENGTHS.map((l) => `<code>${l.id}</code> ~${fmt(l.words)}`).join(', ')}; or <code>words</code> 300-6000</td></tr>
<tr><td><code>tone</code></td><td>${TONES.map((t) => `<code>${t}</code>`).join(' ')} or your own</td></tr>
<tr><td><code>pov</code></td><td>${POVS.map((p) => `<code>${p.id}</code>`).join(' ')}</td></tr>
<tr><td><code>language</code>, <code>audience</code>, <code>title</code>, <code>instructions</code></td><td>free text</td></tr>
<tr><td><code>secondary</code></td><td>array of secondary keywords</td></tr>
<tr><td><code>brand_id</code></td><td>write for a brand (voice, offers, internal links)</td></tr>
<tr><td><code>faq</code>, <code>takeaways</code>, <code>sources</code>, <code>research</code>, <code>internal_links</code></td><td>booleans, all on by default</td></tr>
</tbody></table>
<h2 id="endpoints">Endpoints</h2>
<table><tbody>
<tr><td><code>GET /api/v1/me</code></td><td>balance, keys, recent charges, packs</td></tr>
<tr><td><code>GET /api/v1/articles</code> · <code>POST</code> · <code>GET/PATCH/DELETE /:id</code></td><td>articles; PATCH title, meta_description, slug, markdown (rescored, free)</td></tr>
<tr><td><code>GET /api/v1/articles/:id/export?format=md|html|json</code></td><td>download</td></tr>
<tr><td><code>POST /api/v1/articles/:id/publish</code></td><td><code>{"integration_id":"…","status":"draft|publish"}</code></td></tr>
<tr><td><code>POST /api/v1/research</code></td><td><code>{"keyword":"…"}</code> what ranks, headings, shared terms, questions (free)</td></tr>
<tr><td><code>POST /api/v1/seo-score</code></td><td>score any Markdown (free, no key needed)</td></tr>
<tr><td><code>POST /api/v1/ideas</code> · <code>/rewrite</code></td><td>jobs: poll <code>GET /api/v1/jobs/:id</code></td></tr>
<tr><td><code>/api/v1/brands</code> · <code>POST /brands/import</code></td><td>brand profiles; import drafts one from a URL (job)</td></tr>
<tr><td><code>/api/v1/integrations</code></td><td>WordPress <code>{kind,site,username,app_password}</code>, Ghost <code>{kind,site,admin_key}</code>, DEV <code>{kind,api_key}</code>, Hashnode <code>{kind,site,token}</code>, Micropub <code>{kind,url,token}</code>, webhook <code>{kind,url,preset?}</code> (preset: custom, zapier, make, n8n, pipedream). bl0ggers signs in with OAuth at <code>/integrations/bl0ggers/start</code>. <code>GET /api/v1/integrations/providers</code> lists them all.</td></tr>
<tr><td><code>/api/v1/chats</code> · <code>POST /chats/:id/messages</code></td><td><code>{"content":"…","research":true}</code> (job)</td></tr>
<tr><td><code>POST /api/v1/topup</code></td><td><code>{"pack":"${PACKS.map((p) => p.id).join('|')}"}</code> → CoinPay checkout URL</td></tr>
</tbody></table>
<h2 id="webhooks">Webhook publishing</h2>
<p>A webhook integration receives <code>POST</code> JSON (<code>title, slug, meta_description, keyword, markdown, html, words, seo_score</code>) with header <code>x-ghostwriter-signature: t=&lt;unix&gt;,v1=&lt;hex&gt;</code>, where <code>v1 = HMAC-SHA256(secret, t + "." + body)</code>. Answer with JSON <code>{"url":"…"}</code> to link the published page.</p>
<h2 id="mcp">MCP</h2>
<p>Streamable HTTP at <code>${SITE}mcp</code> with your key as the Bearer token. Tools: ${TOOL_NAMES.map((t) => `<code>${t}</code>`).join(' ')}.</p>
${ex(`claude mcp add --transport http ghost-writer ${SITE}mcp --header "Authorization: Bearer $GW_KEY"`)}
<h2 id="cli">CLI and terminal UI</h2>
${ex(`curl -fsSL ${SITE}install.sh | sh
ghostwriter login            # device sign-in in your browser
ghostwriter                  # terminal UI
ghostwriter write "best trail running shoes" --type roundup --length long
ghostwriter ls
ghostwriter get <id> > article.md
ghostwriter publish <id> --to <integration-id> --status draft
ghostwriter balance`)}
<p class="mute">v${esc(VERSION)} · <a href="/llms.txt">llms.txt</a></p>
</main>${await foot()}</body></html>`;
}

export async function appPage({ oauth, topups }) {
  return `${head('ghost.writer', 'Your ghost.writer workspace.', { noindex: true })}<body class="app">
<header class="top"><a class="brand" href="/">${LOGO}<span>ghost<b>.writer</b></span></a>
<nav id="tabs"><a href="#write">Write</a><a href="#articles">Articles</a><a href="#ideas">Ideas</a><a href="#chat">Chat</a><a href="#brands">Brands</a><a href="#publish">Publishing</a><a href="#account" id="bal">Account</a></nav></header>
<main id="view"><p class="mute">Loading…</p></main>
<div id="toast" role="status" aria-live="polite"></div>
<script>window.GW=${JSON.stringify({ oauth, topups, types: TYPES, lengths: LENGTHS, tones: TONES, povs: POVS, packs: PACKS, freeWords: FREE_WORDS(), site: SITE })};</script>
<script type="module" src="/static/app.js?v=${ASSET_V}"></script>
</body></html>`;
}

export function llmsTxt() {
  return `# ghost.writer

> An AI ghostwriter for SEO articles. Give it a keyword: it researches what ranks today (live search, competitor headings, shared terms, questions), outlines, writes section by section in a brand's voice with cited sources, FAQ, key takeaways and internal links, scores on-page SEO, and publishes to bl0ggers (OAuth), WordPress, Ghost, DEV, Hashnode, Micropub or a webhook. Pay as you go in words via CoinPay. Runs on c0mpute.

- Site: ${SITE}
- Docs (API, MCP, CLI): ${SITE}docs
- MCP (streamable HTTP, Bearer gw_ key): ${SITE}mcp
- Free trial key: POST ${SITE}api/v1/signup
- Write: POST ${SITE}api/v1/articles {"keyword":"...","type":"blog","length":"medium"} then poll GET /api/v1/articles/:id
- Free tools: POST /api/v1/seo-score, POST /api/v1/research
- Pricing: ${SITE}pricing (${PACKS.map((p) => `$${p.cents / 100} = ${fmt(p.words)} words`).join(', ')})
`;
}
