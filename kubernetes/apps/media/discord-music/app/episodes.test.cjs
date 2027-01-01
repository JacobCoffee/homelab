// Deterministic unit tests for episodes.cjs. Run with: node --test episodes.test.cjs
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createEpisodes } = require('./episodes.cjs');

function makeDeps(overrides = {}) {
    let counter = 0;
    return {
        id: () => `id${counter++}`,
        position: room => room.position,
        present: (room, viewer) => viewer.here !== false,
        recordAction: () => {},
        jelly: async () => ({ ok: true, json: async () => ({ Items: [] }), text: async () => '' }),
        adjacent: (room, direction) => {
            const episodes = room.episodes ?? [];
            const index = episodes.indexOf(room.selection.itemId);
            return index < 0 ? undefined : episodes[index + direction];
        },
        changeEpisode: async (room, viewer, direction) => {
            const nextId = episodesDep(overrides)(room, direction);
            if (!nextId) return 409;
            room.selection = { ...room.selection, itemId: nextId, duration: room.selection.duration };
            room.position = 0;
            room.paused = false;
            room.revision++;
            return 200;
        },
        runVoteTask: (room, task) => task,
        mediaTracks: () => ({ videoCodec: 'hevc10', audioCodecs: new Map([[1, 'eac3']]), subtitles: [], defaultAudio: 1 }),
        ...overrides,
    };
}

// changeEpisode needs the same adjacency logic as the `adjacent` dep above; share it
// so overriding one in a test overrides both consistently.
function episodesDep(overrides) {
    return overrides.adjacent ?? ((room, direction) => {
        const episodes = room.episodes ?? [];
        const index = episodes.indexOf(room.selection.itemId);
        return index < 0 ? undefined : episodes[index + direction];
    });
}

function makeRoom(overrides = {}) {
    const host = { key: 'host1', here: true, auth: 'auth-token', userId: 'user1' };
    return {
        host, viewers: new Map([['host1', host]]),
        selection: { itemId: 'ep1', episode: 'S01E01 · Pilot', duration: 1200 },
        episodes: ['ep1', 'ep2'],
        position: 0, paused: false, revision: 0, restoring: false,
        poll: null, voteTask: null,
        activity: { members: new Map([['host1', 'Hostie']]) },
        ...overrides,
    };
}

test('view: inactive when there is no selection at all', () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ selection: null });
    assert.deepEqual(episodes.view(room, room.host), { active: false });
});

test('view: a movie gets metadata but no autoplay/countdown', () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ selection: { itemId: 'movie1', episode: null, duration: 7200 }, episodes: null });
    const data = episodes.view(room, room.host);
    assert.equal(data.active, true);
    assert.equal(data.episodeMode, false);
    assert.equal(data.hasNext, false);
    assert.equal(data.autoNext, false);
    assert.equal(data.countdown, null);
});

test('view: autoplay is on before the countdown window', () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom();
    const data = episodes.view(room, room.host);
    assert.equal(data.active, true);
    assert.equal(data.host, true);
    assert.equal(data.hasNext, true);
    assert.equal(data.autoNext, true);
    assert.equal(data.countdown, null);
});

test('view: hasNext is false on the last episode', () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ selection: { itemId: 'ep2', episode: 'S01E02 · Two', duration: 1200 } });
    assert.equal(episodes.view(room, room.host).hasNext, false);
});

test('action episode:autoNext: host-only, rejects non-boolean, records the toggle', () => {
    const recorded = [];
    const episodes = createEpisodes(makeDeps({ recordAction: (room, viewer, action) => recorded.push(action) }));
    const room = makeRoom();
    const guest = { key: 'guest1', here: true };
    room.viewers.set('guest1', guest);
    assert.equal(episodes.action(room, guest, 'episode:autoNext', { allow: true }), 403);
    assert.equal(episodes.action(room, room.host, 'episode:autoNext', { allow: 'yes' }), 400);
    assert.equal(episodes.action(room, room.host, 'episode:autoNext', { allow: false }), 200);
    assert.equal(episodes.view(room, guest).autoNext, false);
    assert.equal(recorded.at(-1), 'turned off auto-play');
});

test('action episode:cancelNext: rejects when not armed, a guest can cancel once armed', () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ position: 1189 }); // 11s left, inside the 12s countdown window
    const guest = { key: 'guest1', here: true };
    room.viewers.set('guest1', guest);
    episodes.action(room, room.host, 'episode:autoNext', { allow: false });
    assert.equal(episodes.action(room, guest, 'episode:cancelNext', {}), 409);
    episodes.action(room, room.host, 'episode:autoNext', { allow: true });
    assert.equal(episodes.action(room, guest, 'episode:cancelNext', {}), 200);
    assert.equal(room.autoplay.cancelled, true);
    assert.equal(episodes.action(room, guest, 'episode:cancelNext', {}), 409); // already cancelled
});

test('tick: does nothing before the countdown window even with autoNext on', () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ position: 1000 }); // 200s left
    episodes.action(room, room.host, 'episode:autoNext', { allow: true });
    assert.equal(episodes.tick(room), undefined);
    assert.equal(room.selection.itemId, 'ep1');
});

test('tick: a new screening counts down and advances through the last available episode without host input', async () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ episodes: ['ep1', 'ep2', 'ep3'], position: 1188 });
    for (const next of ['ep2', 'ep3']) {
        room.position = 1188;
        assert.equal(episodes.view(room, room.host).countdown.secondsLeft, 12);
        room.position = 1200;
        await episodes.tick(room);
        assert.equal(room.selection.itemId, next);
        assert.equal(room.position, 0);
        assert.equal(room.paused, false);
    }
    room.position = 1200;
    assert.equal(episodes.view(room, room.host).countdown, null);
    assert.equal(episodes.tick(room), undefined);
});

test('tick: a paused countdown waits for playback to resume', async () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ position: 1200, paused: true });
    assert.equal(episodes.view(room, room.host).countdown, null);
    assert.equal(episodes.tick(room), undefined);
    room.paused = false;
    await episodes.tick(room);
    assert.equal(room.selection.itemId, 'ep2');
});

test('tick: a cancelled countdown is not re-triggered on the same episode', async () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ position: 1195 });
    episodes.action(room, room.host, 'episode:autoNext', { allow: true });
    episodes.action(room, room.host, 'episode:cancelNext', {});
    room.position = 1200;
    const result = episodes.tick(room);
    assert.equal(result, undefined);
    assert.equal(room.selection.itemId, 'ep1');
});

test('tick: the host can opt out across title changes and re-enable autoplay', async () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ position: 1200, episodes: ['ep1', 'ep2', 'ep3'] });
    episodes.action(room, room.host, 'episode:autoNext', { allow: false });
    assert.equal(episodes.tick(room), undefined);
    room.selection.itemId = 'ep2';
    assert.equal(episodes.tick(room), undefined);
    assert.equal(episodes.view(room, room.host).autoNext, false);
    episodes.action(room, room.host, 'episode:autoNext', { allow: true });
    await episodes.tick(room);
    assert.equal(room.selection.itemId, 'ep3');
});

test('tick: a failed changeEpisode never retries on a later poll (falls back to the generic flow)', async () => {
    const episodes = createEpisodes(makeDeps({ changeEpisode: async () => 409 }));
    const room = makeRoom({ position: 1200 });
    episodes.action(room, room.host, 'episode:autoNext', { allow: true });
    await episodes.tick(room);
    assert.equal(room.autoplay.triggered, true);
    assert.equal(room.selection.itemId, 'ep1');
    // A later poll must not attempt changeEpisode again.
    assert.equal(episodes.tick(room), undefined);
});

test('tick: a cancellation stays in effect for the rest of the episode, even after seeking back and forward again', () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ position: 1195 });
    episodes.action(room, room.host, 'episode:autoNext', { allow: true });
    episodes.action(room, room.host, 'episode:cancelNext', {});
    room.position = 500; // host seeked back
    episodes.tick(room);
    room.position = 1195; // approaches the end again on the same episode
    const data = episodes.view(room, room.host);
    assert.equal(data.countdown, null);
});

test('reset: a new host gets the countdown even if the previous host opted out', () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom({ position: 1195 });
    episodes.action(room, room.host, 'episode:autoNext', { allow: false });
    episodes.reset(room);
    assert.equal(episodes.view(room, room.host).countdown.secondsLeft, 5);
});

test('tick: prebuffers the next episode with original HEVC and only converts unsupported audio', async () => {
    const calls = [];
    const jelly = async (path) => {
        calls.push(path);
        if (path.startsWith('/Items?')) {
            return { ok: true, json: async () => ({ Items: [{ Id: 'ep2', PlayAccess: 'Full', RunTimeTicks: 12000000000, MediaStreams: [] }] }) };
        }
        if (path.startsWith('/Videos/ep2/main.m3u8?')) {
            assert.ok(path.includes('VideoCodec=copy') && path.includes('AudioCodec=aac'));
            return { ok: true, text: async () => '#EXTM3U\nhls1/abc-123/0.ts?StartTimeTicks=0' };
        }
        if (path.startsWith('/Videos/ep2/hls1/abc-123/0.ts?')) {
            return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
        }
        return { ok: true, json: async () => ({ Items: [] }) };
    };
    const episodes = createEpisodes(makeDeps({ jelly }));
    const room = makeRoom({ position: 1159 }); // 41s left: inside the 45s prebuffer window
    room.host.codecs = ['hevc10'];
    episodes.tick(room);
    for (let i = 0; i < 20 && !room.autoplay?.warm; i++) await new Promise(resolve => setTimeout(resolve, 0));
    assert.ok(room.autoplay.warm);
    assert.equal(room.autoplay.warm.itemId, 'ep2');
    const segment = calls.find(p => p.includes('hls1/abc-123/0.ts'));
    assert.ok(segment.includes('VideoCodec=copy') && segment.includes('AudioCodec=aac'));
    assert.equal(episodes.getWarm(room, 'ep2').deviceId, room.autoplay.warm.deviceId);
});

test('tick: falls back to chapter bounds named Intro/Credits when MediaSegments has no match', async () => {
    const jelly = async path => {
        if (path.startsWith('/Items?')) {
            return { ok: true, json: async () => ({ Items: [{ Id: 'ep1', RunTimeTicks: 12000000000,
                Chapters: [{ StartPositionTicks: 0, Name: 'Intro' }, { StartPositionTicks: 300000000, Name: 'Act one' },
                    { StartPositionTicks: 11000000000, Name: 'Credits' }] }] }) };
        }
        if (path.startsWith('/MediaSegments/')) return { ok: true, json: async () => ({ Items: [] }) };
        return { ok: true, json: async () => ({ Items: [] }) };
    };
    const episodes = createEpisodes(makeDeps({ jelly }));
    const room = makeRoom();
    episodes.tick(room);
    for (let i = 0; i < 20 && !room.autoplay?.meta; i++) await new Promise(resolve => setTimeout(resolve, 0));
    const data = episodes.view(room, room.host);
    assert.deepEqual(data.segments.intro, { start: 0, end: 30 });
    assert.deepEqual(data.segments.outro, { start: 1100, end: 1200 });
});

test('getWarm/clearWarm: only returns a warm rendition that matches the requested itemId', () => {
    const episodes = createEpisodes(makeDeps());
    const room = makeRoom();
    assert.equal(episodes.getWarm(room, 'ep2'), null);
    room.autoplay = { itemId: 'ep1', cancelled: false, triggered: false, meta: null,
        warm: { itemId: 'ep2', deviceId: 'd1', playSessionId: 'p1', audioIndex: 1, at: Date.now() } };
    assert.equal(episodes.getWarm(room, 'ep1'), null);
    assert.ok(episodes.getWarm(room, 'ep2'));
    episodes.clearWarm(room);
    assert.equal(room.autoplay.warm, null);
});

test('tick: loads and exposes chapter/segment/trickplay metadata for the current episode', async () => {
    const jelly = async path => {
        if (path.startsWith('/Items?')) {
            return { ok: true, json: async () => ({ Items: [{ Id: 'ep1', MediaSources: [{ Id: 'ep1' }],
                Chapters: [{ StartPositionTicks: 0, Name: 'Start' }, { StartPositionTicks: 6000000000, Name: 'Act two' }],
                Trickplay: { ep1: { 320: { Height: 180, TileWidth: 10, TileHeight: 10, Interval: 10000, ThumbnailCount: 100 } } } }] }) };
        }
        if (path.startsWith('/MediaSegments/')) {
            return { ok: true, json: async () => ({ Items: [{ Type: 'Intro', StartTicks: 0, EndTicks: 900000000 }] }) };
        }
        return { ok: true, json: async () => ({ Items: [] }) };
    };
    const episodes = createEpisodes(makeDeps({ jelly }));
    const room = makeRoom();
    episodes.tick(room); // kicks off the metadata fetch
    for (let i = 0; i < 20 && !room.autoplay?.meta; i++) await new Promise(resolve => setTimeout(resolve, 0));
    const data = episodes.view(room, room.host);
    assert.equal(data.chapters.length, 2);
    assert.equal(data.chapters[1].name, 'Act two');
    assert.deepEqual(data.segments.intro, { start: 0, end: 90 });
    assert.equal(data.trickplay.width, 320);
});
