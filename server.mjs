import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { FinanceStore } from './src/store.mjs';
import { parseBankEmail } from './src/classifier.mjs';

const execFileAsync = promisify(execFile);
const rootDir = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(rootDir, 'public');

// Load .env if present
const envFile = path.join(rootDir, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function readBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > limitBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function runPluggableAgent(question, monthView, store, currencyOverride = '') {
  const backend = (process.env.FINANCE_AGENT_BACKEND || 'local').toLowerCase();
  const activeCurrency = currencyOverride || monthView.currency;
  const contextSummary = JSON.stringify({
    month: monthView.month,
    currency: activeCurrency,
    totals: monthView.totals,
    stats: monthView.stats,
    categories: monthView.nonRecurringCategories.map((c) => ({
      category: c.label,
      total: c.total,
      count: c.count,
      subcategories: c.subcategories,
    })),
    monthlyHistory: monthView.monthlyHistory,
  });

  if (backend === 'local' || !backend) {
    return {
      backend: 'local-deterministic',
      reply: store.answerQuestion(question, monthView.month, activeCurrency),
    };
  }

  const prompt = `You are a concise personal finance assistant. Answer using only this ledger snapshot:\n${contextSummary}\n\nQuestion: ${question}`;

  if (['claude', 'codex', 'gemini'].includes(backend)) {
    try {
      const args = backend === 'claude' ? ['-p', prompt] : [prompt];
      const { stdout } = await execFileAsync(backend, args, { timeout: 45000 });
      return { backend, reply: stdout.trim() || store.answerQuestion(question, monthView.month, activeCurrency) };
    } catch {
      return {
        backend: `${backend}-fallback-local`,
        reply: store.answerQuestion(question, monthView.month, activeCurrency),
      };
    }
  }

  if (backend === 'openai' && process.env.OPENAI_API_KEY) {
    try {
      const r = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (r.ok) {
        const j = await r.json();
        const text = j.choices?.[0]?.message?.content?.trim();
        if (text) return { backend: 'openai', reply: text };
      }
    } catch {
      // fall back cleanly
    }
  }

  if (backend === 'ollama') {
    try {
      const base = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
      const r = await fetch(`${base}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: process.env.OLLAMA_MODEL || 'qwen2.5:7b',
          prompt,
          stream: false,
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (r.ok) {
        const j = await r.json();
        if (j.response) return { backend: 'ollama', reply: String(j.response).trim() };
      }
    } catch {
      // fall back cleanly
    }
  }

  return {
    backend: 'local-deterministic',
    reply: store.answerQuestion(question, monthView.month, activeCurrency),
  };
}

export function createServer({ demo = process.env.FINANCE_DEMO === '1' } = {}) {
  const store = new FinanceStore(rootDir, { demo });

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    try {
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, demo, currency: store.state.currency });
      }

      if (pathname === '/api/finance' && req.method === 'GET') {
        const month = url.searchParams.get('month') || '';
        return sendJson(res, 200, store.getMonthView(month));
      }

      if (pathname === '/api/finance/refresh' && req.method === 'POST') {
        const month = url.searchParams.get('month') || '';
        const report = store.refreshFromInbox();
        return sendJson(res, 200, { report, view: store.getMonthView(month) });
      }

      if (pathname === '/api/finance/parse-email' && req.method === 'POST') {
        const body = await readBody(req);
        const parsed = parseBankEmail(body, store.config, store.merchantCache, store.state.recurring);
        if (body.commit && !parsed.skipped) {
          const ingest = store.ingestEmails([body]);
          return sendJson(res, 200, { parsed, ingest, view: store.getMonthView(body.month || '') });
        }
        return sendJson(res, 200, { parsed });
      }

      if (pathname === '/api/finance/import-csv' && req.method === 'POST') {
        const body = await readBody(req);
        const result = store.importCsv(body.csv || '');
        return sendJson(res, 200, { result, view: store.getMonthView(body.month || '') });
      }

      if (pathname === '/api/finance/items' && req.method === 'POST') {
        const body = await readBody(req);
        const item = store.addItem(body);
        return sendJson(res, 201, { item, view: store.getMonthView(body.month || '') });
      }

      if (pathname.startsWith('/api/finance/items/') && req.method === 'PATCH') {
        const id = decodeURIComponent(pathname.slice('/api/finance/items/'.length));
        const body = await readBody(req);
        const item = store.editItem(id, body);
        return sendJson(res, item ? 200 : 404, { item, view: store.getMonthView(body.month || url.searchParams.get('month') || '') });
      }

      if (pathname.startsWith('/api/finance/items/') && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/finance/items/'.length));
        const removed = store.deleteItem(id);
        return sendJson(res, removed ? 200 : 404, { removed, view: store.getMonthView(url.searchParams.get('month') || '') });
      }

      if (pathname === '/api/finance/settings' && req.method === 'PATCH') {
        const body = await readBody(req);
        if (body.currency) store.setCurrency(body.currency);
        return sendJson(res, 200, {
          currency: store.state.currency,
          view: store.getMonthView(body.month || url.searchParams.get('month') || ''),
        });
      }

      if (pathname === '/api/finance/chat' && req.method === 'POST') {
        const body = await readBody(req);
        const monthView = store.getMonthView(body.month || '');
        const answer = await runPluggableAgent(body.question || '', monthView, store, body.currency || '');
        return sendJson(res, 200, { ...answer, view: store.getMonthView(body.month || '') });
      }

      // Static files from public/
      const rel = pathname === '/' ? '/index.html' : pathname;
      const safePath = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(publicDir, safePath);
      if (fullPath.startsWith(publicDir) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const ext = path.extname(fullPath);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Request failed' });
    }
  });
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const port = Number(process.env.PORT) || 4310;
  const host = process.env.HOST || '127.0.0.1';
  const server = createServer();
  server.listen(port, host, () => {
    console.log(`Personal Finance Tracker v1 running at http://${host}:${port}`);
  });
}
