'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { parseVideo, createYouTube, voiceQuery } = require('./youtube.cjs');

const first = { videoId: 'jNQXAC9IVRw', title: 'Me at the zoo', author: 'jawed', start: 3 };
const second = { videoId: 'abcdefghijk', title: 'Second', author: 'Channel', start: 0 };

function room(resolve = async () => second) {
    let clock = 1000000;
    const members = new Set(['100', '101']);
    const options = { changed() {}, now: () => clock, roster: async () => new Set(members), resolve };
    let service = createYouTube(options);
    const bot = (action, data) => service.privateRequest(`/youtube/${action}`, '1:2', { guild: '1', channel: '2', ...data });
    const { invite } = bot('rooms', { user: '100', video: first })[1];
    const ticket = user => bot('ticket', { user, invite })[1].ticket;
    const exchange = ticket => service.request('/api/youtube/session', 'POST', null, { ticket });
    const join = async user => (await exchange(ticket(user)))[1].token;
    const read = token => service.request('/api/youtube/state', 'GET', token);
    const control = (token, action, extra = {}) => service.request('/api/youtube/control', 'POST', token,
        { action, generation: 1, revision: 0, ...extra });
    return { bot, ticket, exchange, join, read, control, members, advance(ms) { clock += ms; },
        status: () => service.screenings()[0], restart() {
            const saved = JSON.parse(JSON.stringify(service.snapshot()));
            service = createYouTube(options);
            service.restore(saved);
        } };
}

test('links identify a single video, preserve timestamps and never accept lookalike origins', () => {
    for (const link of ['https://youtu.be/jNQXAC9IVRw?si=foo&t=1m2s', 'www.youtube.com/watch?v=jNQXAC9IVRw&list=foo&t=62',
        'https://m.youtube.com/shorts/jNQXAC9IVRw#t=62s', 'https://www.youtube-nocookie.com/embed/jNQXAC9IVRw?start=62']) {
        assert.deepEqual(parseVideo(link), { videoId: first.videoId, start: 62 });
    }
    for (const link of ['https://youtu.be.invalid/jNQXAC9IVRw', 'https://youtube.com@evil.org/watch?v=jNQXAC9IVRw',
        'https://127.0.0.1/shorts/jNQXAC9IVRw', 'youtube.com/playlist?list=foo', 'youtu.be/short', 'youtu.be/jNQXAC9IVRw/extra']) {
        assert.equal(parseVideo(link), null);
    }
});

test('voice plays the selected video from a Mix without changing regular playlists or searches', () => {
    const watch = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
    for (const link of [`${watch}&list=RDjNQXAC9IVRw&start_radio=1`,
        'https://youtu.be/jNQXAC9IVRw?list=RDMM', 'https://music.youtube.com/watch?list=RDMM&v=jNQXAC9IVRw']) {
        assert.equal(voiceQuery(link), watch);
    }
    for (const query of [`${watch}&list=PLabc123&index=2`, 'https://www.youtube.com/playlist?list=RDMM',
        'https://example.org/watch?v=jNQXAC9IVRw&list=RDMM', 'https://youtube.com/watch?v=bad&list=RDMM',
        'https://youtu.be/jNQXAC9IVRw?t=6', 'song title list=RDMM']) {
        assert.equal(voiceQuery(query), query);
    }
});

test('tickets can be exchanged once, only in voice; a new device replaces the old seat', async () => {
    const r = room();
    const link = r.ticket('100');
    const replies = await Promise.all([r.exchange(link), r.exchange(link)]);
    assert.deepEqual(replies.map(([status]) => status).sort(), [200, 401]);
    const old = replies.find(([status]) => status === 200)[1].token;
    const fresh = await r.join('100');
    assert.equal((await r.read(old))[0], 401);
    assert.equal((await r.read(fresh))[1].viewers, 1);
    assert.equal((await r.exchange(r.ticket('102')))[0], 401);
    const unused = r.ticket('101');
    r.members.delete('100');
    r.advance(3100);
    assert.equal((await r.control(fresh, 'play'))[0], 401);
    r.advance(120000);
    assert.equal((await r.exchange(unused))[0], 401);
});

test('a late viewer sees the live clock; guest pause, seek and resume apply to both', async () => {
    const r = room();
    const host = await r.join('100');
    await r.control(host, 'play');
    r.advance(2500);
    const guest = await r.join('101');
    assert.equal((await r.read(guest))[1].position, 5.5);
    assert.equal(r.status().viewers, 2);
    await r.control(guest, 'pause', { revision: 1 });
    r.advance(3000);
    assert.equal((await r.read(host))[1].position, 5.5);
    assert.equal(r.status().status, 'Paused');
    assert.equal((await r.control(host, 'seek', { revision: 1, position: 8 }))[0], 409);
    await r.control(guest, 'seek', { revision: 2, position: 10 });
    await r.control(guest, 'play', { revision: 3 });
    r.advance(500);
    assert.equal((await r.read(host))[1].position, 10.5);
    assert.equal((await r.control(guest, 'end', { revision: 4 }))[0], 403);
});

test('browser and slash queue preserve order; a delayed end event cannot skip a second video', async () => {
    const r = room();
    const host = await r.join('100');
    const guest = await r.join('101');
    await r.control(guest, 'enqueue', { url: 'https://youtu.be/abcdefghijk' });
    r.bot('rooms', { video: first, user: '101' });
    assert.equal(r.status().queued, 2);
    assert.equal((await r.control(guest, 'next'))[0], 403);
    await r.control(host, 'duration', { duration: 19 });
    await r.control(host, 'play');
    r.advance(16000);
    assert.equal((await r.control(host, 'ended', { revision: 1 }))[0], 409);
    const playing = (await r.read(guest))[1];
    assert.deepEqual(playing.video, second);
    assert.equal(playing.paused, false);
    assert.deepEqual(playing.queue, [first]);
    const next = (await r.control(host, 'next', { revision: playing.revision, generation: playing.generation }))[1];
    assert.equal(next.position, 3);
    assert.deepEqual(next.video, first);
    assert.equal(r.status().queued, 0);
});

test('a stopped host hands off to a present guest and the queue survives a restart', async () => {
    const r = room();
    const host = await r.join('100');
    const guest = await r.join('101');
    const pending = r.ticket('100');
    r.bot('rooms', { video: second, user: '100' });
    await r.control(host, 'play');
    r.advance(5000);
    r.restart();
    assert.equal((await r.exchange(pending))[0], 401);
    assert.equal((await r.read(guest))[1].position, 8);
    r.members.delete('100');
    for (let i = 0; i < 5; i++) {
        r.advance(10000);
        await r.read(guest);
    }
    const info = (await r.read(guest))[1];
    assert.equal(info.host, true);
    assert.equal(info.viewers, 1);
    assert.deepEqual(info.queue, [second]);
    assert.equal((await r.control(guest, 'end', { revision: 1 }))[0], 204);
    assert.equal(r.status(), undefined);
    assert.equal((await r.read(guest))[0], 401);
});

test('a full queue rejects links from either entry point and the room expires when empty', async () => {
    const r = room();
    const host = await r.join('100');
    for (let i = 0; i < 30; i++) r.bot('rooms', { user: '100', video: second });
    assert.equal(r.bot('rooms', { user: '100', video: first })[0], 429);
    assert.equal((await r.control(host, 'enqueue', { url: 'https://youtu.be/jNQXAC9IVRw' }))[0], 429);
    r.advance(600000);
    assert.equal(r.status(), undefined);
    assert.equal((await r.read(host))[0], 401);
});

test('the last video finishes once and replay starts at zero', async () => {
    const r = room();
    const host = await r.join('100');
    await r.control(host, 'duration', { duration: 19 });
    await r.control(host, 'play');
    r.advance(16500);
    const last = (await r.read(host))[1];
    assert.equal(last.finished, true);
    assert.equal(r.status().live, false);
    const replay = (await r.control(host, 'play', { revision: last.revision }))[1];
    assert.equal(replay.position, 0);
    assert.equal(replay.paused, false);
});

test('a pending lookup cannot append after the viewer has left voice', async () => {
    const lookup = Promise.withResolvers();
    const r = room(() => lookup.promise);
    const guest = await r.join('101');
    const pending = r.control(guest, 'enqueue', { url: 'https://youtu.be/abcdefghijk' });
    await Promise.resolve();
    r.members.delete('101');
    r.advance(5000);
    lookup.resolve(second);
    assert.equal((await pending)[0], 401);
    assert.equal(r.status().queued, 0);
});
