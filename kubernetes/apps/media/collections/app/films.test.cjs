'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { describe, createRequester } = require('./films.cjs');

function part(overrides = {}) {
    return {
        id: 1, mediaType: 'movie', adult: false, genreIds: [28], posterPath: '/p.jpg',
        title: 'Movie', releaseDate: '2001-12-19', popularity: 10, ...overrides,
    };
}

function collection(parts, overrides = {}) {
    return {
        id: 119, name: 'Collection', overview: 'An overview', posterPath: '/c.jpg',
        backdropPath: '/b.jpg', parts, ...overrides,
    };
}

test('describe: maps statuses, skips adult, dedupes genres, uses max movie popularity', () => {
    const summary = describe(collection([
        part({ id: 1, genreIds: [28, 12], popularity: 5 }),
        part({ id: 2, adult: true, popularity: 999 }),
        part({ id: 3, genreIds: [12], popularity: 40, mediaInfo: { status: 5 } }),
        part({ id: 4, mediaInfo: { status: 6 } }),
        part({ id: 5, mediaInfo: { status: 2 } }),
        part({ id: 6, mediaInfo: { status: 3 } }),
        part({ id: 7, mediaInfo: { status: 4 } }),
        part({ id: 8, mediaInfo: { status: 1 } }),
        part({ id: 9, mediaInfo: { status: 7 } }),
        part({ id: 10, mediaInfo: { status: 4, status4k: 5 } }),
    ]));

    assert.equal(summary.id, 119);
    assert.equal(summary.name, 'Collection');
    assert.deepEqual(summary.genreIds, [12, 28]);
    assert.equal(summary.popularity, 40); // adult movie excluded from popularity consideration
    assert.equal(summary.total, 9); // adult movie excluded
    assert.equal(summary.available, 2); // status 5, and status4k 5
    assert.equal(summary.blocked, 1);
    assert.equal(summary.queued, 3); // statuses 2,3,4
    assert.equal(summary.missing, 3); // no mediaInfo, status 1, status 7
    assert.equal(summary.movies.length, 9);
    assert.ok(!summary.movies.some(m => m.id === 2));
    assert.equal(summary.movies.find(m => m.id === 1).status, 'missing');
    assert.equal(summary.movies.find(m => m.id === 3).status, 'available');
});

test('describe: null artwork and missing fields become null, not undefined', () => {
    const summary = describe(collection([part({ posterPath: undefined, releaseDate: undefined })], {
        posterPath: undefined, backdropPath: undefined, overview: undefined, name: undefined,
    }));
    assert.equal(summary.posterPath, null);
    assert.equal(summary.backdropPath, null);
    assert.equal(summary.overview, null);
    assert.equal(summary.name, null);
    assert.equal(summary.movies[0].posterPath, null);
    assert.equal(summary.movies[0].releaseDate, null);
});

test('describe: returns null for invalid collections or when no safe movies remain', () => {
    assert.equal(describe(null), null);
    assert.equal(describe({}), null);
    assert.equal(describe(collection([])), null);
    assert.equal(describe(collection([part({ adult: true })])), null);
    assert.equal(describe(collection([{ mediaType: 'tv' }])), null);
});

function fixture({ collectionParts, movieHandlers = {}, requestHandler } = {}) {
    const calls = [];
    const remembered = [];
    let parts = collectionParts;
    const seerr = async (path, body) => {
        calls.push({ path, body });
        if (path === '/collection/119') return collection(parts);
        const movieMatch = path.match(/^\/movie\/(\d+)$/);
        if (movieMatch) {
            const id = Number(movieMatch[1]);
            if (movieHandlers[id]) return movieHandlers[id]();
            const existing = parts.find(p => p.id === id);
            return { id, mediaInfo: existing?.mediaInfo };
        }
        if (path === '/request') {
            if (requestHandler) return requestHandler(body);
            return { id: 1, status: 2 };
        }
        throw new Error(`unexpected path ${path}`);
    };
    const requester = createRequester({ seerr, remember: summary => remembered.push(summary) });
    return { requester, calls, remembered, setParts: next => { parts = next; } };
}

test('request: happy path requests only missing movies and remembers fresh summary', async () => {
    const { requester, remembered } = fixture({
        collectionParts: [part({ id: 1 }), part({ id: 2, mediaInfo: { status: 5 } })],
    });
    const result = await requester(119, [1, 2]);
    assert.deepEqual(result.requested, [1]);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.skipped, [2]); // already available, not re-requested
    assert.equal(remembered.length, 1);
    assert.equal(remembered[0].id, 119);
    assert.equal(remembered[0].queued, 1);
    assert.equal(remembered[0].missing, 0);
});

test('request: rejects malformed, oversized, and non-positive expectedIds with status 400', async () => {
    const { requester } = fixture({ collectionParts: [part({ id: 1 })] });
    for (const bad of [null, 'nope', {}, [1.5], [-1], [0], ['x'], [NaN]]) {
        await assert.rejects(requester(119, bad), err => err.status === 400);
    }
    await assert.rejects(requester(-5, [1]), err => err.status === 400);
    await assert.rejects(requester(119, Array.from({ length: 301 }, (_, i) => i + 1)), err => err.status === 400);
});

test('request: deduplicates repeated ids and never requests them twice', async () => {
    const { requester, calls } = fixture({ collectionParts: [part({ id: 1 })] });
    const result = await requester(119, [1, 1, 1]);
    assert.deepEqual(result.requested, [1]);
    const requestCalls = calls.filter(c => c.path === '/request');
    assert.equal(requestCalls.length, 1);
});

test('request: ignores stale and forged ids not currently missing in the real collection', async () => {
    const { requester } = fixture({
        collectionParts: [part({ id: 1 })], // only id 1 exists and is missing
    });
    // 2 is "forged" (not in collection), 3 pretend stale (also not in collection)
    const result = await requester(119, [1, 2, 3]);
    assert.deepEqual(result.requested, [1]);
    assert.deepEqual(result.skipped.sort(), [2, 3]);
});

test('request: stale id that became available between fetch and recheck is skipped, not requested', async () => {
    const { requester } = fixture({
        collectionParts: [part({ id: 1 }), part({ id: 2 })],
        movieHandlers: { 2: () => ({ id: 2, mediaInfo: { status: 5 } }) },
    });
    const result = await requester(119, [1, 2]);
    assert.deepEqual(result.requested, [1]);
    assert.deepEqual(result.skipped, [2]);
});

test('request: counts only genuine failures, handling partial failure across multiple ids', async () => {
    const { requester } = fixture({
        collectionParts: [part({ id: 1 }), part({ id: 2 }), part({ id: 3 })],
        requestHandler: body => {
            if (body.mediaId === 2) throw Object.assign(new Error('boom'), { status: 500 });
            return { id: 1, status: 2 };
        },
    });
    const result = await requester(119, [1, 2, 3]);
    assert.deepEqual(result.requested.sort(), [1, 3]);
    assert.deepEqual(result.failed, [2]);
});

test('request: a movie recheck failure (e.g. deleted) counts as failed, not requested', async () => {
    const { requester } = fixture({
        collectionParts: [part({ id: 1 })],
        movieHandlers: { 1: () => { throw new Error('404'); } },
    });
    const result = await requester(119, [1]);
    assert.deepEqual(result.failed, [1]);
    assert.deepEqual(result.requested, []);
});

test('request: concurrent calls for the same collection+ids are deduped onto one bulk operation', async () => {
    let requestCount = 0;
    const { requester } = fixture({
        collectionParts: [part({ id: 1 }), part({ id: 2 })],
        requestHandler: async () => { requestCount++; return { id: 1, status: 2 }; },
    });
    const [a, b] = await Promise.all([requester(119, [1, 2]), requester(119, [2, 1])]);
    assert.deepEqual(a, b);
    assert.equal(requestCount, 2);
});

test('request: concurrent calls for different collections/ids are rejected with status 409', async () => {
    const { requester } = fixture({ collectionParts: [part({ id: 1 }), part({ id: 2 })] });
    const first = requester(119, [1]);
    await assert.rejects(requester(119, [2]), err => err.status === 409);
    await first;
});

test('request: lock releases after completion so a later distinct call can proceed', async () => {
    const { requester } = fixture({ collectionParts: [part({ id: 1 }), part({ id: 2 })] });
    await requester(119, [1]);
    const result = await requester(119, [2]);
    assert.deepEqual(result.requested, [2]);
});

test('request: lock releases even after a thrown error (e.g. missing collection)', async () => {
    let shouldFail = true;
    const seerr = async (path, body) => {
        if (path === '/collection/119') {
            if (shouldFail) throw Object.assign(new Error('not found'), { status: 404 });
            return collection([part({ id: 1 })]);
        }
        if (path === '/movie/1') return { id: 1 };
        if (path === '/request') return { id: 1, status: 2 };
        throw new Error(`unexpected ${path}`);
    };
    const requester = createRequester({ seerr, remember: () => {} });
    await assert.rejects(requester(119, [1]), err => err.status === 404);
    shouldFail = false;
    const result = await requester(119, [1]);
    assert.deepEqual(result.requested, [1]);
});

test('4K requests, duplicate membership, a racing Seerr request and a declined response', async () => {
    const { requester, calls } = fixture({
        collectionParts: [part({ id: 1, mediaInfo: { status4k: 2 } }), part({ id: 2 }), part({ id: 2 }), part({ id: 3 })],
        requestHandler: body => {
            if (body.mediaId === 2) throw Object.assign(new Error('already requested'), { status: 409 });
            return { status: 3 };
        },
    });
    const result = await requester(119, [1, 2, 3]);
    assert.deepEqual(result.skipped, [1, 2]);
    assert.deepEqual(result.failed, [3]);
    assert.deepEqual(calls.filter(c => c.body).map(c => c.body.mediaId), [2, 3]);
});

test('MCU requests recheck membership and skip owned, pending and unrelated titles', async () => {
    const sent = [];
    const seerr = async (path, body) => {
        if (path.startsWith('/discover/movies?')) return {
            page: 1, totalPages: 1, totalResults: 3, results: [
                part({ id: 1726, mediaInfo: { status: 5 } }),
                part({ id: 10195, mediaInfo: { status: 2 } }),
                part({ id: 299534 }),
            ],
        };
        if (path === '/movie/299534') return { id: 299534 };
        if (path === '/request') {
            sent.push(body.mediaId);
            return { status: 2 };
        }
        throw Error(path);
    };
    const request = createRequester({ seerr, remember() {} });
    const result = await request('mcu', [1726, 10195, 299534, 999]);
    assert.deepEqual(sent, [299534]);
    assert.deepEqual(result.skipped, [1726, 10195, 999]);
    assert.equal(result.collection.queued, 2);
});

test('request: throws 404 when the collection has no eligible movies', async () => {
    const { requester } = fixture({ collectionParts: [part({ adult: true })] });
    await assert.rejects(requester(119, [1]), err => err.status === 404);
});
