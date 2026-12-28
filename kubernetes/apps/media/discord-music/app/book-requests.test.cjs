// Deterministic unit tests for book-requests.cjs. Run with: node --test book-requests.test.cjs
// Exercises the module against a local HTTP server standing in for Bindery, so the request/
// response shapes are the real wire contract, not a mocked module.
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');

async function withServer(handler, run) {
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : null;
            handler(req, body, res);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const env = process.env;
    process.env = { ...env };
    process.env.BINDERY_URL = `http://127.0.0.1:${port}`;
    process.env.BINDERY_API_KEY = 'test-key';
    delete require.cache[require.resolve('./book-requests.cjs')];
    const mod = require('./book-requests.cjs');
    try {
        await run(mod);
    } finally {
        process.env = env;
        delete require.cache[require.resolve('./book-requests.cjs')];
        await new Promise(resolve => server.close(resolve));
    }
}

function json(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(data);
}

test('search: sends the API key and the free-text term, maps results to the requested format', async () => {
    let seen;
    await withServer((req, body, res) => {
        seen = { method: req.method, url: req.url, apiKey: req.headers['x-api-key'] };
        json(res, 200, [
            { foreignBookId: 'OL1W', title: 'The Hobbit', author: { authorName: 'J.R.R. Tolkien' }, releaseDate: '1937-09-21' },
        ]);
    }, async ({ search }) => {
        const choices = await search('hobbit', { format: 'audiobook' });
        assert.equal(seen.method, 'GET');
        assert.equal(seen.apiKey, 'test-key');
        assert.match(seen.url, /^\/api\/v1\/search\/book\?term=hobbit$/);
        assert.deepEqual(choices, [{
            id: 'audiobook:OL1W',
            label: 'The Hobbit — J.R.R. Tolkien',
            detail: 'J.R.R. Tolkien · 1937',
            foreignBookId: 'OL1W',
            mediaType: 'audiobook',
        }]);
    });
});

test('search: defaults to audiobook format when none is given, and ebook is honored', async () => {
    await withServer((req, body, res) => {
        json(res, 200, [{ foreignBookId: 'OL2W', title: 'Dune' }]);
    }, async ({ search }) => {
        const [byDefault] = await search('dune');
        assert.equal(byDefault.mediaType, 'audiobook');
        const [asEbook] = await search('dune', { format: 'ebook' });
        assert.equal(asEbook.mediaType, 'ebook');
        assert.equal(asEbook.id, 'ebook:OL2W');
    });
});

test('search: a blank query never calls out and returns no choices', async () => {
    let called = false;
    await withServer((req, body, res) => {
        called = true;
        json(res, 200, []);
    }, async ({ search }) => {
        assert.deepEqual(await search(''), []);
        assert.deepEqual(await search('   '), []);
    });
    assert.equal(called, false);
});

test('search: malformed result rows are dropped, not thrown', async () => {
    await withServer((req, body, res) => {
        json(res, 200, [
            { foreignBookId: '', title: 'No id' },
            { foreignBookId: 'OL3W', title: '' },
            null,
            { foreignBookId: 'OL4W', title: 'Good Row' },
        ]);
    }, async ({ search }) => {
        const choices = await search('term');
        assert.equal(choices.length, 1);
        assert.equal(choices[0].foreignBookId, 'OL4W');
    });
});

test('search: a non-200 response throws with Bindery\'s own error text', async () => {
    await withServer((req, body, res) => {
        json(res, 502, { error: 'metadata provider unavailable' });
    }, async ({ search }) => {
        await assert.rejects(() => search('term'), /metadata provider unavailable/);
    });
});

test('approve the newly created audiobook only and search for it immediately', async () => {
    const calls = [];
    await withServer((req, body, res) => {
        calls.push([req.url, body]);
        if (calls.length === 1) json(res, 201, { ...body, id: 11, status: 'pending' });
        else json(res, 200, { id: 11, status: 'approved' });
    }, async ({ submit }) => {
        const result = await submit({ foreignBookId: 'OL1W', mediaType: 'audiobook' });
        assert.deepEqual(calls, [
            ['/api/v1/requests', { kind: 'book', foreignId: 'OL1W', mediaType: 'audiobook' }],
            ['/api/v1/requests/11/approve', { mediaType: 'audiobook', searchOnAdd: true }],
        ]);
        assert.equal(result.status, 'queued');
    });
});

test('never approve a different edition returned by the service', async () => {
    let calls = 0;
    await withServer((req, body, res) => {
        calls++;
        json(res, 201, { ...body, id: 8, foreignId: 'OL2W', status: 'pending' });
    }, async ({ submit }) => {
        await assert.rejects(submit({ foreignBookId: 'OL1W', mediaType: 'ebook' }), /unexpected request/);
        assert.equal(calls, 1);
    });
});

test('submit: an auto-approved request is queued', async () => {
    await withServer((req, body, res) => {
        json(res, 201, { id: 2, kind: 'book', foreignId: 'OL1W', mediaType: 'ebook', status: 'approved' });
    }, async ({ submit }) => {
        const result = await submit({ foreignBookId: 'OL1W', mediaType: 'ebook' });
        assert.equal(result.status, 'queued');
    });
});

test('submit: already-in-library conflict reports available and consumes no quota semantically', async () => {
    await withServer((req, body, res) => {
        json(res, 409, { error: 'This book is already in the library.' });
    }, async ({ submit }) => {
        const result = await submit({ foreignBookId: 'OL1W', mediaType: 'audiobook' });
        assert.equal(result.status, 'available');
    });
});

test('submit: already-requested conflict reports duplicate', async () => {
    await withServer((req, body, res) => {
        json(res, 409, { error: 'You have already requested this. It is waiting for an admin.' });
    }, async ({ submit }) => {
        const result = await submit({ foreignBookId: 'OL1W', mediaType: 'audiobook' });
        assert.equal(result.status, 'duplicate');
    });
});

test('submit: pending-cap and unknown-id responses fail softly instead of throwing', async () => {
    await withServer((req, body, res) => {
        json(res, 429, { error: 'too many requests waiting' });
    }, async ({ submit }) => {
        const result = await submit({ foreignBookId: 'OL1W', mediaType: 'audiobook' });
        assert.equal(result.status, 'failed');
    });
    await withServer((req, body, res) => {
        json(res, 404, { error: 'not found' });
    }, async ({ submit }) => {
        const result = await submit({ foreignBookId: 'OL404', mediaType: 'audiobook' });
        assert.equal(result.status, 'failed');
    });
});

test('submit: an unexpected status throws rather than silently succeeding', async () => {
    await withServer((req, body, res) => {
        json(res, 500, { error: 'internal server error' });
    }, async ({ submit }) => {
        await assert.rejects(() => submit({ foreignBookId: 'OL1W', mediaType: 'audiobook' }));
    });
});


test('submit: rejects a malformed choice instead of calling Bindery', async () => {
    let called = false;
    await withServer((req, body, res) => {
        called = true;
        json(res, 201, {});
    }, async ({ submit }) => {
        await assert.rejects(() => submit({}), /search\(\)/);
        await assert.rejects(() => submit({ foreignBookId: 'OL1W', mediaType: 'both' }), /search\(\)/);
    });
    assert.equal(called, false);
});
