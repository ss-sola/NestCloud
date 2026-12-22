import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// A real local HTTP server with a minimal Koa-compatible router for the probe.
export async function createProject(root: string) {
  const router = path.join(root, 'node_modules', '@koa', 'router');
  await mkdir(router, { recursive: true });
  await mkdir(path.join(root, 'src'));
  await Promise.all([
    writeFile(path.join(root, 'package.json'), '{"type":"module"}'),
    writeFile(path.join(router, 'package.json'), '{"type":"module","main":"index.js"}'),
    // Only this HTTP router contract is needed by the test application.
    writeFile(
      path.join(router, 'index.js'),
      `
      export default class Router {
        constructor({prefix}) { this.prefix = prefix; this.routes = new Map() }
        get(path, handle) { this.routes.set('GET ' + this.prefix + path, handle) }
      }`,
    ),
    writeFile(
      path.join(root, 'src/index.ts'),
      `
      import http from 'node:http';
      import Router from '@koa/router';
      const router = new Router({prefix: '/math'});
      const double = (n: number) => n * 2;
      class MathLogic { static apply(n: number) { return double(n) } }
      router.get('/double', (n: number) => MathLogic.apply(n));
      http.createServer((req, res) => {
        const handle = router.routes.get(req.method + ' ' + req.url);
        res.end(JSON.stringify({ value: handle?.(6), inherited: !!process.env.PROBE_TEST_SECRET }));
      }).listen(0, '127.0.0.1');
    `,
    ),
  ]);
}
