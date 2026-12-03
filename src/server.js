import { serve } from '@hono/node-server';
import { app } from './app.js';
import { migrate } from './db.js';
import { recover } from './writer.js';
import { recoverJobs } from './jobs.js';
import { recoverImages } from './images.js';
import { NAME } from './version.js';

const port = Number(process.env.PORT || 8080);
const hostname = process.env.HOST || '0.0.0.0';

await migrate();
await recoverJobs();
await recover();
await recoverImages();
serve({ fetch: app.fetch, port, hostname }, () => {
  console.log(`${NAME} listening on http://${hostname}:${port}`);
});
