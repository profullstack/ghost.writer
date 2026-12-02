import { readFileSync } from 'node:fs';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
/** Cache-busting id for static assets: changes on every deploy (process start). */
export const ASSET_V = `${VERSION}-${Date.now().toString(36)}`;
export const SITE = (process.env.SITE_URL || 'https://ghost.writer.pit.world/').replace(/\/?$/, '/');
export const HOST = new URL(SITE).host;
export const NAME = 'ghost.writer';
