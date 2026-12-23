const { readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { createCatalog } = require('./catalog.cjs');
const { describe, createRequester, loadCollection, MCU } = require('./films.cjs');

const origin = 'https://collections.z7x.org';
const base = 'http://seerr.media.svc.cluster.local:5055/api/v1';
const files = new Map([
    ['/', ['text/html; charset=utf-8', readFileSync(`${__dirname}/index.html`)]],
    ['/style.css', ['text/css', readFileSync(`${__dirname}/style.css`)]],
    ['/browser.js', ['text/javascript', readFileSync(`${__dirname}/browser.js`)]],
]);

async function seerr(path, body) {
    const response = await fetch(base + path, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'X-Api-Key': process.env.SEERR_API_KEY, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error('Seerr unavailable'), { status: response.status });
    }
    return response.json();
}

function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

function server(catalog, upstream) {
    const request = createRequester({ seerr: upstream, remember: summary => catalog.remember(summary) });
    let genres;
    return createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' https://image.tmdb.org; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
        try {
            const { pathname, searchParams: params } = new URL(req.url, origin);
            const id = pathname === `/api/collections/${MCU.id}` ? MCU.id :
                Number(/^\/api\/collections\/([1-9]\d{0,9})$/.exec(pathname)?.[1]);
            if (req.method === 'POST' && id) {
                // The gateway authenticates admins. A site open in another tab must
                // not be able to spend that admin session on a bulk download.
                if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') {
                    return json(res, 403, { error: 'Submit requests from Collections.' });
                }
                let raw = '';
                req.setEncoding('utf8');
                for await (const chunk of req) {
                    raw += chunk;
                    if (raw.length > 8192) return json(res, 413, { error: 'Too many movie IDs.' });
                }
                let input;
                try { input = JSON.parse(raw); }
                catch { return json(res, 400, { error: 'Invalid request.' }); }
                return json(res, 200, await request(id, input?.ids));
            }
            if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
            if (pathname === '/healthz') return res.writeHead(200).end();
            const asset = files.get(pathname);
            if (asset) return res.writeHead(200, { 'Content-Type': asset[0] }).end(asset[1]);
            if (pathname === '/api/genres') {
                genres ??= await upstream('/genres/movie');
                return json(res, 200, genres);
            }
            if (pathname === '/api/collections') {
                const q = (params.get('q') || '').trim();
                const page = Number(params.get('page') || 1);
                const genre = Number(params.get('genre') || 0);
                const status = params.get('status') || 'all';
                const sort = params.get('sort') || 'popular';
                if (q.length > 100 || !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(genre) || genre < 0 ||
                    !['all', 'partial', 'complete', 'unowned', 'missing'].includes(status) ||
                    !['popular', 'title', 'size', 'completion'].includes(sort)) {
                    return json(res, 400, { error: 'Invalid filter. Clear the filters and try again.' });
                }
                return json(res, 200, await catalog.list({ q, genre, status, sort, page }));
            }
            if (id) {
                const summary = describe(await loadCollection(upstream, id));
                if (summary && summary.id === id) {
                    catalog.remember(summary);
                    return json(res, 200, summary);
                }
            }
            return json(res, 404, { error: 'Collection not found.' });
        } catch (error) {
            if (error.status === 409) return json(res, 409, { error: 'Another request is running. Please wait and try again.' });
            if (error.status === 400) return json(res, 400, { error: 'The selection changed. Reopen the collection to refresh it.' });
            console.warn('Collections upstream:', error.status ?? error.code ?? error.name);
            return json(res, 502, { error: 'Could not reach Seerr. Reopen the collection to check its status.' });
        }
    });
}

if (require.main === module) {
    if (!process.env.SEERR_API_KEY) throw new Error('SEERR_API_KEY is required');
    const catalog = createCatalog({ seerr, dir: '/cache' });
    catalog.start();
    server(catalog, seerr).listen(8080);
}

module.exports = { server };
