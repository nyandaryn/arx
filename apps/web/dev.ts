/**
 * Development server for the web vault with hot reload (`bun run dev:web`). Serves the app on :4091 and
 * forwards /api to the API server (`bun run dev`, :4090). The extension download comes from the last
 * production build (`bun run build:web`).
 */
import { join } from 'node:path';
import index from './index.html';

const API = process.env.ARX_API ?? 'http://127.0.0.1:4090';

const server = Bun.serve({
  port: Number(process.env.ARX_WEB_PORT ?? 4091),
  hostname: '127.0.0.1',
  development: { hmr: true, console: true },
  routes: {
    '/api/*': (req) => {
      const url = new URL(req.url);
      return fetch(`${API}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        redirect: 'manual',
      });
    },
    '/downloads/*': async (req) => {
      const name = new URL(req.url).pathname.split('/').pop() ?? '';
      const file = Bun.file(join(import.meta.dir, 'dist/downloads', name));
      return (await file.exists()) ? new Response(file) : new Response('not built', { status: 404 });
    },
    '/*': index,
  },
});

console.log(`web vault dev server: ${server.url}`);
