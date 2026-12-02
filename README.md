# ghost.writer

An AI ghostwriter for SEO articles, at **https://ghost.writer.pit.world** (Moshpit name `ghost.writer`).

Give it a keyword. It reads what ranks for it today, plans a better article, writes it section by section in a brand's voice with cited sources, key takeaways, FAQ and internal links, scores the on-page SEO, and publishes to bl0ggers, WordPress, Ghost, DEV, Hashnode, Micro.blog/Micropub or a webhook. Pay as you go in words (CoinPay); no subscription.

## Features

- **Research**: live results from pit.world search (no paid search API), the top pages' headings and length, terms they share, questions people ask.
- **Writer**: 8 article types (blog, listicle, how-to, comparison, review, roundup, explainer, local), length 300-6000 words, tone, point of view, language, audience, secondary keywords, custom instructions. Outline, then each section on its own (3 at a time), intro, key takeaways, FAQ, sources.
- **Brands**: import from a website (AI drafts about / audience / voice / offers; sitemap gives internal-link targets), mention level none / light / heavy.
- **Editor**: Markdown editor, AI rewrite of a selection, deterministic SEO score (15+ checks), research view.
- **Ideas**: long-tail keyword ideas with intent and type for a topic or a site.
- **Chat**: writing assistant with optional live search.
- **Publishing**: bl0ggers (OAuth 2.1: dynamic client registration, PKCE S256, rotating refresh tokens; posts via its MCP `create_post` with `external_id` so re-publishing updates), DEV (API key), Hashnode (PAT, GraphQL), Micropub / Micro.blog (app token), WordPress (application password), Ghost (Admin API key, HS256 JWT), signed webhooks (presets for Zapier, Make, n8n, Pipedream), Markdown / HTML export. Credentials encrypted at rest (AES-256-GCM).
- **Billing**: one balance in words. Jobs reserve, then settle to the words actually written; failures refund everything. Ledger with unique (reason, ref) so retries and duplicate webhooks never double count. Free trial words, CoinPay checkout packs, signed webhook + return-page settlement.
- **Surfaces**: web app (PWA), REST API `/api/v1`, MCP `/mcp` (18 tools), CLI + terminal UI `ghostwriter` (installed from `/install.sh`), `llms.txt`.
- **Sign-in**: anonymous trial key in the browser, Sign in with CoinPay (OAuth 2.1 + PKCE, bound by `sub`), device login for the CLI.

## Stack

Node 24 + Hono, Postgres 18 (pg_trgm) in the same container. Runs on **c0mpute Apps**: 3 replicas, `/data` (PGDATA + key file) snapshotted every 30 s to standby holders and restored on failover. AI via `@profullstack/ai-providers`: c0mpute (Infernet peer GPUs) first, Claude Haiku as fallback.

## Develop

```sh
npm install
npm test                                   # unit tests
docker build -t ghost-writer . && docker run --rm -v "$PWD/test:/app/test:ro" ghost-writer sh test/run-e2e.sh   # + e2e on real Postgres
```

## Deploy

From the machine that holds the app's secrets (vienna):

```sh
c0mpute apps secrets set ghost-writer C0MPUTE_API_KEY=... ANTHROPIC_API_KEY=... COINPAY_API_KEY=... COINPAY_WEBHOOK_SECRET=... \
  COINPAY_BUSINESS_ID=... COINPAY_API_URL=... COINPAY_OAUTH_CLIENT_ID=... COINPAY_OAUTH_CLIENT_SECRET=... SECRETS_KEY=...
sh deploy/deploy.sh
moshcode name c0mpute ghost.writing <app-id>     # ghost.writer is an alias of ghost.writing
```

Secrets live in the logicsrc vault `profullstack/ghost-writer--prod`.

## Env

| Name | Default | |
|---|---|---|
| `SITE_URL` | https://ghost.writer.pit.world/ | |
| `DATABASE_URL` | postgres://ghost@127.0.0.1:5432/ghost | |
| `FREE_WORDS` | 3000 | trial words per new account |
| `C0MPUTE_MODELS` | eriktonon/qwen3.8-uncensored:9b,qwen3:4b,qwen2.5:7b | |
| `C0MPUTE_TIMEOUT_MS` | 150000 | then the Claude fallback |
| `MAX_RUNNING_ARTICLES` / `MAX_RUNNING_PER_ACCOUNT` | 4 / 2 | writer queue |
| `SECTION_CONCURRENCY` | 3 | |
| `SEARCH_URL` | https://pit.world/api/search | |

MIT. Clean-room: written from a functional description of the category; no code, copy or assets from any other product.
