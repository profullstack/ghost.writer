// End to end against a real Postgres (DATABASE_URL), with the model, search and CoinPay stubbed.
// Run in the app image: sh test/run-e2e.sh
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';

const skip = !process.env.DATABASE_URL;
process.env.SECRETS_KEY = 'e2e';
process.env.COINPAY_API_KEY = 'cp_test';
process.env.COINPAY_WEBHOOK_SECRET = 'whsec_test';
process.env.FREE_WORDS = '20000';

let app, db, ai, research, net, accounts, signWebhook;
let hook, hookUrl;
const got = [];
const rendered = [];

before(async () => {
  if (skip) return;
  ({ app } = await import('../src/app.js'));
  db = await import('../src/db.js');
  ai = await import('../src/ai.js');
  research = await import('../src/research.js');
  net = await import('../src/net.js');
  accounts = await import('../src/accounts.js');
  ({ signWebhook } = await import('@profullstack/coinpay-onboard'));
  await db.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  net.setAllowPrivate(true);
  research.setSearch(async (q) => [
    { url: 'https://example.com/a', title: `Guide to ${q}`, description: 'citric acid limescale boiler', host: 'example.com' },
    { url: 'https://example.org/b', title: `How to ${q}`, description: 'limescale boiler water hardness', host: 'example.org' },
  ]);
  ai.setAi(async ({ user, messages }) => {
    const u = user || messages?.at(-1)?.content || '';
    if (u.includes('one featured image for the whole article')) {
      return { text: '{"featured":{"scene":"A steaming espresso machine on a marble counter, citric acid sachet beside it","alt":"Espresso machine ready for descaling"},"sections":[{"scene":"Close-up of limescale inside a boiler","alt":"Limescale in a boiler"},{"scene":"Water hardness test strips next to a kettle","alt":"Testing water hardness"}]}', provider: 'stub', model: 'stub-1' };
    }
    if (u.includes('Plan an article')) {
      return { text: '<think>planning</think>```json\n{"title":"How to Descale an Espresso Machine Safely","meta_description":"Learn how to descale an espresso machine with citric acid, how often to do it, and which mistakes damage the boiler. Clear steps for home baristas.","sections":[{"heading":"Why descaling matters","points":["limescale"]},{"heading":"How to descale an espresso machine","points":["steps"]},{"heading":"How often to descale","points":["water hardness"]}],"faq":["Can I use vinegar?","Does descaling void the warranty?"]}\n```', provider: 'stub', model: 'stub-1' };
    }
    if (u.includes('key takeaways')) return { text: '- Descale every 1-3 months.\n- Use citric acid.\n- Rinse twice.', provider: 'stub', model: 'stub-1' };
    if (u.includes('FAQ questions')) return { text: '### Can I use vinegar?\nIt can leave a taste and harm seals.\n\n### Does descaling void the warranty?\nNo, skipping it can.', provider: 'stub', model: 'stub-1' };
    if (u.includes('Write the introduction')) return { text: 'Knowing how to descale an espresso machine keeps your coffee tasting right and your boiler alive. Here is the safe way.', provider: 'stub', model: 'stub-1' };
    if (u.includes('Rewrite the passage')) return { text: 'A tighter passage.', provider: 'stub', model: 'stub-1' };
    if (u.includes('brand strategist') || u.includes('Website:')) return { text: '{"name":"Acme Coffee","about":"Coffee gear shop.","audience":"home baristas","voice":"warm, plain","offers":"grinders, kettles"}', provider: 'stub', model: 'stub-1' };
    if (u.includes('Write ONLY section')) return { text: '## Repeated heading\nLimescale builds up in the boiler when hard water heats. Citric acid dissolves it. [Water guide](https://example.com/a)\n\n- Empty the tank\n- Mix the descaler\n- Run it through', provider: 'stub', model: 'stub-1' };
    return { text: 'Here are some title ideas: 1. Descale like a pro.', provider: 'stub', model: 'stub-1' };
  });
  const images = await import('../src/images.js');
  images.setRender(async (req) => {
    rendered.push(req);
    // A real (tiny) PNG: signature + IHDR, padded past the empty-image guard.
    return { bytes: Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(2000)]), mime: 'image/png', provider: 'stub' };
  });
  accounts.setCoinPay({
    createCheckoutSession: async () => ({ id: 'cs_test_1', url: 'https://coinpayportal.com/checkout/cs_test_1' }),
    checkoutSession: async () => ({ id: 'cs_test_1', status: 'pending' }),
  });
  hook = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      got.push({ headers: req.headers, body: b });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ url: 'https://cms.example/p/1' }));
    });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  hookUrl = `http://127.0.0.1:${hook.address().port}/hook`;
});

after(async () => {
  if (skip) return;
  hook.close();
  await db.pool.end();
});

const call = async (method, path, { key, body } = {}) => {
  const r = await app.request(path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}), 'x-forwarded-for': '203.0.113.7' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text, headers: r.headers };
};

const until = async (fn, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
};

test('the whole flow', { skip }, async () => {
  // pages
  assert.equal((await call('GET', '/health')).json.ok, true);
  const home = await call('GET', '/');
  assert.equal(home.status, 200);
  assert.ok(home.text.includes('Articles that rank'));
  assert.equal((await call('GET', '/app')).status, 200);
  assert.ok((await call('GET', '/llms.txt')).text.includes('ghost.writer'));
  assert.equal((await call('GET', '/api/v1/me')).status, 401);

  // signup
  const su = await call('POST', '/api/v1/signup', { body: { cookie: false } });
  assert.equal(su.status, 201);
  const key = su.json.key;
  assert.match(key, /^gw_/);
  let me = await call('GET', '/api/v1/me', { key });
  assert.equal(Number(me.json.account.words), 20000);

  // brand import (job) then save
  const site = createServer((req, res) => {
    if (req.url === '/sitemap.xml') {
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end('<urlset><url><loc>https://acme.example/espresso-machine-cleaning</loc></url><url><loc>https://acme.example/grinders</loc></url></urlset>');
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Acme Coffee</title><h1>Coffee gear</h1><p>We sell grinders.</p>');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const imp = await call('POST', '/api/v1/brands/import', { key, body: { url: `http://127.0.0.1:${site.address().port}` } });
  assert.equal(imp.status, 202);
  const job = await until(async () => { const j = (await call('GET', `/api/v1/jobs/${imp.json.job}`, { key })).json; return j.state !== 'working' && j; });
  site.close();
  assert.equal(job.state, 'done', job.error);
  assert.equal(job.result.name, 'Acme Coffee');
  assert.equal(job.result.links.length, 2);
  const brand = (await call('POST', '/api/v1/brands', { key, body: { ...job.result, url: 'https://acme.example' } })).json;
  assert.equal(brand.links.length, 2);

  // article
  const before = Number((await call('GET', '/api/v1/me', { key })).json.account.words);
  const cr = await call('POST', '/api/v1/articles', { key, body: { keyword: 'descale an espresso machine', type: 'howto', length: 'short', brand_id: brand.id } });
  assert.equal(cr.status, 201, cr.text);
  const id = cr.json.id;
  assert.equal(Number(cr.json.charged), Math.round(800 * 1.25 + 150));
  const art = await until(async () => { const a = (await call('GET', `/api/v1/articles/${id}?research=1`, { key })).json; return ['done', 'failed'].includes(a.state) && a; });
  assert.equal(art.state, 'done', art.error);
  assert.equal(art.title, 'How to Descale an Espresso Machine Safely');
  assert.ok(art.markdown.includes('## Key takeaways'));
  assert.ok(art.markdown.includes('## How often to descale'));
  assert.ok(art.markdown.includes('## Frequently asked questions'));

  // images: planned by the model, drawn (stub renderer), stored, served, placed under their H2
  const imgs = await until(async () => {
    const r = (await call('GET', `/api/v1/articles/${id}/images`, { key })).json;
    return r.images.length && r.images.every((i) => i.state === 'done' || i.state === 'failed') && r;
  });
  assert.equal(imgs.images.length, 3);
  assert.ok(imgs.images.every((i) => i.state === 'done'), JSON.stringify(imgs.images));
  assert.equal(imgs.images[0].role, 'featured');
  assert.ok(imgs.featured_image.url.startsWith('https://ghost.writer.pit.world/img/'));
  assert.ok(rendered[0].prompt.startsWith('A steaming espresso machine on a marble counter'), rendered[0].prompt);
  assert.ok(rendered[0].prompt.includes('no text'));
  const file = new URL(imgs.featured_image.url).pathname;
  const served = await app.request(file);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'image/png');
  assert.equal((await app.request('/img/nope.png')).status, 404);
  const withImgs = (await call('GET', `/api/v1/articles/${id}`, { key })).json;
  const inline = imgs.images.filter((i) => i.role === 'section');
  for (const i of inline) assert.ok(withImgs.markdown.includes(`## ${i.heading}\n\n![`) && withImgs.markdown.includes(i.url), i.heading);
  // redraw one: the old URL leaves the text, the new one goes under the same heading
  const rd = await call('POST', `/api/v1/articles/${id}/images/${inline[0].id}/retry`, { key, body: {} });
  assert.equal(rd.status, 202, rd.text);
  const redrawn = await until(async () => {
    const r = (await call('GET', `/api/v1/articles/${id}/images`, { key })).json;
    return r.images.every((i) => i.state === 'done') && r.images.some((i) => i.id === rd.json.id) && r;
  });
  assert.equal(redrawn.images.length, 3);
  const md2 = (await call('GET', `/api/v1/articles/${id}`, { key })).json.markdown;
  assert.ok(!md2.includes(inline[0].url));
  assert.ok(md2.includes(redrawn.images.find((i) => i.id === rd.json.id).url));
  assert.ok(art.markdown.includes('## Sources'));
  assert.ok(!art.markdown.includes('Repeated heading'));
  assert.ok(art.research.results.length === 2);
  assert.ok(art.seo.score > 0);
  assert.equal(Number(art.charged), art.words);
  const afterWords = Number((await call('GET', '/api/v1/me', { key })).json.account.words);
  assert.equal(before - afterWords, art.words, 'charged exactly the words written');

  // list, edit, export
  assert.equal((await call('GET', '/api/v1/articles', { key })).json.articles.length, 1);
  const ed = await call('PATCH', `/api/v1/articles/${id}`, { key, body: { title: 'Descale an Espresso Machine: The Safe Way' } });
  assert.equal(ed.json.title, 'Descale an Espresso Machine: The Safe Way');
  const md = await call('GET', `/api/v1/articles/${id}/export?format=md`, { key });
  assert.ok(md.text.startsWith('---\ntitle:'));
  const html = await call('GET', `/api/v1/articles/${id}?html=1`, { key });
  assert.ok(html.json.html.includes('<h2'));

  // webhook publishing, signed
  const integ = await call('POST', '/api/v1/integrations', { key, body: { kind: 'webhook', url: hookUrl, name: 'test cms' } });
  assert.equal(integ.status, 201, integ.text);
  const pub = await call('POST', `/api/v1/articles/${id}/publish`, { key, body: { integration_id: integ.json.id, status: 'draft' } });
  assert.equal(pub.status, 200, pub.text);
  assert.equal(pub.json.remote_url, 'https://cms.example/p/1');
  const sent = got.at(-1);
  const [, t, v1] = /t=(\d+),v1=([0-9a-f]+)/.exec(sent.headers['x-ghostwriter-signature']);
  assert.equal(v1, createHmac('sha256', integ.json.signing_secret).update(`${t}.${sent.body}`).digest('hex'));
  assert.equal(JSON.parse(sent.body).slug, art.slug);
  assert.ok(JSON.parse(sent.body).featured_image.url.includes('/img/'));
  assert.equal(JSON.parse(sent.body).images.length, 3);

  // webhook presets check the host
  const zap = await call('POST', '/api/v1/integrations', { key, body: { kind: 'webhook', preset: 'zapier', url: hookUrl } });
  assert.equal(zap.status, 400, zap.text);
  assert.ok((await call('GET', '/api/v1/integrations/providers')).json.providers.some((p) => p.kind === 'bl0ggers' && p.auth === 'oauth'));
  assert.equal((await call('POST', '/api/v1/integrations', { key, body: { kind: 'bl0ggers' } })).status, 400);

  // bl0ggers: OAuth (register, authorize, code + PKCE, refresh) then MCP create_post
  const blg = await import('../src/bl0ggers.js');
  const seen = [];
  let tokenN = 0;
  blg.setFetch(async (url, init) => {
    const u = new URL(url);
    seen.push({ path: u.pathname, body: init.body, auth: init.headers.authorization });
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/api/oauth/register') return json({ client_id: 'blg_client_test', redirect_uris: JSON.parse(init.body).redirect_uris }, 201);
    if (u.pathname === '/api/oauth/token') {
      tokenN += 1;
      const refresh = new URLSearchParams(init.body).get('grant_type') === 'refresh_token';
      return json({ access_token: `blgoat_${tokenN}`, refresh_token: `blgort_${tokenN}`, expires_in: refresh ? 3600 : 0, token_type: 'Bearer', scope: 'mcp' });
    }
    if (u.pathname === '/api/mcp') {
      const m = JSON.parse(init.body);
      const data = m.params.name === 'get_publication'
        ? { title: 'Espresso Notes', slug: 'espresso', url: 'https://espresso.bl0ggers.com' }
        : { id: 'p1', url: 'https://espresso.bl0ggers.com/descale' };
      return json({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: '{}' }], structuredContent: { data }, isError: false } });
    }
    return json({ error: 'not_found' }, 404);
  });
  const raw = (path, cookie) => app.request(path, { headers: { authorization: `Bearer ${key}`, ...(cookie ? { cookie } : {}) } });
  const start = await raw('/integrations/bl0ggers/start');
  assert.equal(start.status, 302);
  const az = new URL(start.headers.get('location'));
  assert.equal(az.origin + az.pathname, 'https://bl0ggers.com/oauth/authorize');
  assert.equal(az.searchParams.get('client_id'), 'blg_client_test');
  assert.equal(az.searchParams.get('code_challenge_method'), 'S256');
  const state = az.searchParams.get('state');
  const stateCookie = /gw_blg=([^;]+)/.exec(start.headers.get('set-cookie'))[1];
  assert.equal(stateCookie, state);
  // a callback without this browser's state cookie is refused
  const forged = await raw(`/integrations/bl0ggers/callback?code=c1&state=${state}`);
  assert.ok(forged.headers.get('location').includes('publish_error'));
  // the forged try did not burn the pending row: the real browser still finishes
  const cb = await raw(`/integrations/bl0ggers/callback?code=c1&state=${state}&iss=${encodeURIComponent('https://bl0ggers.com')}`, `gw_blg=${state}`);
  assert.equal(cb.status, 302);
  assert.ok(cb.headers.get('location').includes('connected='), cb.headers.get('location'));
  const ex = new URLSearchParams(seen.find((s) => s.path === '/api/oauth/token').body);
  assert.equal(ex.get('grant_type'), 'authorization_code');
  assert.equal(ex.get('redirect_uri'), az.searchParams.get('redirect_uri'));
  assert.equal(createHash('sha256').update(ex.get('code_verifier')).digest('base64url'), az.searchParams.get('code_challenge'));
  const list = (await call('GET', '/api/v1/integrations', { key })).json.integrations;
  const bi = list.find((i) => i.kind === 'bl0ggers');
  assert.equal(bi.name, 'bl0ggers: Espresso Notes');
  assert.equal(bi.target, 'https://espresso.bl0ggers.com');
  // the first token expired at once: publishing refreshes, then posts with the new token
  const bp = await call('POST', `/api/v1/articles/${id}/publish`, { key, body: { integration_id: bi.id, status: 'draft' } });
  assert.equal(bp.status, 200, bp.text);
  assert.equal(bp.json.remote_url, 'https://espresso.bl0ggers.com/descale');
  assert.equal(new URLSearchParams(seen.filter((s) => s.path === '/api/oauth/token').at(-1).body).get('grant_type'), 'refresh_token');
  const post = seen.filter((s) => s.path === '/api/mcp').at(-1);
  assert.equal(post.auth, 'Bearer blgoat_2');
  const args = JSON.parse(post.body).params.arguments;
  assert.equal(args.external_id, `ghostwriter:${id}`);
  assert.equal(args.status, 'draft');
  assert.ok(args.markdown.length > 100);
  assert.equal(args.image_url, imgs.featured_image.url);
  assert.ok(args.markdown.includes('/img/'));

  // rewrite job
  const rw = await call('POST', '/api/v1/rewrite', { key, body: { text: 'This passage is far too long and wordy for anyone.', instruction: 'shorter' } });
  const rwj = await until(async () => { const j = (await call('GET', `/api/v1/jobs/${rw.json.job}`, { key })).json; return j.state !== 'working' && j; });
  assert.equal(rwj.result.text, 'A tighter passage.');
  assert.equal(Number(rwj.charged), 3);

  // chat with research
  const chat = (await call('POST', '/api/v1/chats', { key, body: {} })).json;
  const cm = await call('POST', `/api/v1/chats/${chat.id}/messages`, { key, body: { content: 'title ideas for descaling', research: true } });
  await until(async () => (await call('GET', `/api/v1/jobs/${cm.json.job}`, { key })).json.state === 'done');
  const c2 = (await call('GET', `/api/v1/chats/${chat.id}`, { key })).json;
  assert.equal(c2.messages.length, 2);
  assert.equal(c2.messages[1].sources.length, 2);

  // MCP
  const mcp = await app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'article_status', arguments: { id } } }) });
  const mj = await mcp.json();
  assert.equal(JSON.parse(mj.result.content[0].text).state, 'done');

  // top-up: checkout, then a signed webhook credits once
  const tp = await call('POST', '/api/v1/topup', { key, body: { pack: 'starter' } });
  assert.equal(tp.json.url, 'https://coinpayportal.com/checkout/cs_test_1');
  const w0 = Number((await call('GET', '/api/v1/me', { key })).json.account.words);
  const payload = JSON.stringify({ id: 'evt_1', type: 'payment.confirmed', data: { payment_id: 'p1', status: 'confirmed', checkout_session_id: 'cs_test_1' } });
  for (let i = 0; i < 2; i++) {
    const r = await app.request('/hooks/coinpay', { method: 'POST', headers: { 'content-type': 'application/json', 'x-coinpay-signature': signWebhook(payload, 'whsec_test') }, body: payload });
    assert.equal(r.status, 200);
  }
  const bad = await app.request('/hooks/coinpay', { method: 'POST', headers: { 'x-coinpay-signature': 't=1,v1=00' }, body: payload });
  assert.equal(bad.status, 401);
  me = await call('GET', '/api/v1/me', { key });
  assert.equal(Number(me.json.account.words), w0 + 50_000);

  // a failing article refunds everything
  ai.setAi(async () => { throw new Error('model down'); });
  const w1 = Number(me.json.account.words);
  const f = await call('POST', '/api/v1/articles', { key, body: { keyword: 'will fail', length: 'short', research: false } });
  const fa = await until(async () => { const a = (await call('GET', `/api/v1/articles/${f.json.id}`, { key })).json; return a.state === 'failed' && a; }, 30_000);
  assert.ok(fa.error.includes('Nothing was charged'));
  assert.equal(Number((await call('GET', '/api/v1/me', { key })).json.account.words), w1);

  // not enough words
  const poor = (await call('POST', '/api/v1/signup', { body: { cookie: false } })).json.key;
  const poorId = (await call('GET', '/api/v1/me', { key: poor })).json.account.id;
  await db.q('UPDATE accounts SET words=10 WHERE id=$1', [poorId]);
  const np = await call('POST', '/api/v1/articles', { key: poor, body: { keyword: 'x y z', length: 'epic' } });
  assert.equal(np.status, 402);

  // someone else's article is invisible
  assert.equal((await call('GET', `/api/v1/articles/${id}`, { key: poor })).status, 404);
});
