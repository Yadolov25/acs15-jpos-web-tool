#!/usr/bin/env node
/**
 * Zero-dependency static file server for the ACS-15 JPOS Web Tool.
 *
 * Web Serial (like all powerful browser APIs) requires a secure context, and
 * http://localhost counts as one - so the tool has to be served, not opened as
 * a file:// URL.
 *
 *   node server.mjs               # http://localhost:8080
 *   node server.mjs --port 9000
 *   node server.mjs --open        # also start Chrome/Edge on the URL
 *
 * Extra endpoints used by the UI:
 *   GET /api/docs   - JSON list of the HTML files in ./DOC (title, description)
 *   GET /DOC/       - plain directory listing (also works without the API)
 *
 * The process keeps running until Ctrl+C.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DOC_DIR = path.join(ROOT, 'DOC');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bin': 'application/octet-stream',
  '.hex': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.woff2': 'font/woff2',
};

function parseArgs(argv) {
  const options = { port: Number(process.env.PORT) || 8080, open: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) options.port = Number(argv[++i]);
    else if (argv[i] === '--open') options.open = true;
    else if (argv[i] === '--help' || argv[i] === '-h') options.help = true;
  }
  return options;
}

function openBrowser(url) {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const browser = candidates.find((candidate) => {
    try {
      return fs.existsSync(candidate);
    } catch {
      return false;
    }
  });
  try {
    if (browser) spawn(browser, [url], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* opening the browser is best effort */
  }
}

/* ------------------------------------------------------------------ DOC list */

function decodeEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

async function readHead(file, length = 8192) {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

function metaFromHead(head) {
  const titleMatch = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const descMatch =
    head.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) ||
    head.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);
  return {
    title: titleMatch ? decodeEntities(titleMatch[1]).trim() : '',
    description: descMatch ? decodeEntities(descMatch[1]).trim() : '',
  };
}

async function listDocuments() {
  let entries;
  try {
    entries = await fsp.readdir(DOC_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const docs = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.html?$/i.test(entry.name)) continue;
    if (entry.name.toLowerCase() === 'index.html') continue;
    const full = path.join(DOC_DIR, entry.name);
    try {
      const stat = await fsp.stat(full);
      const { title, description } = metaFromHead(await readHead(full));
      docs.push({
        name: entry.name,
        url: `DOC/${entry.name}`,
        title: title || entry.name,
        description,
        size: stat.size,
        modified: stat.mtime.toISOString(),
      });
    } catch {
      /* skip unreadable files */
    }
  }
  docs.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
  return docs;
}

/* -------------------------------------------------------------------- listing */

async function renderListing(dirUrl, dirPath) {
  const entries = await fsp.readdir(dirPath, { withFileTypes: true });
  const rows = [];
  if (dirUrl !== '/') {
    rows.push({ href: '..', name: '..', dir: true, size: 0, mtime: null });
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dirPath, entry.name);
    let stat = null;
    try {
      stat = await fsp.stat(full);
    } catch {
      /* ignore */
    }
    rows.push({
      href: encodeURIComponent(entry.name) + (entry.isDirectory() ? '/' : ''),
      name: entry.name + (entry.isDirectory() ? '/' : ''),
      dir: entry.isDirectory(),
      size: entry.isDirectory() ? 0 : stat ? stat.size : 0,
      mtime: stat ? stat.mtime.toISOString() : null,
    });
  }
  const items = rows
    .map((row) => {
      const size = row.dir ? '—' : `${(row.size / 1024).toFixed(row.size > 10240 ? 0 : 1)} KB`;
      const date = row.mtime ? new Date(row.mtime).toLocaleString('ru-RU') : '';
      return `<tr><td><a href="${row.href}">${row.name}</a></td><td>${size}</td><td>${date}</td></tr>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${dirUrl} · ACS-15</title>
<link rel="stylesheet" href="/DOC/doc.css">
<style>main{max-width:900px}table{width:100%}td:first-child{width:60%}</style>
</head><body>
<header class="docbar"><a href="/index.html">← ACS-15</a><span class="kind">Каталог ${dirUrl}</span><span class="spacer"></span><a href="/index.html#docs">Документация</a></header>
<main><h1 class="doc-title">${dirUrl}</h1>
<div class="table-wrap"><table><thead><tr><th>Имя</th><th>Размер</th><th>Изменён</th></tr></thead><tbody>
${items}
</tbody></table></div></main></body></html>`;
}

/* --------------------------------------------------------------------- server */

function createServer() {
  return http.createServer(async (req, res) => {
    let urlPath;
    try {
      urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }

    if (urlPath === '/api/docs') {
      const docs = await listDocuments();
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ directory: 'DOC', docs }));
      return;
    }

    const wantsListing = urlPath.endsWith('/');
    const dirCandidate = path.normalize(path.join(ROOT, urlPath));
    if (!dirCandidate.startsWith(ROOT)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    if (wantsListing) {
      try {
        const dirStat = await fsp.stat(dirCandidate);
        if (dirStat.isDirectory()) {
          const indexFile = path.join(dirCandidate, 'index.html');
          let hasIndex = false;
          try {
            hasIndex = (await fsp.stat(indexFile)).isFile();
          } catch {
            hasIndex = false;
          }
          if (!hasIndex) {
            const html = await renderListing(urlPath, dirCandidate);
            res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
            res.end(html);
            return;
          }
        }
      } catch {
        /* fall through to index.html handling */
      }
      urlPath += 'index.html';
    }

    const normalized = path.normalize(path.join(ROOT, urlPath));
    if (!normalized.startsWith(ROOT)) {
      res.writeHead(403).end('Forbidden');
      return;
    }

    try {
      let body = await fsp.readFile(normalized);
      const ext = path.extname(normalized).toLowerCase();
      // Let the UI know that the /api/docs endpoint is available (the Python
      // fallback server has no such endpoint, there the UI parses DOC/ instead).
      if (ext === '.html' && path.basename(normalized).toLowerCase() === 'index.html') {
        body = Buffer.from(
          body.toString('utf8').replace('name="acs15-server" content="static"', 'name="acs15-server" content="node"'),
          'utf8',
        );
      }
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 Not found');
    }
  });
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  console.log('usage: node server.mjs [--port 8080] [--open]');
  process.exit(0);
}

const server = createServer();

function listen(port, attemptsLeft = 10) {
  server.once('error', (error) => {
    if (error.code === 'EADDRINUSE' && attemptsLeft > 0) {
      console.log(`Порт ${port} занят, пробую ${port + 1}...`);
      listen(port + 1, attemptsLeft - 1);
      return;
    }
    console.error(error.message);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}/`;
    console.log('');
    console.log('  ACS-15 JPOS Web Tool');
    console.log(`  ${url}`);
    console.log('  Демо-режим без весов: ' + url + '?demo=1');
    console.log('  Документация:         ' + url + '#docs');
    console.log('');
    console.log('  Открывайте именно этот адрес в Chrome или Edge.');
    console.log('  Остановка: Ctrl+C');
    console.log('');
    if (options.open) openBrowser(url);
  });
}

listen(options.port);
