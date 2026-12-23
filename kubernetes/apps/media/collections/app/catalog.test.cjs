// Deterministic unit tests for catalog.cjs. Run with: node catalog.test.cjs
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const { createCatalog, _internal } = require('./catalog.cjs');
const { normalizeName, matchesQuery, matchesStatus, sortComparator, stripMovies, parseExportLines, yesterdayExportDate, backoffDelay } = _internal;

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-test-'));
}

// Stubs the one real network call catalog.cjs makes (the TMDB export download) with a
// synthetic gzip response, so start()/refreshExport() can be tested without a live request.
function stubHttpsExport(ndjsonText) {
    const original = https.get;
    https.get = (_options, callback) => {
        const res = new PassThrough();
        res.statusCode = 200;
        process.nextTick(() => {
            callback(res);
            res.end(zlib.gzipSync(Buffer.from(ndjsonText, 'utf8')));
        });
        return new EventEmitter();
    };
    return () => { https.get = original; };
}

function summary(id, overrides = {}) {
    return {
        id, name: `Collection ${id}`, posterPath: null, backdropPath: null, overview: null,
        genreIds: [28], popularity: 10, available: 1, total: 1, missing: 0, queued: 0, blocked: 0,
        movies: [{ id: id * 1000, title: `Movie ${id}`, releaseDate: '2001-01-01', posterPath: null, status: 'available' }],
        ...overrides,
    };
}

// A collection shaped exactly like Seerr's /collection/:id response, for exercising describe().
function seerrCollection(id, name, { status = 5, popularity = 7, genreIds = [28] } = {}) {
    return {
        id, name, posterPath: null, backdropPath: null, overview: '',
        parts: [{
            id: id * 100 + 1, mediaType: 'movie', adult: false, genreIds, posterPath: null,
            title: `${name} Part`, releaseDate: '2001-01-01', popularity,
            mediaInfo: status == null ? undefined : { status },
        }],
    };
}

test('normalizeName/matchesQuery: case/diacritic/punctuation insensitive, plus aliases', () => {
    assert.equal(normalizeName('  The Lord of the Rings!! '), 'the lord of the rings');
    assert.ok(matchesQuery('The Lord of the Rings Collection', 'lotr'));
    assert.ok(matchesQuery('Harry Potter Collection', 'harry potter'));
    assert.ok(matchesQuery('Star Wars Collection', 'STAR wars'));
    assert.ok(!matchesQuery('Harry Potter Collection', 'star wars'));
    assert.ok(matchesQuery('Anything', ''));
    assert.ok(!matchesQuery('Anything', '映画'));
});

test('matchesStatus: classifies complete/partial/unowned/missing', () => {
    const complete = summary(1, { available: 3, total: 3, missing: 0 });
    const partial = summary(2, { available: 1, total: 3, missing: 1 });
    const unowned = summary(3, { available: 0, total: 3, missing: 3 });
    const noneMissing = summary(4, { available: 0, total: 3, missing: 0, blocked: 3 });

    assert.ok(matchesStatus(complete, 'complete'));
    assert.ok(!matchesStatus(partial, 'complete'));
    assert.ok(matchesStatus(partial, 'partial'));
    assert.ok(matchesStatus(unowned, 'unowned'));
    assert.ok(!matchesStatus(complete, 'unowned'));
    assert.ok(matchesStatus(unowned, 'missing'));
    assert.ok(!matchesStatus(noneMissing, 'missing'));
    assert.ok(matchesStatus(complete, 'all'));
});

test('sortComparator: popular/title/size/completion', () => {
    const items = [
        summary(1, { name: 'B', popularity: 5, total: 10, available: 2 }),
        summary(2, { name: 'A', popularity: 9, total: 4, available: 4 }),
        summary(3, { name: 'C', popularity: 1, total: 20, available: 5 }),
    ];
    assert.deepEqual(items.slice().sort(sortComparator('popular')).map(s => s.id), [2, 1, 3]);
    assert.deepEqual(items.slice().sort(sortComparator('title')).map(s => s.id), [2, 1, 3]);
    assert.deepEqual(items.slice().sort(sortComparator('size')).map(s => s.id), [3, 1, 2]);
    assert.deepEqual(items.slice().sort(sortComparator('completion')).map(s => s.id), [2, 3, 1]);
});

test('stripMovies: removes movies, keeps everything else', () => {
    const s = summary(1);
    const stripped = stripMovies(s);
    assert.equal(stripped.movies, undefined);
    assert.equal(stripped.id, 1);
    assert.equal(stripped.name, 'Collection 1');
});

test('parseExportLines: tolerates blanks and malformed records', () => {
    const text = [
        '{"id":119,"name":"The Lord of the Rings Collection"}',
        '',
        '   ',
        'not json',
        '{"id":"nope","name":"Bad id"}',
        '{"id":10,"name":""}',
        '{"name":"Missing id"}',
        '{"id":1241,"name":"Harry Potter Collection"}',
    ].join('\n');
    assert.deepEqual(parseExportLines(text), [
        { id: 119, name: 'The Lord of the Rings Collection' },
        { id: 1241, name: 'Harry Potter Collection' },
    ]);
});

test('yesterdayExportDate: UTC day before, zero-padded, including month/year rollover', () => {
    assert.equal(yesterdayExportDate(new Date(Date.UTC(2026, 11, 23))), '12_22_2026');
    assert.equal(yesterdayExportDate(new Date(Date.UTC(2026, 0, 1))), '12_31_2025');
});

test('backoffDelay: grows then caps', () => {
    const d1 = backoffDelay(1);
    const d2 = backoffDelay(2);
    const d10 = backoffDelay(10);
    const d20 = backoffDelay(20);
    assert.ok(d2 > d1);
    assert.equal(d10, d20); // capped
});

test('list: remember() upserts synchronously and list() strips movies', async () => {
    const catalog = createCatalog({ seerr: async () => { throw new Error('unused'); }, dir: tmpDir() });
    catalog.remember(summary(1001, { name: 'Toy Story Collection' }));
    const { items, total, indexed, known } = await catalog.list({});
    assert.equal(total, 1);
    assert.equal(items.length, 1);
    assert.equal(items[0].movies, undefined);
    assert.equal(items[0].name, 'Toy Story Collection');
    assert.ok(indexed >= 1);
    assert.ok(known >= indexed);
});

test('list: filters by genre and status', async () => {
    const catalog = createCatalog({ seerr: async () => { throw new Error('unused'); }, dir: tmpDir() });
    catalog.remember(summary(1, { name: 'Action One', genreIds: [28], available: 2, total: 2, missing: 0 }));
    catalog.remember(summary(2, { name: 'Drama One', genreIds: [18], available: 0, total: 2, missing: 2 }));
    catalog.remember(summary(3, { name: 'Action Two', genreIds: [28], available: 1, total: 2, missing: 1 }));

    const byGenre = await catalog.list({ genre: 28 });
    assert.deepEqual(byGenre.items.map(s => s.id).sort(), [1, 3]);

    const complete = await catalog.list({ status: 'complete' });
    assert.deepEqual(complete.items.map(s => s.id), [1]);

    const missing = await catalog.list({ status: 'missing' });
    assert.deepEqual(missing.items.map(s => s.id).sort(), [2, 3]);
});

test('list: paginates at 24 per page', async () => {
    const catalog = createCatalog({ seerr: async () => { throw new Error('unused'); }, dir: tmpDir() });
    for (let i = 1; i <= 30; i++) catalog.remember(summary(i, { popularity: 100 - i }));

    const page1 = await catalog.list({ page: 1 });
    const page2 = await catalog.list({ page: 2 });
    assert.equal(page1.total, 30);
    assert.equal(page1.pages, 2);
    assert.equal(page1.items.length, 24);
    assert.equal(page2.items.length, 6);
    assert.equal(page1.items[0].id, 1); // highest popularity (100-1) sorts first

    const clamped = await catalog.list({ page: 99 });
    assert.equal(clamped.page, 2); // clamps to last real page
});

test('list: on-demand hydrates matching unhydrated entries, without re-fetching or retrying within backoff', async () => {
    const calls = [];
    const seerr = async path => {
        calls.push(path);
        const id = Number(path.split('/').pop());
        if (id === 119) return seerrCollection(119, 'The Lord of the Rings Collection');
        throw Object.assign(new Error('not found'), { status: 404 });
    };
    const catalog = createCatalog({ seerr, dir: tmpDir() });

    const first = await catalog.list({ q: 'Collection 119' });
    assert.ok(first.items.some(s => s.id === 119 && s.name === 'The Lord of the Rings Collection'));
    const lotrCalls = calls.filter(p => p === '/collection/119').length;
    assert.equal(lotrCalls, 1);

    // A second identical search must not re-fetch the already-hydrated entry, and must not
    // retry the still-failing placeholders within their backoff window.
    const callsBefore = calls.length;
    await catalog.list({ q: 'lotr' });
    assert.equal(calls.length, callsBefore);
    await catalog.list({ q: 'Collection 645' });
    await catalog.list({ q: 'Collection 645' });
    assert.equal(calls.filter(p => p === '/collection/645').length, 1);
});

test('list: search finds real franchises via the TMDB export, including the LOTR shorthand', async () => {
    const restoreHttps = stubHttpsExport([
        '{"id":119,"name":"The Lord of the Rings Collection"}',
        '{"id":1241,"name":"Harry Potter Collection"}',
        '{"id":10,"name":"Star Wars Collection"}',
    ].join('\n'));
    try {
        const seerr = async p => {
            const id = Number(p.split('/').pop());
            if (id === 119) return seerrCollection(119, 'The Lord of the Rings Collection');
            if (id === 1241) return seerrCollection(1241, 'Harry Potter Collection');
            if (id === 10) return seerrCollection(10, 'Star Wars Collection');
            throw Object.assign(new Error('not found'), { status: 404 });
        };
        const catalog = createCatalog({ seerr, dir: tmpDir() });
        catalog.start();
        // Let the stubbed export download and the first background hydrate tick settle.
        await new Promise(resolve => setTimeout(resolve, 50));

        const { items, known } = await catalog.list({ q: 'lotr' });
        assert.ok(items.some(s => s.id === 119 && s.name === 'The Lord of the Rings Collection'));
        assert.ok(known >= 3);

        const harryPotter = await catalog.list({ q: 'Harry Potter' });
        assert.deepEqual(harryPotter.items.map(s => s.id), [1241]);
    } finally {
        restoreHttps();
    }
});

test('MCU search combines feature pages alongside the separate Iron Man collection', async () => {
    const catalog = createCatalog({ dir: tmpDir(), seerr: async path => {
        const query = new URL(path, 'https://seerr.invalid').searchParams;
        assert.equal(query.get('keywords'), '180547');
        assert.equal(query.get('withRuntimeGte'), '90');
        assert.match(query.get('primaryReleaseDateLte'), /^\d{4}-\d{2}-\d{2}$/);
        const page = Number(query.get('page'));
        const film = page === 1 ? seerrCollection(1, 'Iron Man') : seerrCollection(2, 'Thor', { status: null });
        return { page, totalPages: 2, totalResults: 2, results: film.parts };
    } });
    catalog.remember(summary(131292, { name: 'Iron Man Collection' }));
    const { items } = await catalog.list({ q: 'MCU', status: 'partial' });
    assert.deepEqual(items.map(s => [s.id, s.total, s.available, s.missing]), [['mcu', 2, 1, 1]]);
    assert.equal((await catalog.list({ q: 'Marvel Cinematic Universe' })).items[0].id, 'mcu');
    assert.equal((await catalog.list({ q: 'Iron Man' })).items[0].id, 131292);
});

test('list: known reflects curated universe size even before hydration', async () => {
    const catalog = createCatalog({ seerr: async () => { throw new Error('unused'); }, dir: tmpDir() });
    const { known, indexed } = await catalog.list({});
    assert.ok(known >= 15); // the 15 curated ids are pre-seeded
    assert.equal(indexed, 0);
});

test('list: unhydrated/invalid collections never appear as items', async () => {
    const catalog = createCatalog({ seerr: async () => { throw new Error('down'); }, dir: tmpDir() });
    const { items, total } = await catalog.list({});
    assert.equal(total, 0);
    assert.deepEqual(items, []);
});

test('expired cached availability refreshes when searching', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'cache.json'), JSON.stringify({
        entries: [{ id: 42, name: 'Persisted Collection', summary: summary(42), nextAttempt: 1 }],
    }));
    const seerr = async () => seerrCollection(42, 'Persisted Collection', { status: 3 });
    const { items } = await createCatalog({ seerr, dir }).list({ q: 'Persisted' });
    assert.equal(items[0].queued, 1);
    assert.equal(items[0].available, 0);
});
