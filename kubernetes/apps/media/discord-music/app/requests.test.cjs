const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createRequests } = require('./requests.cjs');
const screen = require('./screen-requests.cjs');

const identity = { guild: '123', user: '567', artist: 'Artist' };
function fixture(t, submit = async () => ({ status: 'queued' })) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let clock = 1_000_000;
    const provider = { search: async query => [{ label: query, id: query, internal: 'private' }], submit };
    const start = () => createRequests(db, { movie: provider, tv: provider, book: provider, song: provider }, () => clock);
    const requests = start();
    const pick = async (kind, query, user = identity.user, format = 'audiobook') => {
        const result = await requests.search({ ...identity, user, query, kind, format, season: 1 });
        assert.equal(result.status, 'choices');
        assert.equal(result.choices[0].internal, undefined);
        return { ...identity, user, token: result.choices[0].token };
    };
    return { requests, pick, start, advance: ms => { clock += ms; } };
}

for (const [kind, limit] of Object.entries({ movie: 1, tv: 2, book: 2, song: 5 })) {
    test(`${kind}: ${limit} per person, including concurrent clicks and a restarted worker`, async t => {
        let downloads = 0;
        const { requests, pick, advance, start } = fixture(t, async () => { downloads++; return { status: 'queued' }; });
        const choices = await Promise.all(Array.from({ length: limit + 1 }, (_, i) =>
            pick(kind, `title ${i}`, identity.user, i % 2 ? 'ebook' : 'audiobook')));
        const results = await Promise.all(choices.map(c => requests.submit(c)));
        assert.equal(downloads, limit);
        assert.equal(results.at(-1).status, 'limited');
        assert.equal((await requests.submit(await pick(kind, 'different title', '999'))).status, 'queued');
        const restarted = start();
        const input = { ...identity, guild: '789', kind, query: 'new title', season: 1, format: 'ebook' };
        advance(1_799_999);
        assert.equal((await restarted.search(input)).status, 'limited');
        advance(1);
        assert.equal((await restarted.search(input)).remaining, limit);
    });
}

test('slots expire individually and other categories remain usable', async t => {
    const { requests, pick, advance } = fixture(t);
    await requests.submit(await pick('tv', 'first'));
    advance(60000);
    await requests.submit(await pick('tv', 'second'));
    assert.equal((await requests.submit(await pick('movie', 'third'))).status, 'queued');
    advance(1_740_000);
    assert.equal((await requests.search({ ...identity, kind: 'tv', query: 'show', season: 1 })).remaining, 1);
});

test('selections cannot be borrowed, replayed or submitted after timeout', async t => {
    const { requests, pick, advance } = fixture(t);
    const choice = await pick('book', 'first');
    for (const other of [{ guild: '222' }, { user: '456' }]) {
        assert.equal((await requests.submit({ ...choice, ...other })).status, 'expired');
    }
    assert.equal((await requests.submit(choice)).status, 'queued');
    assert.equal((await requests.submit(choice)).status, 'expired');
    const late = await pick('song', 'second');
    advance(300000);
    assert.equal((await requests.submit(late)).status, 'expired');
});

test('confirmed failures, existing media and duplicate clicks do not use extra slots', async t => {
    const { requests, pick } = fixture(t, async choice => ({ status: choice.id }));
    for (const status of ['available', 'duplicate', 'failed']) {
        assert.equal((await requests.submit(await pick('movie', status))).remaining, 1);
    }
    const [first, second] = await Promise.all([pick('movie', 'pending'), pick('movie', 'pending', '987')]);
    const results = await Promise.all([requests.submit(first), requests.submit(second)]);
    assert.deepEqual(results.map(result => result.status), ['pending', 'duplicate']);
    assert.equal((await requests.submit(await pick('movie', 'queued', '987'))).remaining, 0);
});

test('Seerr: movie and requested TV season only, never the whole series or already available content', async t => {
    const submitted = [];
    t.mock.method(global, 'fetch', async (url, options) => {
        if (options.method === 'POST') {
            submitted.push(JSON.parse(options.body));
            return Response.json({ status: 2 }, { status: 201 });
        }
        return Response.json({ seasons: [{ seasonNumber: 1, episodeCount: 4 }, { seasonNumber: 2, episodeCount: 2 }],
            mediaInfo: { status: url.endsWith('/movie/2') ? 5 : 1, seasons: [{ seasonNumber: 1, status: 5 }] } });
    });
    assert.equal((await screen.submit({ kind: 'movie', mediaId: 1 })).status, 'queued');
    assert.equal((await screen.submit({ kind: 'movie', mediaId: 2 })).status, 'available');
    for (const [season, status] of [[1, 'available'], [2, 'queued'], [3, 'failed']]) {
        assert.equal((await screen.submit({ kind: 'tv', mediaId: 3, season })).status, status);
    }
    assert.deepEqual(submitted, [{ mediaType: 'movie', mediaId: 1, is4k: false },
        { mediaType: 'tv', mediaId: 3, is4k: false, seasons: [2] }]);
});
