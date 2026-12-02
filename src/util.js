import { createHash, randomBytes } from 'node:crypto';

/** An error whose message is safe to show the caller, with an HTTP status. */
export class GwError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const ALPHA = 'abcdefghijkmnpqrstuvwxyz23456789';
export const newId = (n = 12) => Array.from(randomBytes(n), (b) => ALPHA[b % ALPHA.length]).join('');
export const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
export const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
export const str = (v, max = 500) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);

/** Words in a piece of Markdown or plain text (markup and URLs are not words). */
export function countWords(text) {
  const s = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\]\([^)]*\)/g, '] ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[#>*_`|[\]-]+/g, ' ');
  const m = s.match(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*/gu);
  return m ? m.length : 0;
}

export const slugify = (s) => String(s || '')
  .normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'article';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
