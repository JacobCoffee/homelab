'use strict';

const { createServer } = require('node:http');
const { readFileSync } = require('node:fs');
const { serveSegment } = require('./compatibility.cjs');

const cinema = process.env.CINEMA_ORIGIN || 'http://cinema.media.svc.cluster.local:8100';
const assets = new Map([
    ['/', ['text/html; charset=utf-8', readFileSync(`${__dirname}/index.html`)]],
    ['/style.css', ['text/css', Buffer.concat(['style', 'streaming', 'party', 'preferences', 'episodes']
        .map(name => readFileSync(`${__dirname}/${name}.css`)))]],
    ['/patch.png', ['image/png', readFileSync(`${__dirname}/patch.png`)]],
    ['/player.js', ['text/javascript', readFileSync('dist/player.js')]],
    ['/youtube', ['text/html; charset=utf-8', readFileSync(`${__dirname}/youtube.html`)]],
    ['/youtube.js', ['text/javascript', readFileSync(`${__dirname}/youtube.js`)]],
    ['/youtube.css', ['text/css', readFileSync(`${__dirname}/youtube.css`)]],
]);

createServer((req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
    const path = req.url.split('?', 1)[0];
    if (path === '/healthz') return res.writeHead(200).end();
    if (path.startsWith('/api/compat/')) {
        if (req.method !== 'GET') return res.writeHead(405).end();
        return serveSegment(req, res, cinema).catch(error => {
            if (res.destroyed) return;
            console.warn('Compatibility stream failed:', error.name);
            if (res.headersSent) res.destroy();
            else res.writeHead(502).end();
        });
    }
    const asset = assets.get(path);
    if (!asset) return res.writeHead(404).end();
    const [type, content] = asset;
    if (path === '/youtube') {
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; " +
            "object-src 'none'; script-src 'self' https://www.youtube.com https://s.ytimg.com; " +
            "frame-src https://www.youtube.com https://www.youtube-nocookie.com; img-src 'self' https://i.ytimg.com");
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': content.length });
    res.end(req.method === 'HEAD' ? undefined : content);
}).listen(8101);
