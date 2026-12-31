'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAudience } = require('./audience.cjs');
const { streamProfile, buildQuery } = require('./video.cjs');

function screening() {
    const [host, guest, other] = ['1', '2', '3'].map(key => ({ key, seen: Date.now(), playSessionId: key }));
    const room = { host, viewers: new Map([host, guest, other].map(v => [v.key, v])),
        activity: { members: new Map([['1', 'Host'], ['2', 'River'], ['3', 'Morgan']]) },
        tracks: { videoCodec: 'hevc10', defaultAudio: 2, audioCodecs: new Map([[2, 'aac']]), subtitles: [] },
        revision: 4, selection: { duration: 200 }, autoPause: true, paused: false, anchor: Date.now() - 20000 };
    let seq = 0;
    const audience = createAudience({ id: () => `seat-${++seq}`, position: () => 20,
        present: (_, v) => !!v.playSessionId, recordAction: (_, v, action) => { room.action = action; } });
    const stall = (v, rev = 4) => audience.sample(room, v, new URLSearchParams({ health: `${rev},1,0,18,720,1` }));
    return { room, host, guest, other, audience, stall };
}

test('two different, present viewers must sustain a stall in the current revision', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 100000 });
    const { room, guest, other, stall } = screening();
    stall(guest);
    stall(other, 3);
    t.mock.timers.tick(4000);
    stall(guest);
    stall(other);
    assert.equal(room.paused, false);
    t.mock.timers.tick(4000);
    stall(other);
    assert.equal(room.paused, true);
    assert.equal(room.position, 20);
    assert.equal(room.revision, 5);
    assert.equal(room.action, 'paused for buffering');
});

test('stale health expires and only the host sees individual diagnostics', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 100000 });
    const { room, host, guest, other, audience, stall } = screening();
    stall(guest);
    stall(other);
    assert.equal(audience.view(room, host).roster[1].status, 'Buffering');
    assert.equal(audience.view(room, other).roster[1].status, undefined);
    t.mock.timers.tick(7000);
    stall(guest);
    stall(other);
    assert.equal(room.paused, false);
});

test('a sustained 4K underrun moves only that viewer to a single capped stream', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 100000 });
    const { room, host, guest, audience } = screening();
    room.autoPause = false;
    guest.codecs = host.codecs = ['hevc10'];
    const sample = () => audience.sample(room, guest, new URLSearchParams('health=4,1,0,18,2160,3'));
    sample();
    t.mock.timers.tick(4000);
    sample();
    const fallback = guest.playSessionId;
    assert.notEqual(fallback, guest.key);
    const query = buildQuery(streamProfile(room.tracks, guest));
    assert.equal(query.get('VideoCodec'), 'h264');
    assert.equal(query.get('MaxHeight'), '720');
    assert.equal(query.get('VideoBitrate'), '3200000');
    assert.equal(query.get('AudioCodec'), 'copy');
    assert.equal(streamProfile(room.tracks, host).copyVideo, true);
    assert.equal(room.paused, false);
    assert.equal(room.revision, 4);
    sample();
    t.mock.timers.tick(5000);
    sample();
    assert.equal(guest.playSessionId, fallback);
});

test('short stalls must recur on the same live stream, not across seeks or missing reports', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 100000 });
    const { room, guest, audience } = screening();
    guest.codecs = ['hevc10'];
    const sample = (waiting, buffer = 0) => {
        t.mock.timers.tick(1500);
        audience.sample(room, guest, new URLSearchParams(`health=${room.revision},${waiting},${buffer},18,1080,0`));
    };
    sample(1);
    sample(0, 2);
    room.revision++;
    sample(1);
    sample(0, 3);
    t.mock.timers.tick(7000);
    sample(1);
    sample(0, 3);
    sample(1, 10);
    sample(0, 2);
    assert.equal(streamProfile(room.tracks, guest).copyVideo, true);
    sample(1);
    assert.equal(streamProfile(room.tracks, guest).copyVideo, false);
});

test('an offer is limited to the named viewer, blocked during a vote and expires on departure', () => {
    const { room, host, guest, other, audience } = screening();
    const seat = audience.view(room, host).roster[1].id;
    assert.equal(audience.action(room, other, 'audience:offer', { seat }), 403);
    assert.equal(audience.action(room, host, 'audience:offer', { seat }), 200);
    assert.equal(audience.canAccept(room, other), false);
    assert.equal(audience.canAccept(room, guest), true);
    room.poll = {};
    assert.equal(audience.canAccept(room, guest), false);
    room.poll = null;
    guest.playSessionId = null;
    assert.equal(audience.canAccept(room, guest), false);
    guest.playSessionId = 'rejoined';
    assert.equal(audience.canAccept(room, guest), false);
});
