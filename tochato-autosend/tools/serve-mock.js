#!/usr/bin/env node
/**
 * serve-mock.js — dependency-free static server for the mock chat harness.
 * The extension needs a real http:// origin (file:// URLs do not match the
 * content-script patterns), so this exists purely to give it one.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', 'test', 'mock');
const PORT = Number(process.env.PORT || 8777);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png'
};

http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = path.join(ROOT, path.normalize(rel).replace(/^([/\\])+/, ''));
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found: ' + rel);
        return;
      }
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-store'
      }).end(data);
    });
  })
  .listen(PORT, () => {
    console.log(`Mock chat harness: http://localhost:${PORT}/`);
    console.log('Variants:');
    for (const v of ['plain', 'controlled', 'editable', 'iframe']) {
      console.log(`  http://localhost:${PORT}/?variant=${v}`);
    }
  });
