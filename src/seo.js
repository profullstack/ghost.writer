/**
 * An on-page SEO score for a Markdown article, deterministic and free.
 *
 * It checks what an editor would: the keyword where it matters (title, intro,
 * a subheading, meta description, slug), length against the competition,
 * structure (subheadings, lists, short paragraphs), links in and out, coverage
 * of the terms competing pages share, and readability (Flesch reading ease).
 */
import { countWords } from './util.js';

const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const has = (hay, needle) => !!needle && ` ${norm(hay)} `.includes(` ${norm(needle)} `);

function syllables(word) {
  const w = word.toLowerCase().replace(/[^a-z]/g, '');
  if (!w) return 0;
  if (w.length <= 3) return 1;
  const m = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '').match(/[aeiouy]{1,2}/g);
  return Math.max(1, m ? m.length : 1);
}

/** Flesch reading ease of plain text (higher is easier; 60-70 is plain English). */
export function readingEase(text) {
  const sentences = String(text).split(/[.!?]+(?:\s|$)/).filter((s) => /[a-z]/i.test(s));
  const words = String(text).match(/[a-z][a-z'-]*/gi) || [];
  if (!sentences.length || words.length < 30) return null;
  const syl = words.reduce((n, w) => n + syllables(w), 0);
  return Math.round(206.835 - 1.015 * (words.length / sentences.length) - 84.6 * (syl / words.length));
}

/** Split Markdown into what the checks need. */
export function analyze(markdown) {
  const md = String(markdown || '');
  const lines = md.split('\n');
  const headings = lines.filter((l) => /^#{1,6}\s/.test(l)).map((l) => ({ level: l.match(/^#+/)[0].length, text: l.replace(/^#+\s*/, '').trim() }));
  const links = [...md.matchAll(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g)].map((m) => ({ text: m[1], url: m[2] }));
  const lists = lines.filter((l) => /^\s*([-*+]|\d+\.)\s/.test(l)).length;
  const paragraphs = md.split(/\n{2,}/).map((p) => p.trim()).filter((p) => p && !/^(#|[-*+]\s|\d+\.\s|>|\||```)/.test(p));
  const plain = md.replace(/```[\s\S]*?```/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/^#+\s.*$/gm, ' ').replace(/[*_`>|#-]/g, ' ');
  const firstPara = paragraphs[0] || '';
  return { headings, links, lists, paragraphs, plain, firstPara, words: countWords(md) };
}

/**
 * score({ markdown, keyword, title, meta_description, slug, target_words, terms, site })
 * -> { score: 0-100, grade, checks: [{id, ok, weight, label, detail}], stats }
 */
export function scoreArticle({ markdown, keyword, title, meta_description: meta, slug, target_words: target, terms = [], site = '' }) {
  const a = analyze(markdown);
  const kw = String(keyword || '').trim();
  const kwCount = kw ? (` ${norm(a.plain)} `.split(` ${norm(kw)} `).length - 1) : 0;
  const density = a.words ? (kwCount * Math.max(1, kw.split(/\s+/).length)) / a.words * 100 : 0;
  const h2 = a.headings.filter((h) => h.level === 2);
  let siteHost = '';
  try { siteHost = site ? new URL(/^https?:/.test(site) ? site : `https://${site}`).host.replace(/^www\./, '') : ''; } catch { siteHost = ''; }
  const isInternal = (u) => u.startsWith('/') || (siteHost && u.includes(siteHost));
  const internal = a.links.filter((l) => isInternal(l.url)).length;
  const external = a.links.filter((l) => /^https?:/.test(l.url) && !isInternal(l.url)).length;
  const longParas = a.paragraphs.filter((p) => countWords(p) > 120).length;
  const ease = readingEase(a.plain);
  const covered = terms.filter((t) => has(a.plain, t.term || t));
  const coverage = terms.length ? covered.length / terms.length : null;
  const want = Number(target) || 0;

  const checks = [
    { id: 'kw_title', weight: 12, ok: has(title, kw), label: 'Keyword in the title', detail: title ? `“${title}”` : 'no title' },
    { id: 'kw_intro', weight: 10, ok: has(a.firstPara, kw), label: 'Keyword in the first paragraph' },
    { id: 'kw_heading', weight: 8, ok: h2.some((h) => has(h.text, kw)) || a.headings.some((h) => kw.split(/\s+/).filter((w) => w.length > 3).every((w) => has(h.text, w))), label: 'Keyword (or its words) in a subheading' },
    { id: 'kw_meta', weight: 6, ok: has(meta, kw), label: 'Keyword in the meta description' },
    { id: 'meta_len', weight: 5, ok: !!meta && meta.length >= 110 && meta.length <= 165, label: 'Meta description 110-165 characters', detail: `${(meta || '').length} characters` },
    { id: 'title_len', weight: 5, ok: !!title && title.length >= 30 && title.length <= 65, label: 'Title 30-65 characters', detail: `${(title || '').length} characters` },
    { id: 'slug', weight: 4, ok: !!slug && slug.length <= 75 && kw.split(/\s+/).filter((w) => w.length > 2).some((w) => slug.includes(norm(w).replace(/ /g, '-'))), label: 'Short slug with the keyword', detail: slug || '' },
    { id: 'density', weight: 6, ok: density >= 0.3 && density <= 2.5, label: 'Keyword density 0.3-2.5%', detail: `${density.toFixed(2)}% (${kwCount} uses)` },
    { id: 'length', weight: 10, ok: want ? a.words >= want * 0.85 : a.words >= 900, label: want ? `Length near the target (${want.toLocaleString('en-US')} words)` : 'At least 900 words', detail: `${a.words.toLocaleString('en-US')} words` },
    { id: 'structure', weight: 8, ok: h2.length >= 3, label: 'At least 3 subheadings (H2)', detail: `${h2.length} H2` },
    { id: 'lists', weight: 4, ok: a.lists >= 3, label: 'Uses lists for scannable points', detail: `${a.lists} list items` },
    { id: 'paragraphs', weight: 4, ok: longParas === 0, label: 'No wall-of-text paragraphs (over 120 words)', detail: longParas ? `${longParas} long` : '' },
    { id: 'external', weight: 5, ok: external >= 2, label: 'Cites at least 2 outside sources', detail: `${external} outbound links` },
    { id: 'internal', weight: 5, ok: !siteHost || internal >= 2, label: siteHost ? 'At least 2 internal links' : 'Internal links (add a brand with a site to check)', detail: siteHost ? `${internal} internal links` : '' },
    { id: 'readability', weight: 4, ok: ease == null || ease >= 45, label: 'Readable (Flesch reading ease 45+)', detail: ease == null ? '' : `${ease}` },
  ];
  if (coverage != null) checks.push({ id: 'terms', weight: 12, ok: coverage >= 0.5, label: 'Covers the terms competing pages share (half or more)', detail: `${covered.length}/${terms.length}`, missing: terms.filter((t) => !covered.includes(t)).map((t) => t.term || t).slice(0, 15) });

  const total = checks.reduce((n, c) => n + c.weight, 0);
  const got = checks.reduce((n, c) => n + (c.ok ? c.weight : 0), 0);
  const score = Math.round((got / total) * 100);
  return {
    score,
    grade: score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : 'D',
    checks,
    stats: { words: a.words, h2: h2.length, headings: a.headings.length, links_internal: internal, links_external: external, keyword_uses: kwCount, density: Number(density.toFixed(2)), reading_ease: ease, terms_covered: covered.length, terms_total: terms.length },
  };
}
