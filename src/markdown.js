/**
 * Markdown -> HTML with raw HTML escaped and only safe link/image schemes.
 * Article text comes from a model that read other people's pages, so it is
 * untrusted: it must not be able to put a script on our origin or a CMS.
 */
import { Marked } from 'marked';
import { esc } from './util.js';

const okHref = (h) => /^(https?:|mailto:|\/(?!\/)|#)/i.test(String(h || '').trim());

const md = new Marked({ gfm: true, async: false });
md.use({
  renderer: {
    html({ text }) {
      return esc(text);
    },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      if (!okHref(href)) return inner;
      const ext = /^https?:/i.test(href) ? ' rel="noopener"' : '';
      return `<a href="${esc(href)}"${title ? ` title="${esc(title)}"` : ''}${ext}>${inner}</a>`;
    },
    image({ href, title, text }) {
      if (!/^https?:/i.test(String(href || ''))) return esc(text);
      return `<img src="${esc(href)}" alt="${esc(text)}"${title ? ` title="${esc(title)}"` : ''} loading="lazy">`;
    },
  },
});

export const renderMarkdown = (s) => md.parse(String(s || ''));
