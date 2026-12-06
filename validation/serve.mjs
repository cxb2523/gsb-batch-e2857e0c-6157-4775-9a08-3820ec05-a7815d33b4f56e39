// Static file server + report sink for the browser E2E harness.
// Usage: node validation/serve.mjs
// Serves the repository root (so `js/` and `worklets` resolve) and listens for
// the harness' POST /report. No external resources are fetched.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 8756);

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml'
};

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    if (req.method === 'POST' && url.pathname === '/report') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
            console.log('REPORT_BEGIN');
            console.log(body);
            console.log('REPORT_END');
            setTimeout(() => server.close(() => process.exit(0)), 50);
        });
        return;
    }

    const rel = url.pathname === '/' ? 'validation/e2e.html' : url.pathname.replace(/^\/+/, '');
    // Keep the served file inside the repo root.
    if (rel.includes('..')) {
        res.writeHead(400).end('bad path');
        return;
    }
    const filePath = path.join(root, rel);
    fs.readFile(filePath, (err, data) => {
        if (err) {
            res.writeHead(404).end('not found');
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Cache-Control': 'no-store'
        });
        res.end(data);
    });
});

server.listen(port, '127.0.0.1', () => {
    console.log(`Serving ${root} on http://127.0.0.1:${port}/`);
});
