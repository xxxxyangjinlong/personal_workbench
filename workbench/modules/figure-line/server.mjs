import http from 'node:http';
import { readFileSync, createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexClient } from '../../server/codex-client.mjs';
import {
  currentStatus, imagePathFor, meta, publishReady, startDraft,
} from './figure-line.mjs';
import { getXhsLoginQr } from './xhs-publish.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.FIGURE_PORT || 8791);
const PAGE_FILE = path.join(__dirname, 'page.html');
const AUTO_PUBLISH_TICK_MS = 30 * 1000;
const codex = new CodexClient({ wsUrl: process.env.APP_SERVER_WS || '' });
codex.start().catch((error) => console.error('[figure-line] app-server 连接失败:', error.message));
function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}

async function guard(res, fn) {
  try { await fn(); }
  catch (error) {
    console.error('[figure-line]', error?.stack || error);
    if (!res.headersSent) json(res, 500, { ok: false, error: String(error?.message || error) });
    else res.end();
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = url.pathname;
  if (route === '/page' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(readFileSync(PAGE_FILE));
    return;
  }
  if (route === '/health' && req.method === 'GET') {
    json(res, 200, { ok: true, service: 'figure-line', codexReady: codex.ready });
    return;
  }
  if (route === '/indicator' && req.method === 'GET') {
    await guard(res, async () => json(res, 200, meta()));
    return;
  }
  if (route === '/api/figure-line/status' && req.method === 'GET') {
    await guard(res, async () => json(res, 200, currentStatus()));
    return;
  }
  if (route === '/api/figure-line/image' && req.method === 'GET') {
    const file = imagePathFor(url.searchParams.get('date'), url.searchParams.get('name'));
    if (!file) { json(res, 404, { ok: false, error: 'image not found' }); return; }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    createReadStream(file).pipe(res);
    return;
  }
  if (route === '/api/figure-line/draft' && req.method === 'POST') {
    await guard(res, async () => {
      const input = await body(req);
      json(res, 200, await startDraft({ codex, force: !!input.force }));
    });
    return;
  }
  if (route === '/api/figure-line/publish' && req.method === 'POST') {
    await guard(res, async () => {
      const input = await body(req);
      json(res, 200, await publishReady({ force: !!input.force }));
    });
    return;
  }
  if (route === '/api/figure-line/login-qr' && req.method === 'POST') {
    await guard(res, async () => json(res, 200, { ok: true, ...(await getXhsLoginQr()) }));
    return;
  }
  if (route === '/jobs/draft' && req.method === 'POST') {
    await guard(res, async () => json(res, 200, await startDraft({ codex, scheduled: true })));
    return;
  }
  if (route === '/jobs/publish' && req.method === 'POST') {
    await guard(res, async () => json(res, 200, await publishReady()));
    return;
  }
  json(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[figure-line] 已启动 http://127.0.0.1:${PORT}`);
});

setInterval(async () => {
  try {
    const result = await publishReady();
    if (result?.published) console.log(`[figure-line] 发布任务完成：第 ${result.published.index} 期 ${result.published.person}`);
    else if (result?.ok === false) console.error(`[figure-line] 发布任务失败：${result.error}`);
  } catch (error) {
    console.error('[figure-line] 自动发布循环异常：', error?.stack || error);
  }
}, AUTO_PUBLISH_TICK_MS);

