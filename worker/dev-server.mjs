/* ==========================================================================
   Local Development Server for Cloudflare Worker + D1 (Node.js 22+)
   Runs worker/src/index.js locally on http://localhost:8787 using real
   SQLite (worker/.local-auth.sqlite) and local database/*.json files so you
   can test Sign In, Register, Approval, Admin, and My Account on localhost.
   ========================================================================== */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker from './src/index.js';

const PORT = Number(process.env.PORT || 8787);
const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const DB_PATH = path.resolve(import.meta.dirname, '.local-auth.sqlite');
const SCHEMA_PATH = path.resolve(import.meta.dirname, 'migrations/0001_init.sql');

// Initialize real SQLite database with the D1 schema
const sqlite = new DatabaseSync(DB_PATH);
sqlite.exec(fs.readFileSync(SCHEMA_PATH, 'utf-8'));

const makeStmt = (sql, params = []) => ({
  bind: (...args) => makeStmt(sql, args),
  first: async () => sqlite.prepare(sql).get(...params) ?? null,
  all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
  run: async () => {
    sqlite.prepare(sql).run(...params);
    return { success: true };
  },
});

const localD1 = {
  prepare: (sql) => makeStmt(sql),
  batch: async (stmts) => {
    const out = [];
    for (const s of stmts) out.push(await s.run());
    return out;
  },
};

// Local filesystem shim for GitHub Contents API during localhost dev
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== 'api.github.com') {
    return originalFetch(url, options);
  }

  if (u.pathname.includes('/commits')) {
    return new Response(
      JSON.stringify([
        {
          sha: 'localdev0000000',
          html_url: 'https://github.com/joshuajoven001-crypto/family-tree',
          commit: {
            message: 'Local development mode (commits go to GitHub when deployed to Cloudflare)',
            author: { name: 'Local Dev', date: new Date().toISOString() },
          },
        },
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const match = u.pathname.match(/\/contents\/(.+)$/);
  const relPath = match ? decodeURIComponent(match[1]) : '';
  const absPath = path.resolve(ROOT_DIR, relPath);
  if (!absPath.startsWith(ROOT_DIR)) {
    return new Response(JSON.stringify({ message: 'Forbidden path' }), { status: 403 });
  }

  const method = (options.method || 'GET').toUpperCase();
  if (method === 'GET') {
    if (!fs.existsSync(absPath)) {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    const buf = fs.readFileSync(absPath);
    const stat = fs.statSync(absPath);
    return new Response(
      JSON.stringify({ sha: `local-${stat.mtimeMs}`, content: buf.toString('base64') }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (method === 'PUT') {
    const body = JSON.parse(options.body);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, Buffer.from(body.content, 'base64'));
    const stat = fs.statSync(absPath);
    return new Response(
      JSON.stringify({
        content: { sha: `local-${stat.mtimeMs}`, path: relPath },
        commit: { html_url: '' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  return new Response(JSON.stringify({ message: 'Unsupported' }), { status: 405 });
};

const env = {
  DB: localD1,
  LOCAL_DEV: 'true',
  ALLOWED_ORIGIN: 'http://localhost,http://127.0.0.1,http://localhost:80,http://localhost:8080',
  GITHUB_DATA_OWNER: 'local',
  GITHUB_DATA_REPO: 'family-tree',
  GITHUB_DATA_BRANCH: 'main',
  GITHUB_TOKEN: 'local-dev-fs-mode',
  INITIAL_ADMIN_SETUP_SECRET: process.env.INITIAL_ADMIN_SETUP_SECRET || 'local-dev-setup',
  SESSION_TTL_HOURS: '12',
};

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyBuf = chunks.length ? Buffer.concat(chunks) : undefined;

    const webReq = new Request(`http://localhost:${PORT}${req.url}`, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
    });

    const webRes = await worker.fetch(webReq, env);
    const headersObj = {};
    webRes.headers.forEach((v, k) => {
      headersObj[k] = v;
    });

    res.writeHead(webRes.status, headersObj);
    const ab = await webRes.arrayBuffer();
    res.end(Buffer.from(ab));
  } catch (err) {
    console.error('Local dev server error:', err);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Local dev server error' }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Family Tree local auth backend running at http://localhost:${PORT}`);
});
