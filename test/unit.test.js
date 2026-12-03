import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SECRETS_KEY = 'test-secret';

const { scoreArticle, readingEase } = await import('../src/seo.js');
const { sharedTerms, questions } = await import('../src/research.js');
const { parseJson, stripThink, pool } = await import('../src/ai.js');
const { normalizeOutline, cleanSection, readSettings, estimate, hasPhrase, keywordTitle } = await import('../src/writer.js');

test('title keyword guard', () => {
  assert.equal(hasPhrase('How to Descal an Espresso Machine', 'how to descale an espresso machine'), false);
  assert.equal(hasPhrase('How to Descale an Espresso Machine: Guide', 'how to descale an espresso machine'), true);
  assert.equal(keywordTitle('how to descale an espresso machine', 'How to Descal an Espresso Machine: Step-by-Step Guide'), 'How to descale an espresso machine: Step-by-Step Guide');
});
const { privateAddress, readHtml } = await import('../src/net.js');
const { renderMarkdown } = await import('../src/markdown.js');
const { ghostToken, seal, unseal } = await import('../src/publish.js');
const { pickLinks } = await import('../src/brands.js');
const { countWords, slugify } = await import('../src/util.js');
const { packCli } = await import('../src/cli-pack.js');

const ARTICLE = `How to descale an espresso machine is the question every home barista faces after a few months. This guide shows the safe way.

## Key takeaways

- Descale every 1-3 months.
- Use a citric acid descaler.
- Rinse twice.

## Why you need to descale an espresso machine

Hard water leaves limescale in the boiler. See [the SCA water guide](https://sca.coffee/water) and [our grinder guide](/grinders).

## How to descale an espresso machine step by step

1. Empty the tank.
2. Mix the descaler.
3. Run it through.

## How often to descale

It depends on your water hardness. [Water hardness map](https://example.org/map) and [our kettle page](/kettles).
`;

test('seo score finds the keyword, structure and links', () => {
  const s = scoreArticle({ markdown: ARTICLE, keyword: 'descale an espresso machine', title: 'How to Descale an Espresso Machine (Safely)', meta_description: 'Learn how to descale an espresso machine safely with citric acid, how often to do it, and the mistakes that damage boilers. A step by step guide.', slug: 'descale-espresso-machine', target_words: 150, terms: [{ term: 'limescale' }, { term: 'citric acid' }, { term: 'boiler' }, { term: 'portafilter' }], site: 'https://example.com' });
  const by = Object.fromEntries(s.checks.map((c) => [c.id, c]));
  assert.equal(by.kw_title.ok, true);
  assert.equal(by.kw_intro.ok, true);
  assert.equal(by.kw_heading.ok, true);
  assert.equal(by.structure.ok, true);
  assert.equal(by.external.ok, true);
  assert.equal(by.internal.ok, true);
  assert.equal(by.terms.ok, true);
  assert.deepEqual(by.terms.missing, ['portafilter']);
  assert.ok(s.score > 60 && s.score <= 100);
});

test('seo score flags a thin article', () => {
  const s = scoreArticle({ markdown: 'Just a sentence.', keyword: 'standing desk', title: 'Desks', meta_description: '' });
  assert.ok(s.score < 40);
  assert.equal(s.grade, 'D');
});

test('reading ease is plausible', () => {
  const easy = readingEase('The cat sat on the mat. It was a good day. We had fun. '.repeat(5));
  assert.ok(easy > 80);
});

test('shared terms are counted by documents, not repetition', () => {
  const docs = ['citric acid descaler for boiler limescale', 'limescale in the boiler, use citric acid', 'boiler boiler boiler boiler', 'citric acid and vinegar'];
  const t = sharedTerms(docs, 'descale espresso').map((x) => x.term);
  assert.ok(t.includes('citric acid'));
  assert.ok(t.includes('boiler'));
  assert.ok(!t.includes('vinegar'));
});

test('questions come from headings', () => {
  assert.deepEqual(questions(['How often should you descale', 'Our picks', 'Is vinegar safe?']), ['How often should you descale?', 'Is vinegar safe?']);
});

test('parseJson digs JSON out of a chatty reply', () => {
  assert.deepEqual(parseJson('<think>hmm</think>Sure! ```json\n{"a":[1,2,],"b":"x"}\n``` hope it helps'), { a: [1, 2], b: 'x' });
  assert.deepEqual(parseJson('{"title":"The "best" desks","sections":[{"heading":"A"} {"heading":"B"}]}').sections.length, 2);
  assert.deepEqual(parseJson('{"title":"Cut off","sections":[{"heading":"A","points":["x"').sections[0].heading, 'A');
  assert.equal(stripThink('<think>only thinking'), '');
  assert.equal(stripThink('reasoning</think>\nAnswer'), 'Answer');
});

test('pool keeps order and limits concurrency', async () => {
  let live = 0;
  let max = 0;
  const out = await pool([1, 2, 3, 4, 5], 2, async (x) => {
    live++; max = Math.max(max, live);
    await new Promise((r) => setTimeout(r, 5));
    live--;
    return x * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10]);
  assert.equal(max, 2);
});

test('outline normalization and section cleanup', () => {
  const s = readSettings({ keyword: 'best trail shoes', length: 'long' });
  assert.equal(s.words, 2500);
  assert.equal(estimate(s), 3275);
  const o = normalizeOutline({ title: '# "Best Trail Shoes"', meta_description: 'x'.repeat(200), sections: ['Intro', { heading: '## Picks', points: ['a'] }] }, s);
  assert.equal(o.title, 'Best Trail Shoes');
  assert.equal(o.sections[1].heading, 'Picks');
  assert.ok(o.meta_description.length <= 165);
  assert.equal(cleanSection('```markdown\n## Picks\nGreat shoes.\n# Big\n```', 'Picks'), 'Great shoes.\n### Big');
  assert.throws(() => readSettings({ keyword: '' }));
});

test('private addresses are refused', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '169.254.169.254', '172.20.0.1', '100.100.1.1', '::1', 'fd00::1', '::ffff:127.0.0.1']) assert.equal(privateAddress(ip), true, ip);
  for (const ip of ['1.1.1.1', '93.184.216.34', '2606:4700::1111']) assert.equal(privateAddress(ip), false, ip);
});

test('readHtml extracts the readable parts', () => {
  const p = readHtml('<html><head><title>Hi &amp; bye</title><meta name="description" content="Desc"></head><body><nav>menu</nav><main><h2>Why</h2><p>Text here.</p><a href="/x">X</a></main><script>evil()</script></body></html>', 'https://e.com/a');
  assert.equal(p.title, 'Hi & bye');
  assert.equal(p.description, 'Desc');
  assert.deepEqual(p.headings, [{ level: 2, text: 'Why' }]);
  assert.ok(p.text.includes('Text here.') && !p.text.includes('evil') && !p.text.includes('menu'));
  assert.equal(p.links[0].url, 'https://e.com/x');
});

test('markdown rendering escapes HTML and unsafe links', () => {
  const h = renderMarkdown('Hi <script>alert(1)</script> [x](javascript:alert(1)) [ok](https://a.b) ![i](data:x)');
  assert.ok(!h.includes('<script>'));
  assert.ok(!h.includes('javascript:'));
  assert.ok(h.includes('<a href="https://a.b" rel="noopener">ok</a>'));
  assert.ok(!h.includes('<img'));
});

test('ghost admin token is a valid HS256 JWT', async () => {
  const { createHmac } = await import('node:crypto');
  const key = `${'a'.repeat(24)}:${'0f'.repeat(32)}`;
  const t = ghostToken(key, 1000);
  const [h, b, sig] = t.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'HS256', typ: 'JWT', kid: 'a'.repeat(24) });
  assert.deepEqual(JSON.parse(Buffer.from(b, 'base64url')), { iat: 1000, exp: 1300, aud: '/admin/' });
  assert.equal(sig, createHmac('sha256', Buffer.from('0f'.repeat(32), 'hex')).update(`${h}.${b}`).digest('base64url'));
});

test('secrets round-trip and are not plain', () => {
  const box = seal('{"app_password":"abcd"}');
  assert.ok(!box.includes('abcd'));
  assert.equal(unseal(box), '{"app_password":"abcd"}');
});

test('pickLinks ranks by shared words', () => {
  const links = [{ url: 'https://e.com/espresso-grinders', title: 'espresso grinders' }, { url: 'https://e.com/tea', title: 'tea' }, { url: 'https://e.com/espresso-machine-cleaning', title: 'espresso machine cleaning' }];
  assert.deepEqual(pickLinks(links, 'cleaning an espresso machine', 2).map((l) => l.title), ['espresso machine cleaning', 'espresso grinders']);
});

test('words and slugs', () => {
  assert.equal(countWords('## Hello world\n\nSee [the guide](https://x.y/z) now.'), 6);
  assert.equal(slugify('Best Café Machines — 2026!'), 'best-cafe-machines-2026');
});

test('cli tarball has the package', async () => {
  const { gunzipSync } = await import('node:zlib');
  const tar = gunzipSync(await packCli()).toString('latin1');
  assert.ok(tar.includes('package/package.json'));
  assert.ok(tar.includes('package/bin/ghostwriter.js'));
});

const { insertImage, pickSpread, readImageSettings, imagePrompt } = await import('../src/images.js');
test('article images: settings, spread, placement, prompt', () => {
  assert.deepEqual(readImageSettings({}), { images: 3, image_style: 'photo' });
  assert.deepEqual(readImageSettings({ images: 0, image_style: 'nope' }), { images: 0, image_style: 'photo' });
  assert.equal(readImageSettings({ images: 9 }).images, 3);
  assert.equal(readImageSettings({ images: false }).images, 0);
  assert.deepEqual(pickSpread(['a', 'b', 'c', 'd', 'e', 'f'], 2), ['b', 'e']);
  assert.deepEqual(pickSpread(['a'], 2), ['a']);
  const md = '## One\n\nText.\n\n## Two\n\nMore.\n';
  const out = insertImage(md, 'Two', 'https://x/img/a.png', 'An [alt]');
  assert.ok(out.includes('## Two\n\n![An  alt ](https://x/img/a.png)\n\nMore.'), out);
  assert.equal(insertImage(out, 'Two', 'https://x/img/a.png', 'again'), out);
  assert.equal(insertImage(md, 'Missing', 'https://x/img/b.png', 'b'), md);
  const p = imagePrompt('A kettle on a stove', 'illustration');
  assert.ok(p.startsWith('A kettle on a stove. modern flat editorial illustration'));
  assert.ok(p.endsWith('no frames.'));
});
