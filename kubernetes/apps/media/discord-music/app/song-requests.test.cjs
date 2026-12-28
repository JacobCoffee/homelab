// Deterministic unit tests for song-requests.cjs. Run with: node song-requests.test.cjs
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

process.env.LIDARR_API_KEY = 'test-key';
process.env.LIDARR_URL = 'http://lidarr.test';

const originalFetch = global.fetch;
const originalSetTimeout = global.setTimeout;

function stubTimers() {
    // Skip MusicBrainz request pacing and retry delays.
    global.setTimeout = (fn) => originalSetTimeout(fn, 0);
}
function restoreTimers() {
    global.setTimeout = originalSetTimeout;
}

function mbRecording(id, title, score, releases) {
    return { id, title, score, 'artist-credit': [{ name: 'Radiohead', artist: { id: 'artist-mbid', name: 'Radiohead' } }], releases };
}
function release(id, groupId, groupTitle, primaryType, secondaryTypes, status, date) {
    return {
        id, status, date,
        'release-group': { id: groupId, title: groupTitle, 'primary-type': primaryType, 'secondary-types': secondaryTypes || [] },
    };
}

function jsonResponse(body, status = 200) {
    return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('search: dedupes containers and prefers the single over the album', async (t) => {
    stubTimers();
    t.after(restoreTimers);
    global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/recording?')) {
            return jsonResponse({
                recordings: [
                    mbRecording('rec-1', 'Creep', 100, [
                        release('rel-album', 'rg-album', 'Pablo Honey', 'Album', [], 'Official', '1993-02-22'),
                    ]),
                ],
            });
        }
        if (u.includes('/release-group?')) {
            return jsonResponse({
                'release-groups': [{
                    id: 'rg-single', title: 'Creep', score: 100, 'first-release-date': '1992-09-21',
                    'artist-credit': [{ name: 'Radiohead', artist: { id: 'artist-mbid', name: 'Radiohead' } }],
                }],
            });
        }
        if (u.includes('/release-group/rg-single')) {
            return jsonResponse({ releases: [{ id: 'rel-single', status: 'Official', date: '1992-09-21' }] });
        }
        throw new Error('unexpected fetch ' + u);
    };
    t.after(() => { global.fetch = originalFetch; });

    delete require.cache[require.resolve('./song-requests.cjs')];
    const { search } = require('./song-requests.cjs');
    const choices = await search('Creep', { artist: 'Radiohead' });

    assert.equal(choices.length, 2);
    assert.equal(choices[0].albumType, 'Single');
    assert.equal(choices[0].albumTitle, 'Creep');
    assert.match(choices[0].detail, /single "Creep" \(1992\)/);
    assert.equal(choices[1].albumType, 'Album');
    assert.match(choices[1].detail, /album "Pablo Honey" \(1993\)/);
    assert.notEqual(choices[0].id, choices[1].id);
});

test('search: returns nothing without an artist', async () => {
    global.fetch = async () => { throw new Error('should not call MusicBrainz without an artist'); };
    delete require.cache[require.resolve('./song-requests.cjs')];
    const { search } = require('./song-requests.cjs');
    assert.deepEqual(await search('Creep', {}), []);
    global.fetch = originalFetch;
});

test('search: ignores a dedicated single whose title does not really match', async (t) => {
    stubTimers();
    t.after(restoreTimers);
    global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/recording?')) {
            return jsonResponse({
                recordings: [
                    mbRecording('rec-1', 'Fake Plastic Trees', 100, [
                        release('rel-1', 'rg-bends', 'The Bends', 'Album', [], 'Official', '1995-03-13'),
                    ]),
                ],
            });
        }
        if (u.includes('/release-group?')) {
            // A different single that happens to match the Lucene query loosely but not by exact title.
            return jsonResponse({ 'release-groups': [{ id: 'rg-other', title: 'Fake Plastic Trees (Live)', score: 91 }] });
        }
        throw new Error('unexpected fetch ' + u);
    };
    t.after(() => { global.fetch = originalFetch; });

    delete require.cache[require.resolve('./song-requests.cjs')];
    const { search } = require('./song-requests.cjs');
    const choices = await search('Fake Plastic Trees', { artist: 'Radiohead' });
    assert.equal(choices.length, 1);
    assert.equal(choices[0].albumTitle, 'The Bends');
});

test('search: retries once on MusicBrainz 503 before succeeding', async () => {
    stubTimers();
    let recordingAttempts = 0;
    global.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/recording?')) {
            recordingAttempts++;
            if (recordingAttempts === 1) return jsonResponse({ error: 'busy' }, 503);
            return jsonResponse({ recordings: [] });
        }
        if (u.includes('/release-group?')) return jsonResponse({ 'release-groups': [] });
        throw new Error('unexpected fetch ' + u);
    };

    delete require.cache[require.resolve('./song-requests.cjs')];
    const { search } = require('./song-requests.cjs');
    const choices = await search('Obscure B-Side', { artist: 'Some Band' });
    assert.deepEqual(choices, []);
    assert.equal(recordingAttempts, 2);
    global.fetch = originalFetch;
    restoreTimers();
});

function lidarrFetch(routes) {
    return async (url, init = {}) => {
        const u = String(url).replace('http://lidarr.test', '');
        const method = init.method || 'GET';
        const key = `${method} ${u.split('?')[0]}`;
        const handler = routes[key] || routes[u];
        if (!handler) throw new Error('unhandled Lidarr call: ' + key);
        return handler(u, init);
    };
}

const choice = {
    trackTitle: 'Creep', artistMbid: 'artist-mbid', artistName: 'Radiohead',
    releaseGroupMbid: 'rg-single', releaseMbid: 'rel-single', albumTitle: 'Creep', albumType: 'Single',
};

test('submit: adds a new artist and queues only the chosen release', async (t) => {
    const posted = {};
    global.fetch = lidarrFetch({
        'GET /api/v1/album': () => jsonResponse([]),
        'GET /api/v1/album/lookup': () => jsonResponse([{
            foreignAlbumId: 'rg-single', artist: { foreignArtistId: 'artist-mbid' },
            releases: [{ foreignReleaseId: 'rel-single' }, { foreignReleaseId: 'rel-other' }],
        }]),
        'GET /api/v1/rootfolder': () => jsonResponse([{ path: '/media/library/music', defaultQualityProfileId: 4, defaultMetadataProfileId: 1 }]),
        'POST /api/v1/album': (_u, init) => { posted.album = JSON.parse(init.body); return jsonResponse({ id: 42 }); },
    });
    t.after(() => { global.fetch = originalFetch; });

    delete require.cache[require.resolve('./song-requests.cjs')];
    const { submit } = require('./song-requests.cjs');
    const result = await submit(choice);

    assert.equal(result.status, 'queued');
    assert.equal(posted.album.artist.foreignArtistId, 'artist-mbid');
    assert.deepEqual(posted.album.artist.addOptions, { monitor: 'none', searchForMissingAlbums: false });
    assert.equal(posted.album.artist.monitorNewItems, 'none');
    assert.equal(posted.album.foreignAlbumId, 'rg-single');
    assert.equal(posted.album.monitored, true);
    assert.equal(posted.album.anyReleaseOk, false);
    assert.deepEqual(posted.album.releases.map(r => r.monitored), [true, false]);
    assert.equal(posted.album.addOptions.searchForNewAlbum, true);
});

test('submit: an already-monitored, fully downloaded album reports available and does not re-search', async (t) => {
    global.fetch = lidarrFetch({
        'GET /api/v1/album': () => jsonResponse([{ id: 42, foreignAlbumId: 'rg-single', monitored: true, statistics: { trackCount: 4, trackFileCount: 4 } }]),
    });
    t.after(() => { global.fetch = originalFetch; });

    delete require.cache[require.resolve('./song-requests.cjs')];
    const { submit } = require('./song-requests.cjs');
    const result = await submit(choice);
    assert.equal(result.status, 'available');
});

test('submit: an already-monitored but incomplete album reports duplicate', async (t) => {
    global.fetch = lidarrFetch({
        'GET /api/v1/album': () => jsonResponse([{ id: 42, foreignAlbumId: 'rg-single', monitored: true, statistics: { trackCount: 4, trackFileCount: 1 } }]),
    });
    t.after(() => { global.fetch = originalFetch; });

    delete require.cache[require.resolve('./song-requests.cjs')];
    const { submit } = require('./song-requests.cjs');
    const result = await submit(choice);
    assert.equal(result.status, 'duplicate');
});

test('submit: an existing unmonitored album triggers only its own search', async (t) => {
    let command;
    global.fetch = lidarrFetch({
        'GET /api/v1/album': () => jsonResponse([{ id: 42, foreignAlbumId: 'rg-single', monitored: false }]),
        'PUT /api/v1/album/42': (_u, init) => { assert.equal(JSON.parse(init.body).monitored, true); return jsonResponse({}); },
        'POST /api/v1/command': (_u, init) => { command = JSON.parse(init.body); return jsonResponse({ id: 1 }); },
    });
    t.after(() => { global.fetch = originalFetch; });
    const { submit } = require('./song-requests.cjs');
    assert.equal((await submit(choice)).status, 'queued');
    assert.deepEqual(command, { name: 'AlbumSearch', albumIds: [42] });
});

test('submit: throws on an unexpected Lidarr transport error', async (t) => {
    global.fetch = lidarrFetch({
        'GET /api/v1/album': () => jsonResponse({ error: 'boom' }, 500),
    });
    t.after(() => { global.fetch = originalFetch; });

    delete require.cache[require.resolve('./song-requests.cjs')];
    const { submit } = require('./song-requests.cjs');
    await assert.rejects(() => submit(choice));
});
