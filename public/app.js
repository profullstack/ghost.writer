// ghost.writer web app: one module, hash routes, the same /api/v1 the CLI and MCP use.
const G = window.GW;
const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const ago = (t) => {
  const s = (Date.now() - new Date(t)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
};
let me = null;
let timer = null;
let pendingPrefill = null;
const goWrite = (prefill) => { pendingPrefill = prefill; if (location.hash === '#write') route(); else location.hash = '#write'; };

async function api(path, { method = 'GET', body } = {}) {
  const r = await fetch(`/api/v1${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(j.error || `HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return j;
}

function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = bad ? 'show bad' : 'show';
  clearTimeout(t._h);
  t._h = setTimeout(() => { t.className = ''; }, 5000);
}

async function pollJob(id, onDone, onFail) {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, i < 3 ? 2500 : 4000));
    let j;
    try { j = await api(`/jobs/${id}`); } catch { continue; }
    if (j.state === 'done') { refreshMe(); return onDone(j.result); }
    if (j.state === 'failed') { refreshMe(); return onFail(j.error); }
  }
  onFail('this is taking too long; try again');
}

async function refreshMe() {
  try {
    me = await api('/me');
    $('#bal').textContent = `${fmt(me.account.words)} words`;
  } catch (e) {
    me = null;
    $('#bal').textContent = 'Account';
  }
}

const opt = (list, val, key = 'id', label = 'label') => list.map((x) => {
  const v = typeof x === 'string' ? x : x[key];
  const l = typeof x === 'string' ? x[0].toUpperCase() + x.slice(1) : x[label];
  return `<option value="${esc(v)}"${v === val ? ' selected' : ''}>${esc(l)}</option>`;
}).join('');

/* ---------------------------------------------------------------- welcome -- */
function welcome() {
  view.innerHTML = `<section class="welcome narrow">
<h1>Welcome to ghost.writer</h1>
<p class="lede">Start with ${fmt(G.freeWords)} free words: no sign-up. Your key is kept in this browser.</p>
<p><button class="btn primary" id="start">Start free</button>
${G.oauth ? '<a class="btn" href="/auth/coinpay?next=/app">Sign in with CoinPay</a>' : ''}</p>
<p class="mute small">Signing in with CoinPay keeps your account on every device and the CLI.</p></section>`;
  $('#start').onclick = async () => {
    try {
      await api('/signup', { method: 'POST', body: {} });
      await refreshMe();
      route();
    } catch (e) { toast(e.message, true); }
  };
}

/* ------------------------------------------------------------------ write -- */
async function writeView() {
  const prefill = pendingPrefill || {};
  pendingPrefill = null;
  const brands = (await api('/brands')).brands;
  const q = new URLSearchParams(location.search);
  const kw = prefill.keyword || q.get('keyword') || '';
  view.innerHTML = `<h1>Write an article</h1>
<form id="wf" class="card form">
<label class="wide">Keyword or topic<input name="keyword" required value="${esc(kw)}" placeholder="how to descale an espresso machine"></label>
<label>Type<select name="type">${opt(G.types, prefill.type || 'blog')}</select></label>
<label>Length<select name="length">${G.lengths.map((l) => `<option value="${l.id}"${l.id === 'medium' ? ' selected' : ''}>${l.label} (~${fmt(l.words)} words)</option>`).join('')}</select></label>
<label>Tone<select name="tone">${opt(G.tones, 'friendly')}</select></label>
<label>Point of view<select name="pov">${opt(G.povs, 'second')}</select></label>
<label>Language<input name="language" value="English"></label>
<label>Brand<select name="brand_id"><option value="">No brand</option>${brands.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('')}</select></label>
<label>Images<select name="images"><option value="3">Cover + 2 in the article</option><option value="1">Cover only</option><option value="0">No images</option></select></label>
<label>Image style<select name="image_style">${(G.image_styles || ['photo', 'illustration', '3d', 'cinematic']).map((s) => `<option value="${esc(s)}">${esc({ photo: 'Editorial photo', illustration: 'Illustration', '3d': '3D render', cinematic: 'Cinematic' }[s] || s)}</option>`).join('')}</select></label>
<details class="wide"><summary>More options</summary><div class="form">
<label class="wide">Title (optional)<input name="title" value="${esc(prefill.title || '')}" placeholder="Leave empty to have one written"></label>
<label class="wide">Secondary keywords<input name="secondary" placeholder="comma separated"></label>
<label class="wide">Audience<input name="audience" placeholder="e.g. first-time home baristas"></label>
<label class="wide">Instructions for the writer<textarea name="instructions" rows="3" placeholder="Mention our 30-day trial. Use metric units."></textarea></label>
<div class="wide checks">${[['research', 'Research what ranks'], ['takeaways', 'Key takeaways'], ['faq', 'FAQ'], ['sources', 'Cite sources'], ['internal_links', 'Internal links (brand)']].map(([k, l]) => `<label class="check"><input type="checkbox" name="${k}" checked> ${l}</label>`).join('')}</div>
</div></details>
<p class="wide"><button class="btn primary">Write it</button> <span class="mute small" id="est"></span></p>
</form>`;
  const f = $('#wf');
  const est = () => {
    const l = G.lengths.find((x) => x.id === f.length.value);
    $('#est').textContent = `Reserves about ${fmt(Math.round(l.words * 1.25 + 150))} words; you pay only what is written. Balance: ${fmt(me?.account.words)}.`;
  };
  f.length.onchange = est;
  est();
  f.onsubmit = async (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(f));
    for (const k of ['research', 'takeaways', 'faq', 'sources', 'internal_links']) d[k] = !!f[k].checked;
    if (!d.brand_id) delete d.brand_id;
    d.images = Number(d.images);
    try {
      const a = await api('/articles', { method: 'POST', body: d });
      refreshMe();
      history.replaceState(null, '', '/app');
      location.hash = `#article/${a.id}`;
    } catch (err) { toast(err.message, true); }
  };
}

/* --------------------------------------------------------------- articles -- */
async function articlesView() {
  const { articles } = await api('/articles?limit=100');
  view.innerHTML = `<h1>Articles</h1>
${articles.length ? `<table class="list"><thead><tr><th>Title</th><th>Status</th><th>Words</th><th>SEO</th><th>Created</th></tr></thead><tbody>
${articles.map((a) => `<tr><td><a href="#article/${a.id}">${esc(a.title || a.keyword)}</a><div class="mute small">${esc(a.keyword)}</div></td>
<td>${a.state === 'done' ? 'Done' : a.state === 'failed' ? '<span class="bad">Failed</span>' : `<span class="pill">${esc(a.step || a.state)} ${a.progress}%</span>`}</td>
<td>${a.words ? fmt(a.words) : ''}</td><td>${a.seo_score != null ? `<b class="score s${Math.floor(a.seo_score / 25)}">${a.seo_score}</b>` : ''}</td><td class="mute">${ago(a.created_at)}</td></tr>`).join('')}
</tbody></table>` : '<p class="card">No articles yet. <a href="#write">Write your first one</a>.</p>'}`;
}

function scoreBadge(seo) {
  if (!seo) return '';
  return `<b class="score s${Math.floor(seo.score / 25)}" title="SEO score">${seo.score}<small>/100</small></b>`;
}

async function articleView(id, tab = 'preview') {
  clearInterval(timer);
  let a = await api(`/articles/${id}?html=1&research=1`);
  if (a.state === 'queued' || a.state === 'working') {
    const draw = () => {
      view.innerHTML = `<h1>${esc(a.title || a.keyword)}</h1>
<div class="card progress"><div class="bar"><i style="width:${Math.max(4, a.progress)}%"></i></div>
<p><b>${esc(a.step || a.state)}</b>${a.queue_position ? ` · ${a.queue_position} ahead in the queue` : ''}</p>
<p class="mute small">A ghost is writing. Medium articles take a few minutes; you can leave this page and come back.</p>
${a.outline ? `<ol class="outline">${a.outline.sections.map((s) => `<li>${esc(s.heading)}</li>`).join('')}</ol>` : ''}</div>`;
    };
    draw();
    timer = setInterval(async () => {
      try {
        a = await api(`/articles/${id}?html=1&research=1`);
        if (a.state === 'done' || a.state === 'failed') {
          clearInterval(timer);
          refreshMe();
          articleView(id);
        } else draw();
      } catch { /* keep polling */ }
    }, 4000);
    return;
  }
  if (a.state === 'failed') {
    view.innerHTML = `<h1>${esc(a.keyword)}</h1><p class="card bad">${esc(a.error)}</p>
<p><button class="btn primary" id="retry">Try again</button> <button class="btn" id="del">Delete</button></p>`;
    $('#retry').onclick = () => goWrite({ keyword: a.keyword, type: a.settings.type });
    $('#del').onclick = async () => { await api(`/articles/${id}`, { method: 'DELETE' }); location.hash = '#articles'; };
    return;
  }
  const tabs = [['preview', 'Preview'], ['edit', 'Edit'], ['seo', 'SEO'], ['research', 'Research'], ['publish', 'Publish']];
  view.innerHTML = `<div class="art-head"><div><h1>${esc(a.title)}</h1>
<p class="mute">${esc(a.meta_description)}</p>
<p class="small mute">/${esc(a.slug)} · ${fmt(a.words)} words · charged ${fmt(a.charged)} · ${esc(a.settings.type)} · ${ago(a.finished_at || a.created_at)}</p></div>${scoreBadge(a.seo)}</div>
<nav class="subtabs">${tabs.map(([k, l]) => `<a href="#article/${id}/${k}"${k === tab ? ' aria-current="page"' : ''}>${l}</a>`).join('')}</nav>
<section id="pane"></section>`;
  const pane = $('#pane');
  if (tab === 'preview') {
    const imgs = a.images || [];
    const drawing = imgs.some((i) => i.state === 'queued' || i.state === 'working');
    const label = (i) => (i.role === 'featured' ? 'Cover' : esc(i.heading || 'In-article'));
    const imgCard = imgs.length
      ? `<div class="card"><h3>Images ${drawing ? '<span class="pill">drawing on c0mpute, a few minutes each</span>' : ''}</h3><div class="img-grid">${imgs.map((i) => `<figure>
${i.url ? `<a href="${esc(i.url)}" target="_blank" rel="noopener"><img src="${esc(i.url)}" alt="${esc(i.alt)}" loading="lazy"></a>` : `<div class="img-wait ${i.state === 'failed' ? 'bad' : ''}">${i.state === 'failed' ? esc(i.error || 'failed') : i.state === 'working' ? 'Drawing…' : 'Queued…'}</div>`}
<figcaption><b>${label(i)}</b> ${i.state === 'done' || i.state === 'failed' ? `<button class="btn small" data-redraw="${i.id}">${i.state === 'failed' ? 'Try again' : 'Redraw'}</button>` : ''}</figcaption></figure>`).join('')}</div></div>`
      : `<div class="card"><p>No images yet. <button class="btn small" id="add-img">Add a cover + 2 images</button> <span class="mute small">Free; drawn on c0mpute in a few minutes.</span></p></div>`;
    const cover = imgs.find((i) => i.role === 'featured' && i.url);
    pane.innerHTML = `${imgCard}<article class="prose card">${cover ? `<img class="cover" src="${esc(cover.url)}" alt="${esc(cover.alt)}">` : ''}<h1>${esc(a.title)}</h1>${a.html}</article>
<p><button class="btn" id="copy-md">Copy Markdown</button> <button class="btn" id="copy-html">Copy HTML</button>
<a class="btn" href="/api/v1/articles/${id}/export?format=md">Download .md</a> <a class="btn" href="/api/v1/articles/${id}/export?format=html">Download .html</a></p>`;
    $('#copy-md').onclick = () => navigator.clipboard.writeText(`# ${a.title}\n\n${a.markdown}`).then(() => toast('Markdown copied'));
    $('#copy-html').onclick = () => navigator.clipboard.writeText(a.html).then(() => toast('HTML copied'));
    if ($('#add-img')) $('#add-img').onclick = async () => {
      try { await api(`/articles/${id}/images`, { method: 'POST', body: { count: 3 } }); articleView(id, 'preview'); } catch (err) { toast(err.message, true); }
    };
    pane.onclick = async (e) => {
      const rid = e.target.dataset?.redraw;
      if (!rid) return;
      try { await api(`/articles/${id}/images/${rid}/retry`, { method: 'POST', body: {} }); articleView(id, 'preview'); } catch (err) { toast(err.message, true); }
    };
    // Images land minutes after the text: refresh this view until they are all drawn.
    if (drawing) timer = setInterval(() => { if (location.hash.startsWith(`#article/${id}`)) articleView(id, 'preview'); else clearInterval(timer); }, 20000);
  } else if (tab === 'edit') {
    pane.innerHTML = `<form id="ef" class="card form">
<label class="wide">Title <span class="mute small" id="tl"></span><input name="title" value="${esc(a.title)}"></label>
<label class="wide">Meta description <span class="mute small" id="ml"></span><textarea name="meta_description" rows="2">${esc(a.meta_description)}</textarea></label>
<label class="wide">Slug<input name="slug" value="${esc(a.slug)}"></label>
<label class="wide">Article (Markdown)<textarea name="markdown" rows="26" class="mono">${esc(a.markdown)}</textarea></label>
<div class="wide rewrite"><input id="ins" placeholder="Rewrite the selected text: e.g. shorter, add an example, more persuasive"><button type="button" class="btn" id="rw">AI rewrite selection</button></div>
<p class="wide"><button class="btn primary">Save</button> <span class="mute small">Editing is free; the SEO score updates on save.</span></p></form>`;
    const f = $('#ef');
    const lens = () => { $('#tl').textContent = `${f.title.value.length} chars`; $('#ml').textContent = `${f.meta_description.value.length} chars`; };
    f.title.oninput = lens; f.meta_description.oninput = lens; lens();
    f.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api(`/articles/${id}`, { method: 'PATCH', body: Object.fromEntries(new FormData(f)) });
        toast('Saved');
        articleView(id, 'seo');
      } catch (err) { toast(err.message, true); }
    };
    $('#rw').onclick = async () => {
      const ta = f.markdown;
      const [s, e] = [ta.selectionStart, ta.selectionEnd];
      const text = ta.value.slice(s, e);
      if (text.trim().split(/\s+/).length < 3) return toast('Select a passage in the article first', true);
      const btn = $('#rw');
      btn.disabled = true;
      btn.textContent = 'Rewriting…';
      try {
        const j = await api('/rewrite', { method: 'POST', body: { text, instruction: $('#ins').value, keyword: a.keyword } });
        pollJob(j.job, (r) => {
          ta.setRangeText(r.text, s, e, 'select');
          toast('Rewritten: review it, then Save');
          btn.disabled = false; btn.textContent = 'AI rewrite selection';
        }, (err) => { toast(err, true); btn.disabled = false; btn.textContent = 'AI rewrite selection'; });
      } catch (err) { toast(err.message, true); btn.disabled = false; btn.textContent = 'AI rewrite selection'; }
    };
  } else if (tab === 'seo') {
    const s = a.seo;
    pane.innerHTML = `<div class="card"><div class="seo-top">${scoreBadge(s)}<div><b>Grade ${esc(s.grade)}</b><p class="mute small">${fmt(s.stats.words)} words · ${s.stats.h2} sections · ${s.stats.links_external} sources · ${s.stats.links_internal} internal links · reading ease ${s.stats.reading_ease ?? 'n/a'} · keyword used ${s.stats.keyword_uses}× (${s.stats.density}%)</p></div></div>
<ul class="checks-list">${s.checks.map((c) => `<li class="${c.ok ? 'ok' : 'no'}"><span>${c.ok ? '✓' : '✗'}</span><div><b>${esc(c.label)}</b>${c.detail ? ` <span class="mute">${esc(c.detail)}</span>` : ''}${c.missing?.length ? `<div class="small">Missing: ${c.missing.map((m) => `<code>${esc(m)}</code>`).join(' ')}</div>` : ''}</div></li>`).join('')}</ul></div>`;
  } else if (tab === 'research') {
    const r = a.research;
    pane.innerHTML = r ? `<div class="grid2">
<div class="card"><h3>What ranks now</h3><ol>${r.results.map((x) => `<li><a href="${esc(x.url)}" rel="noopener" target="_blank">${esc(x.title)}</a><div class="mute small">${esc(x.host)}</div></li>`).join('')}</ol></div>
<div class="card"><h3>Terms they share</h3><p>${r.terms.map((t) => `<span class="pill">${esc(t.term)} <small>${t.pages}</small></span>`).join(' ')}</p>
<h3>Questions</h3><ul>${r.questions.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
${r.median_words ? `<p class="mute">Median length of the pages read: ${fmt(r.median_words)} words</p>` : ''}
<h3>Headings they use</h3><ul class="small">${[...new Set(r.pages.flatMap((p) => p.headings))].slice(0, 30).map((h) => `<li>${esc(h)}</li>`).join('')}</ul></div></div>` : '<p class="card">Research was switched off for this article.</p>';
  } else if (tab === 'publish') {
    const [{ integrations }, { publications }] = await Promise.all([api('/integrations'), api(`/articles/${id}/publications`)]);
    pane.innerHTML = `<div class="card">${integrations.length ? `<form id="pf" class="form">
<label>Send to<select name="integration_id">${integrations.map((i) => `<option value="${i.id}">${esc(i.name)} (${i.kind})</option>`).join('')}</select></label>
<label>As<select name="status"><option value="draft">Draft (review it there)</option><option value="publish">Published</option></select></label>
<p class="wide"><button class="btn primary">Publish</button></p></form>` : '<p>No publishing targets yet. <a href="#publish">Connect bl0ggers, WordPress, Ghost, DEV, Hashnode, Micro.blog or a webhook</a>.</p>'}
<h3>History</h3>${publications.length ? `<ul>${publications.map((p) => `<li>${esc(p.integration || 'removed')} · ${esc(p.status)} · ${ago(p.at)} ${p.remote_url ? `<a href="${esc(p.remote_url)}" target="_blank" rel="noopener">open</a>` : ''} ${p.error ? `<span class="bad">${esc(p.error)}</span>` : ''}</li>`).join('')}</ul>` : '<p class="mute">Not published yet.</p>'}
<p><a class="btn" href="/api/v1/articles/${id}/export?format=md">Download .md</a> <a class="btn" href="/api/v1/articles/${id}/export?format=html">Download .html</a> <button class="btn" id="del">Delete article</button></p></div>`;
    const f = $('#pf');
    if (f) f.onsubmit = async (e) => {
      e.preventDefault();
      try {
        const r = await api(`/articles/${id}/publish`, { method: 'POST', body: Object.fromEntries(new FormData(f)) });
        toast(`Sent to ${r.integration}`);
        articleView(id, 'publish');
      } catch (err) { toast(err.message, true); }
    };
    $('#del').onclick = async () => {
      if (!confirm('Delete this article?')) return;
      await api(`/articles/${id}`, { method: 'DELETE' });
      location.hash = '#articles';
    };
  }
}

/* ------------------------------------------------------------------ ideas -- */
function ideasView() {
  view.innerHTML = `<h1>Article ideas</h1>
<form id="if" class="card form"><label class="wide">Topic<input name="topic" placeholder="home espresso"></label>
<label class="wide">or a website<input name="url" placeholder="example.com"></label>
<p class="wide"><button class="btn primary">Find ideas</button> <span class="mute small">About 500 words from your balance.</span></p></form><div id="out"></div>`;
  const f = $('#if');
  f.onsubmit = async (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(f));
    if (!d.topic && !d.url) return toast('Give a topic or a website', true);
    $('#out').innerHTML = '<p class="card">Thinking up ideas…</p>';
    try {
      const j = await api('/ideas', { method: 'POST', body: d });
      pollJob(j.job, (r) => {
        $('#out').innerHTML = `<table class="list"><thead><tr><th>Keyword</th><th>Type</th><th>Intent</th><th></th></tr></thead><tbody>${r.ideas.map((x, i) => `<tr><td><b>${esc(x.keyword)}</b><div class="small mute">${esc(x.title)}${x.why ? ` · ${esc(x.why)}` : ''}</div></td><td>${esc(x.type)}</td><td>${esc(x.intent)}</td><td><button class="btn small" data-i="${i}">Write</button></td></tr>`).join('')}</tbody></table>`;
        $('#out').onclick = (ev) => {
          const i = ev.target.dataset?.i;
          if (i == null) return;
          goWrite(r.ideas[i]);
        };
      }, (err) => { $('#out').innerHTML = `<p class="card bad">${esc(err)}</p>`; });
    } catch (err) { $('#out').innerHTML = ''; toast(err.message, true); }
  };
}

/* ------------------------------------------------------------------- chat -- */
async function chatView(id) {
  const { chats } = await api('/chats');
  if (!id && chats.length) id = chats[0].id;
  const chat = id ? await api(`/chats/${id}`) : null;
  view.innerHTML = `<div class="chat"><aside><button class="btn primary" id="new">New chat</button><ul>${chats.map((c) => `<li><a href="#chat/${c.id}"${c.id === id ? ' aria-current="page"' : ''}>${esc(c.title)}</a></li>`).join('')}</ul></aside>
<section><div id="msgs">${chat ? chat.messages.map(bubble).join('') : '<p class="mute">Ask for titles, intros, briefs, outlines or rewrites.</p>'}</div>
<form id="cf"><textarea name="content" rows="3" placeholder="Write 10 title ideas for an article about…"></textarea>
<div><label class="check"><input type="checkbox" name="research"> Use live search</label> <button class="btn primary">Send</button></div></form></section></div>`;
  $('#new').onclick = async () => {
    const c = await api('/chats', { method: 'POST', body: {} });
    location.hash = `#chat/${c.id}`;
  };
  const msgs = $('#msgs');
  msgs.scrollTop = msgs.scrollHeight;
  const f = $('#cf');
  f.content.onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) f.requestSubmit(); };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const content = f.content.value.trim();
    if (!content) return;
    let cid = id;
    if (!cid) cid = (await api('/chats', { method: 'POST', body: {} })).id;
    msgs.insertAdjacentHTML('beforeend', bubble({ role: 'user', content }) + '<div class="msg assistant typing" id="typing">…</div>');
    msgs.scrollTop = msgs.scrollHeight;
    f.content.value = '';
    try {
      const j = await api(`/chats/${cid}/messages`, { method: 'POST', body: { content, research: f.research.checked } });
      pollJob(j.job, () => chatView(cid), (err) => { $('#typing')?.remove(); toast(err, true); });
    } catch (err) { $('#typing')?.remove(); toast(err.message, true); }
  };
}
function bubble(m) {
  const html = esc(m.content).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>').replace(/\n/g, '<br>');
  return `<div class="msg ${m.role === 'user' ? 'user' : 'assistant'}">${html}${m.sources?.length ? `<div class="small mute">Sources: ${m.sources.map((s) => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a>`).join(' · ')}</div>` : ''}</div>`;
}

/* ----------------------------------------------------------------- brands -- */
const brandForm = (b = {}) => `
<label>Name<input name="name" required value="${esc(b.name)}"></label>
<label>Website<input name="url" value="${esc(b.url)}"></label>
<label class="wide">About<textarea name="about" rows="2">${esc(b.about)}</textarea></label>
<label class="wide">Audience<input name="audience" value="${esc(b.audience)}"></label>
<label class="wide">Voice<textarea name="voice" rows="2">${esc(b.voice)}</textarea></label>
<label class="wide">Products and services<textarea name="offers" rows="2">${esc(b.offers)}</textarea></label>
<label>Mention the brand<select name="mention">${['none', 'light', 'heavy'].map((m) => `<option${(b.mention || 'light') === m ? ' selected' : ''}>${m}</option>`).join('')}</select></label>`;

async function brandsView() {
  const { brands } = await api('/brands');
  view.innerHTML = `<h1>Brands</h1>
<div class="card"><h3>Import from a website</h3><form id="imp" class="inline"><input name="url" placeholder="example.com" required><button class="btn primary">Import</button></form>
<p class="mute small">Reads the site, drafts the profile and collects your pages for internal links. About 500 words.</p><div id="draft"></div></div>
<div class="card"><h3>Your brands</h3>${brands.length ? `<ul class="brands">${brands.map((b) => `<li><a href="#brand/${b.id}"><b>${esc(b.name)}</b></a> <span class="mute small">${esc(b.url)} · ${fmt(b.link_count)} pages for links</span></li>`).join('')}</ul>` : '<p class="mute">None yet.</p>'}
<details><summary>Add one by hand</summary><form id="nb" class="form">${brandForm()}<p class="wide"><button class="btn">Save brand</button></p></form></details></div>`;
  $('#nb').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const b = await api('/brands', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      location.hash = `#brand/${b.id}`;
    } catch (err) { toast(err.message, true); }
  };
  $('#imp').onsubmit = async (e) => {
    e.preventDefault();
    $('#draft').innerHTML = '<p>Reading the site…</p>';
    try {
      const j = await api('/brands/import', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      pollJob(j.job, (p) => {
        $('#draft').innerHTML = `<form id="sb" class="form">${brandForm(p)}<p class="wide mute small">${fmt(p.links.length)} pages found for internal links.</p><p class="wide"><button class="btn primary">Save brand</button></p></form>`;
        $('#sb').onsubmit = async (ev) => {
          ev.preventDefault();
          try {
            const b = await api('/brands', { method: 'POST', body: { ...Object.fromEntries(new FormData(ev.target)), links: p.links } });
            location.hash = `#brand/${b.id}`;
          } catch (err) { toast(err.message, true); }
        };
      }, (err) => { $('#draft').innerHTML = `<p class="bad">${esc(err)}</p>`; });
    } catch (err) { $('#draft').innerHTML = ''; toast(err.message, true); }
  };
}

async function brandView(id) {
  const b = await api(`/brands/${id}`);
  view.innerHTML = `<h1>${esc(b.name)}</h1><form id="bf" class="card form">${brandForm(b)}
<p class="wide"><button class="btn primary">Save</button> <button type="button" class="btn" id="rl">Re-read sitemap (${fmt(b.links.length)} pages)</button> <button type="button" class="btn" id="db">Delete</button></p></form>
<div class="card"><h3>Pages used for internal links</h3><ul class="small">${b.links.slice(0, 60).map((l) => `<li><a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.title || l.url)}</a></li>`).join('')}</ul>${b.links.length > 60 ? `<p class="mute small">and ${fmt(b.links.length - 60)} more</p>` : ''}</div>`;
  $('#bf').onsubmit = async (e) => {
    e.preventDefault();
    try { await api(`/brands/${id}`, { method: 'PATCH', body: Object.fromEntries(new FormData(e.target)) }); toast('Saved'); } catch (err) { toast(err.message, true); }
  };
  $('#rl').onclick = async () => {
    try { const r = await api(`/brands/${id}/links/refresh`, { method: 'POST' }); toast(`${fmt(r.links)} pages`); brandView(id); } catch (err) { toast(err.message, true); }
  };
  $('#db').onclick = async () => {
    if (!confirm('Delete this brand?')) return;
    await api(`/brands/${id}`, { method: 'DELETE' });
    location.hash = '#brands';
  };
}

/* --------------------------------------------------------------- publish -- */
async function publishView() {
  const { integrations } = await api('/integrations');
  const qs = new URLSearchParams(location.search);
  if (qs.get('connected')) toast(qs.get('connected'));
  if (qs.get('publish_error')) toast(qs.get('publish_error'), true);
  if (qs.get('connected') || qs.get('publish_error')) history.replaceState(null, '', '/app#publish');
  view.innerHTML = `<h1>Publishing</h1>
<div class="card">${integrations.length ? `<ul>${integrations.map((i) => `<li><b>${esc(i.name)}</b> <span class="mute">${esc(i.kind)} · ${esc(i.target)}</span> <button class="btn small" data-del="${i.id}">Remove</button></li>`).join('')}</ul>` : '<p class="mute">No publishing targets yet.</p>'}</div>
<div class="card"><h3>bl0ggers</h3><p>Sign in at bl0ggers.com and pick a publication. No key to paste; publishing the same article again updates the same post.</p>
<p><a class="btn primary" href="/integrations/bl0ggers/start">Connect bl0ggers</a> <a class="small" href="https://bl0ggers.com" target="_blank" rel="noopener">No blog yet? Start one free</a></p></div>
<div class="grid3">
<form class="card form" data-kind="devto"><h3 class="wide">DEV (dev.to)</h3><label class="wide">API key<input name="api_key" required></label>
<p class="wide small mute">dev.to → Settings → Extensions → DEV Community API Keys.</p><p class="wide"><button class="btn primary">Connect</button></p></form>
<form class="card form" data-kind="hashnode"><h3 class="wide">Hashnode</h3><label class="wide">Blog<input name="site" placeholder="blog.example.com or you.hashnode.dev" required></label>
<label class="wide">Personal access token<input name="token" required></label>
<p class="wide small mute">hashnode.com → Settings → Developer.</p><p class="wide"><button class="btn primary">Connect</button></p></form>
<form class="card form" data-kind="micropub"><h3 class="wide">Micro.blog / Micropub</h3><label class="wide">Micropub endpoint<input name="url" value="https://micro.blog/micropub" required></label>
<label class="wide">App token<input name="token" required></label>
<p class="wide small mute">Micro.blog → Account → App tokens. Works with any IndieWeb site's Micropub endpoint.</p><p class="wide"><button class="btn primary">Connect</button></p></form>
<form class="card form" data-kind="wordpress"><h3 class="wide">WordPress</h3><label class="wide">Site<input name="site" placeholder="https://blog.example.com" required></label>
<label class="wide">Username<input name="username" required></label><label class="wide">Application password<input name="app_password" required placeholder="xxxx xxxx xxxx xxxx"></label>
<p class="wide small mute">WordPress: Users → Profile → Application Passwords.</p><p class="wide"><button class="btn primary">Connect</button></p></form>
<form class="card form" data-kind="ghost"><h3 class="wide">Ghost</h3><label class="wide">Site<input name="site" placeholder="https://example.ghost.io" required></label>
<label class="wide">Admin API key<input name="admin_key" required placeholder="id:secret"></label>
<p class="wide small mute">Ghost: Settings → Integrations → Add custom integration.</p><p class="wide"><button class="btn primary">Connect</button></p></form>
<form class="card form" data-kind="webhook"><h3 class="wide">Webhook</h3>
<label class="wide">For<select name="preset"><option value="custom">Custom (any URL)</option><option value="zapier">Zapier (Catch Hook)</option><option value="make">Make (Custom webhook)</option><option value="n8n">n8n (Webhook node)</option><option value="pipedream">Pipedream (HTTP trigger)</option></select></label>
<label class="wide">URL<input name="url" placeholder="https://hooks.example.com/articles" required></label>
<label class="wide">Name<input name="name" placeholder="My CMS"></label>
<p class="wide small mute">Signed JSON POST with the title, Markdown and HTML; route it from Zapier, Make, n8n or Pipedream to Medium, Blogger, Notion, Webflow and the rest. See <a href="/docs#webhooks">docs</a>.</p><p class="wide"><button class="btn primary">Add</button></p></form></div>`;
  view.onclick = async (e) => {
    const del = e.target.dataset?.del;
    if (!del) return;
    await api(`/integrations/${del}`, { method: 'DELETE' });
    publishView();
  };
  view.querySelectorAll('form[data-kind]').forEach((f) => {
    f.onsubmit = async (e) => {
      e.preventDefault();
      try {
        const r = await api('/integrations', { method: 'POST', body: { kind: f.dataset.kind, ...Object.fromEntries(new FormData(f)) } });
        if (r.signing_secret) alert(`Webhook signing secret (shown once):\n\n${r.signing_secret}`);
        toast('Connected');
        publishView();
      } catch (err) { toast(err.message, true); }
    };
  });
}

/* ---------------------------------------------------------------- account -- */
async function accountView() {
  await refreshMe();
  const m = me;
  const notice = new URLSearchParams(location.search).get('notice');
  view.innerHTML = `<h1>Account</h1>${notice ? `<p class="card ok">${esc(notice)}</p>` : ''}
<div class="card balance"><p class="big">${fmt(m.account.words)} <small>words</small></p>
<p class="mute">${esc(m.account.name)} · ${m.account.coinpay ? 'signed in with CoinPay' : 'trial account in this browser'}${!m.account.coinpay && m.coinpay_signin ? ' · <a href="/auth/coinpay?next=/app%23account">Sign in with CoinPay to keep it everywhere</a>' : ''}</p></div>
<h2>Add words</h2><div class="packs">${G.packs.map((p, i) => `<div class="pack${i === 1 ? ' featured' : ''}"><h3>${esc(p.label)}</h3><p class="price">$${p.cents / 100}</p><p><b>${fmt(p.words)}</b> words</p><p class="mute small">${esc(p.blurb)}</p><button class="btn primary" data-pack="${p.id}"${m.topups ? '' : ' disabled title="Payments are being switched on"'}>Buy with CoinPay</button></div>`).join('')}</div>
<div class="grid2"><div class="card"><h3>API keys</h3><ul>${m.keys.map((k) => `<li><code>${esc(k.id)}…</code> ${esc(k.label)} <span class="mute small">${k.last_used ? `used ${ago(k.last_used)}` : 'never used'}</span> <button class="btn small" data-revoke="${esc(k.id)}">Revoke</button></li>`).join('')}</ul>
<button class="btn" id="nk">New API key</button><div id="newkey"></div>
<p class="small mute">Use it as <code>Authorization: Bearer gw_…</code> with the <a href="/docs">API</a> and <a href="/docs#mcp">MCP</a>, or run <code>curl -fsSL ${esc(G.site)}install.sh | sh</code> then <code>ghostwriter login</code>.</p></div>
<div class="card"><h3>Recent activity</h3><table class="list small"><tbody>${m.ledger.map((l) => `<tr><td>${l.delta > 0 ? '+' : ''}${fmt(l.delta)}</td><td>${esc(l.note || l.reason)}</td><td class="mute">${ago(l.at)}</td></tr>`).join('')}</tbody></table></div></div>
<p><a class="btn" href="/signout">Sign out of this browser</a></p>`;
  view.onclick = async (e) => {
    const pack = e.target.dataset?.pack;
    const rev = e.target.dataset?.revoke;
    if (pack) {
      try { const r = await api('/topup', { method: 'POST', body: { pack } }); location.href = r.url; } catch (err) { toast(err.message, true); }
    } else if (rev) {
      if (!confirm('Revoke this key? Anything using it stops working.')) return;
      await api(`/keys/${rev}`, { method: 'DELETE' });
      accountView();
    } else if (e.target.id === 'nk') {
      const r = await api('/keys', { method: 'POST', body: { label: 'api key' } });
      $('#newkey').innerHTML = `<p>Copy it now, it is shown once:</p><pre><code>${esc(r.key)}</code></pre>`;
    }
  };
}

/* ----------------------------------------------------------------- router -- */
async function route() {
  clearInterval(timer);
  view.onclick = null;
  const [page, id, sub] = (location.hash.slice(1) || 'write').split('/');
  document.querySelectorAll('#tabs a').forEach((a) => a.toggleAttribute('aria-current', a.getAttribute('href') === `#${page}` || (page === 'article' && a.getAttribute('href') === '#articles') || (page === 'brand' && a.getAttribute('href') === '#brands')));
  const err = new URLSearchParams(location.search).get('signin_error');
  if (err) toast(err, true);
  if (!me) await refreshMe();
  if (!me) return welcome();
  try {
    if (page === 'articles') await articlesView();
    else if (page === 'article') await articleView(id, sub || 'preview');
    else if (page === 'ideas') ideasView();
    else if (page === 'chat') await chatView(id);
    else if (page === 'brands') await brandsView();
    else if (page === 'brand') await brandView(id);
    else if (page === 'publish') await publishView();
    else if (page === 'account') await accountView();
    else await writeView();
  } catch (e) {
    view.innerHTML = `<p class="card bad">${esc(e.message)}</p>`;
  }
  window.scrollTo(0, 0);
}
addEventListener('hashchange', route);
route();
