// Deterministic unit tests for party.cjs. Run with: node party.test.cjs
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createParty } = require('./party.cjs');

function makeDeps(overrides = {}) {
    let counter = 0;
    return {
        id: () => `id${counter++}`,
        position: room => room.position,
        present: (room, viewer) => viewer.here !== false,
        recordAction: () => {},
        report: () => {},
        jelly: async () => ({ ok: true, json: async () => ({ Items: [] }) }),
        runVoteTask: (room, task) => task,
        switchTitle: async (room, option) => { room.selection = { ...room.selection, itemId: option.id, title: option.title }; },
        verifiedItem: async () => ({ Type: 'Movie', Name: 'Verified', ProductionYear: 2000 }),
        ...overrides,
    };
}

function makeRoom() {
    const host = { key: 'host1', here: true };
    return {
        host, viewers: new Map([['host1', host]]),
        selection: { itemId: 'current', title: 'Current', duration: 7200 },
        position: 0, paused: false, revision: 0, reporting: false,
        activity: { members: new Map([['host1', 'Hostie'], ['guest1', 'Guesty']]) },
        poll: null, voteTask: null,
    };
}

test('intermission: non-host cannot start one', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    const guest = { key: 'guest1', here: true };
    room.viewers.set('guest1', guest);
    assert.equal(await party.action(room, guest, 'party:intermission:start', { seconds: 60 }), 403);
    assert.equal(room.party.intermission, null);
});

test('intermission: starting pauses the room and a second start is rejected', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    assert.equal(await party.action(room, room.host, 'party:intermission:start', { seconds: 60 }), 200);
    assert.equal(room.paused, true);
    assert.ok(room.party.intermission);
    assert.equal(await party.action(room, room.host, 'party:intermission:start', { seconds: 60 }), 409);
});

test('intermission: rejects an out-of-range duration', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    assert.equal(await party.action(room, room.host, 'party:intermission:start', { seconds: 1 }), 400);
    assert.equal(await party.action(room, room.host, 'party:intermission:start', { seconds: 999999 }), 400);
});

test('intermission: any present viewer (not just host) can end it, and it resumes playback', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    const guest = { key: 'guest1', here: true };
    room.viewers.set('guest1', guest);
    await party.action(room, room.host, 'party:intermission:start', { seconds: 60 });
    assert.equal(await party.action(room, guest, 'party:intermission:resume', {}), 200);
    assert.equal(room.paused, false);
    assert.equal(room.party.intermission, null);
});

test('intermission: an absent viewer cannot end it', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    const away = { key: 'guest1', here: false };
    room.viewers.set('guest1', away);
    await party.action(room, room.host, 'party:intermission:start', { seconds: 60 });
    assert.equal(await party.action(room, away, 'party:intermission:resume', {}), 403);
});

test('intermission: tick auto-ends it once the deadline passes', () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    room.party = { queue: [], searches: {}, ready: null, reactions: [],
        intermission: { id: 'x', startedAt: Date.now() - 2000, deadline: Date.now() - 1000, totalMs: 1000 } };
    room.paused = true;
    party.tick(room);
    assert.equal(room.party.intermission, null);
    assert.equal(room.paused, false);
});

test('intermission: clearIntermission only clears the marker, leaving pause/anchor to the caller', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    await party.action(room, room.host, 'party:intermission:start', { seconds: 60 });
    assert.equal(party.clearIntermission(room), true);
    assert.equal(room.party.intermission, null);
    assert.equal(room.paused, true); // caller (cinema.cjs play handler) owns unpausing
    assert.equal(party.clearIntermission(room), false);
});

test('intermission: extend adds to the deadline but respects the cap', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    await party.action(room, room.host, 'party:intermission:start', { seconds: 60 });
    const before = room.party.intermission.deadline;
    assert.equal(await party.action(room, room.host, 'party:intermission:extend', { seconds: 30 }), 200);
    assert.equal(room.party.intermission.deadline, before + 30000);
    assert.equal(await party.action(room, room.host, 'party:intermission:extend', { seconds: 999999 }), 400);
});

test('ready check: host starts, viewers answer, host ends early with a tally', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    const guest = { key: 'guest1', here: true };
    room.viewers.set('guest1', guest);
    assert.equal(await party.action(room, room.host, 'party:ready:start', {}), 200);
    assert.equal(await party.action(room, room.host, 'party:ready:start', {}), 409);
    assert.equal(await party.action(room, guest, 'party:ready:answer', { ready: true }), 200);
    const viewed = party.view(room, guest);
    assert.equal(viewed.ready.answered, 1);
    assert.equal(viewed.ready.ready, 1);
    assert.equal(viewed.ready.mine, true);
    assert.equal(await party.action(room, room.host, 'party:ready:end', {}), 200);
    assert.equal(room.party.ready, null);
});

test('ready check: tick auto-ends it once the deadline passes', () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    room.party = { queue: [], searches: {}, intermission: null, reactions: [],
        ready: { id: 'r', deadline: Date.now() - 1, answers: { guest1: true } } };
    party.tick(room);
    assert.equal(room.party.ready, null);
});

test('reactions: an allowed kind from a present viewer is recorded', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    assert.equal(await party.action(room, room.host, 'party:react', { kind: 'clap' }), 200);
    const view = party.view(room, room.host);
    assert.equal(view.reactions.length, 1);
    assert.equal(view.reactions[0].kind, 'clap');
});

test('reactions: an unknown kind is rejected', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    assert.equal(await party.action(room, room.host, 'party:react', { kind: 'confetti-emoji' }), 400);
});

test('reactions: rapid-fire from one viewer is rate limited', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    assert.equal(await party.action(room, room.host, 'party:react', { kind: 'clap' }), 200);
    assert.equal(await party.action(room, room.host, 'party:react', { kind: 'heart' }), 429);
});

test('reactions: an absent viewer cannot react', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    const away = { key: 'guest1', here: false };
    room.viewers.set('guest1', away);
    assert.equal(await party.action(room, away, 'party:react', { kind: 'clap' }), 403);
});

test('reactions: tick prunes reactions older than the TTL', () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    room.party = { queue: [], searches: {}, intermission: null, ready: null,
        reactions: [{ id: 'a', kind: 'clap', by: 'Host', at: Date.now() - 999999 }] };
    party.tick(room);
    assert.equal(room.party.reactions.length, 0);
});

test('queue: search results are scoped to the host\'s library and exclude already-queued items', async () => {
    const jelly = async () => ({ ok: true, json: async () => ({ Items: [
        { Id: 'a', Name: 'Movie A', Type: 'Movie', PlayAccess: 'Full', RunTimeTicks: 100, ProductionYear: 2020 },
        { Id: 'b', Name: 'No Access', Type: 'Movie', PlayAccess: 'None', RunTimeTicks: 100 },
        { Id: 'current', Name: 'Now Playing', Type: 'Movie', PlayAccess: 'Full', RunTimeTicks: 100 },
    ] }) });
    const party = createParty(makeDeps({ jelly }));
    const room = makeRoom();
    room.host.auth = 'tok'; room.host.userId = 'u1';
    assert.equal(await party.action(room, room.host, 'party:queue:search', { query: 'movie' }), 200);
    const view = party.view(room, room.host);
    assert.deepEqual(view.search.results.map(r => r.id), ['a']);
});

test('queue: add requires the itemId to come from the viewer\'s own recent search', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    room.host.auth = 'tok'; room.host.userId = 'u1';
    assert.equal(await party.action(room, room.host, 'party:queue:add', { itemId: 'never-searched' }), 403);
});

test('queue: a searched item can be added, auto-upvoted by its suggester, and re-verified', async () => {
    const jelly = async () => ({ ok: true, json: async () => ({ Items: [
        { Id: 'a', Name: 'Movie A', Type: 'Movie', PlayAccess: 'Full', RunTimeTicks: 100, ProductionYear: 2020 },
    ] }) });
    const party = createParty(makeDeps({ jelly }));
    const room = makeRoom();
    room.host.auth = 'tok'; room.host.userId = 'u1';
    await party.action(room, room.host, 'party:queue:search', { query: 'movie' });
    assert.equal(await party.action(room, room.host, 'party:queue:add', { itemId: 'a' }), 200);
    const view = party.view(room, room.host);
    assert.equal(view.queue.length, 1);
    assert.equal(view.queue[0].votes, 1);
    assert.equal(view.queue[0].mine, true);
    assert.equal(view.queue[0].suggestedBy, 'Hostie');
});

test('queue: a show opens playable seasons, but only a verified episode can be suggested', async () => {
    const show = { Id: 'show', Type: 'Series', Name: 'Fallout', PlayAccess: 'Full' };
    const movie = { Id: 'film', Type: 'Movie', Name: 'Fallout', PlayAccess: 'Full', RunTimeTicks: 100 };
    const episode = { Id: 'e1', Name: 'Pilot', Type: 'Episode', SeriesId: show.Id, ParentIndexNumber: 1,
        IndexNumber: 1, PlayAccess: 'Full', RunTimeTicks: 100 };
    const items = [episode, { ...episode, Id: 'special', ParentIndexNumber: 0 },
        { ...episode, Id: 'denied', PlayAccess: 'None' }, { ...episode, Id: 'virtual', LocationType: 'Virtual' },
        { ...episode, Id: 'unrelated', SeriesId: 'other' }, { ...episode, Id: 'current' },
        { ...episode, Id: 's2', ParentIndexNumber: 2, Name: 'The Innovator' }];
    const jelly = async path => {
        const query = new URL(path, 'http://jellyfin').searchParams;
        const source = query.get('parentId') === show.Id ? items : [movie, show];
        const allowed = query.get('includeItemTypes').split(',');
        return { ok: true, json: async () => ({ Items: source.filter(i => allowed.includes(i.Type)) }) };
    };
    const party = createParty(makeDeps({ jelly, verifiedItem: async (_, user, id) => items.find(i => i.Id === id) }));
    const room = makeRoom();
    Object.assign(room.host, { auth: 'tok', userId: 'u1' });
    const guest = { key: 'guest1', here: true };
    const act = (verb, body) => party.action(room, guest, `party:queue:${verb}`, body);
    await act('search', { query: 'Fallout' });
    const view = () => party.view(room, guest);
    assert.deepEqual(view().search.results.map(r => r.id), ['film', 'show']);
    assert.equal(await act('add', { itemId: 'show' }), 403);
    assert.equal(await act('episodes', { seriesId: 'other' }), 403);
    assert.equal(await act('episodes', { seriesId: 'show' }), 200);
    assert.deepEqual(view().search.show.seasons, [0, 1, 2]);
    assert.deepEqual(view().search.results.map(r => r.id), ['e1']);
    assert.equal(await act('add', { itemId: 's2' }), 403);
    assert.equal(await act('episodes', { seriesId: 'show', season: 2 }), 200);
    assert.equal(await act('add', { itemId: 's2' }), 200);
    const [entry] = view().queue;
    assert.equal(entry.title, 'Fallout · S02E01 · The Innovator');
    assert.equal(entry.posterId, 'show');
    assert.equal(await act('play', { id: entry.id }), 403);
    assert.equal(await party.action(room, room.host, 'party:queue:play', { id: entry.id }), 200);
    assert.equal(room.selection.itemId, 's2');
});

test('queue: a changed host cannot inherit a pending series search', async () => {
    const room = makeRoom();
    const host = Object.assign(room.host, { auth: 'tok', userId: 'u1' });
    const party = createParty(makeDeps({ jelly: async path => {
        if (path.includes('parentId=')) room.host = { key: 'replacement' };
        return { ok: true, json: async () => ({ Items: [{ Id: 'show', Type: 'Series', PlayAccess: 'Full' }] }) };
    } }));
    await party.action(room, host, 'party:queue:search', { query: 'fallout' });
    assert.equal(await party.action(room, host, 'party:queue:episodes', { seriesId: 'show' }), 409);
    assert.equal(party.view(room, host).search.show, undefined);
});

test('queue: duplicate suggestions and per-viewer caps are rejected', async () => {
    const jelly = async () => ({ ok: true, json: async () => ({ Items: [
        { Id: 'a', Name: 'A', Type: 'Movie', PlayAccess: 'Full', RunTimeTicks: 100 },
        { Id: 'b', Name: 'B', Type: 'Movie', PlayAccess: 'Full', RunTimeTicks: 100 },
        { Id: 'c', Name: 'C', Type: 'Movie', PlayAccess: 'Full', RunTimeTicks: 100 },
    ] }) });
    const party = createParty(makeDeps({ jelly }));
    const room = makeRoom();
    room.host.auth = 'tok'; room.host.userId = 'u1';
    await party.action(room, room.host, 'party:queue:search', { query: 'x' });
    await party.action(room, room.host, 'party:queue:add', { itemId: 'a' });
    await party.action(room, room.host, 'party:queue:add', { itemId: 'b' });
    assert.equal(await party.action(room, room.host, 'party:queue:add', { itemId: 'c' }), 429); // per-viewer cap (2)
});

test('queue: upvote toggles a single vote per viewer', async () => {
    const jelly = async () => ({ ok: true, json: async () => ({ Items: [
        { Id: 'a', Name: 'A', Type: 'Movie', PlayAccess: 'Full', RunTimeTicks: 100 },
    ] }) });
    const party = createParty(makeDeps({ jelly }));
    const room = makeRoom();
    const guest = { key: 'guest1', here: true };
    room.viewers.set('guest1', guest);
    room.host.auth = 'tok'; room.host.userId = 'u1';
    await party.action(room, room.host, 'party:queue:search', { query: 'x' });
    await party.action(room, room.host, 'party:queue:add', { itemId: 'a' });
    const entryId = party.view(room, room.host).queue[0].id;
    assert.equal(await party.action(room, guest, 'party:queue:upvote', { id: entryId }), 200);
    assert.equal(party.view(room, guest).queue[0].votes, 2);
    assert.equal(await party.action(room, guest, 'party:queue:upvote', { id: entryId }), 200);
    assert.equal(party.view(room, guest).queue[0].votes, 1);
});

test('queue: a guest can remove their own suggestion but not someone else\'s', async () => {
    const jelly = async () => ({ ok: true, json: async () => ({ Items: [
        { Id: 'a', Name: 'A', Type: 'Movie', PlayAccess: 'Full', RunTimeTicks: 100 },
    ] }) });
    const party = createParty(makeDeps({ jelly }));
    const room = makeRoom();
    const guest = { key: 'guest1', here: true };
    room.viewers.set('guest1', guest);
    room.host.auth = 'tok'; room.host.userId = 'u1';
    await party.action(room, room.host, 'party:queue:search', { query: 'x' });
    await party.action(room, room.host, 'party:queue:add', { itemId: 'a' });
    const entryId = party.view(room, room.host).queue[0].id;
    assert.equal(await party.action(room, guest, 'party:queue:remove', { id: entryId }), 403);
    assert.equal(await party.action(room, room.host, 'party:queue:remove', { id: entryId }), 200);
    assert.equal(party.view(room, room.host).queue.length, 0);
});

test('queue: host play-next switches the movie and consumes the queue entry', async () => {
    const jelly = async () => ({ ok: true, json: async () => ({ Items: [
        { Id: 'a', Name: 'Movie A', Type: 'Movie', PlayAccess: 'Full', RunTimeTicks: 100 },
    ] }) });
    const party = createParty(makeDeps({ jelly }));
    const room = makeRoom();
    room.host.auth = 'tok'; room.host.userId = 'u1';
    await party.action(room, room.host, 'party:queue:search', { query: 'x' });
    await party.action(room, room.host, 'party:queue:add', { itemId: 'a' });
    const entryId = party.view(room, room.host).queue[0].id;
    assert.equal(await party.action(room, room.host, 'party:queue:play', { id: entryId }), 200);
    assert.equal(room.selection.itemId, 'a');
    assert.equal(party.view(room, room.host).queue.length, 0);
});

test('queue: play-next is blocked while a vote/poll is active', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    room.party = { queue: [{ id: 'q1', itemId: 'a', title: 'A', year: null, posterId: 'a', suggestedKey: 'host1', suggestedBy: 'Hostie', votes: ['host1'], addedAt: Date.now() }],
        searches: {}, intermission: null, ready: null, reactions: [] };
    room.poll = { id: 'p' };
    assert.equal(await party.action(room, room.host, 'party:queue:play', { id: 'q1' }), 409);
});

test('queue: a failed switch puts the entry back in the queue', async () => {
    const party = createParty(makeDeps({ switchTitle: async () => {} /* no-op: selection stays the same */ }));
    const room = makeRoom();
    room.party = { queue: [{ id: 'q1', itemId: 'a', title: 'A', year: null, posterId: 'a', suggestedKey: 'host1', suggestedBy: 'Hostie', votes: ['host1'], addedAt: Date.now() }],
        searches: {}, intermission: null, ready: null, reactions: [] };
    assert.equal(await party.action(room, room.host, 'party:queue:play', { id: 'q1' }), 409);
    assert.equal(party.view(room, room.host).queue.length, 1);
});

test('reset clears everything; onHostChanged only clears search caches', async () => {
    const jelly = async () => ({ ok: true, json: async () => ({ Items: [
        { Id: 'a', Name: 'A', Type: 'Movie', PlayAccess: 'Full', RunTimeTicks: 100 },
    ] }) });
    const party = createParty(makeDeps({ jelly }));
    const room = makeRoom();
    room.host.auth = 'tok'; room.host.userId = 'u1';
    await party.action(room, room.host, 'party:queue:search', { query: 'x' });
    await party.action(room, room.host, 'party:queue:add', { itemId: 'a' });
    party.onHostChanged(room);
    assert.equal(Object.keys(room.party.searches).length, 0);
    assert.equal(room.party.queue.length, 1);
    party.reset(room);
    assert.equal(room.party.queue.length, 0);
});

test('unknown action returns undefined', async () => {
    const party = createParty(makeDeps());
    const room = makeRoom();
    assert.equal(await party.action(room, room.host, 'party:nope', {}), undefined);
});
