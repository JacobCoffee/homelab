// Deterministic unit tests for movie-event.cjs. Run with: node --test movie-event.test.cjs
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const movieEvent = require('./movie-event.cjs');

const GUILD_ID = 'guild-1';
const CATEGORY_ID = 'category-1';
const BOT_ID = 'bot-1';

// Minimal router double for discord.js REST: handlers match on method + a route
// prefix/regex and record every call so assertions can check what was (and
// crucially, was not) sent to Discord.
function fakeRest(handlers) {
    const calls = [];
    async function dispatch(method, route, opts) {
        calls.push({ method, route, opts });
        for (const h of handlers) {
            if (h.method !== method) continue;
            const match = typeof h.route === 'string' ? route === h.route : h.route.test(route);
            if (match) return h.handle(route, opts, calls);
        }
        throw new Error(`unhandled ${method} ${route}`);
    }
    return {
        calls,
        get: (route, opts) => dispatch('get', route, opts),
        post: (route, opts) => dispatch('post', route, opts),
        patch: (route, opts) => dispatch('patch', route, opts),
    };
}

function baseWeek(overrides = {}) {
    return {
        id: '2026-12-25',
        startsAt: Date.parse('2026-12-26T01:00:00.000Z'),
        movie: { mediaId: 42, label: 'Arrival (2016)', runtime: 116 },
        threadId: 'thread-1',
        ...overrides,
    };
}

function ctxFor(week, handlers, extra = {}) {
    let saves = 0;
    return {
        ctx: {
            rest: fakeRest(handlers),
            guildId: GUILD_ID,
            categoryId: CATEGORY_ID,
            botId: BOT_ID,
            week,
            save: () => { saves += 1; },
            now: Date.parse('2026-12-25T12:00:00.000Z'),
            ...extra,
        },
        saves: () => saves,
    };
}

test('schedules the chosen time without opening a voice channel days early', async () => {
    const week = baseWeek();
    const { ctx } = ctxFor(week, [
        { method: 'get', route: `/guilds/${GUILD_ID}/scheduled-events`, handle: () => [] },
        { method: 'post', route: `/guilds/${GUILD_ID}/scheduled-events`, handle: (_r, opts) => {
            assert.equal(opts.body.entity_type, movieEvent.ENTITY_TYPE_EXTERNAL);
            assert.equal(opts.body.scheduled_start_time, new Date(week.startsAt).toISOString());
            assert.match(opts.body.description, /Arrival \(2016\)/);
            assert.match(opts.body.description, /thread-1/);
            return { id: 'event-1' };
        } },
    ]);

    await movieEvent.ensureEvent(ctx);

    assert.equal(week.channelId, undefined);
    assert.equal(week.eventId, 'event-1');
});

test('ensureEvent reuses an existing Patch Cinema channel instead of making another', async () => {
    const week = baseWeek({ eventId: 'event-1' });
    let created = false;
    const { ctx } = ctxFor(week, [
        { method: 'get', route: `/channels/old-voice`, handle: () => { throw Object.assign(new Error('gone'), { status: 404 }); } },
        { method: 'get', route: `/guilds/${GUILD_ID}/channels`, handle: () => [
            { id: 'voice-existing', type: movieEvent.CHANNEL_TYPE_VOICE, parent_id: CATEGORY_ID, name: 'Patch Cinema' },
        ] },
        { method: 'post', route: `/guilds/${GUILD_ID}/channels`, handle: () => { created = true; return { id: 'voice-new' }; } },
        { method: 'get', route: `/guilds/${GUILD_ID}/scheduled-events/event-1`, handle: () => ({
            status: movieEvent.EVENT_STATUS_SCHEDULED, entity_type: movieEvent.ENTITY_TYPE_EXTERNAL,
        }) },
    ]);
    week.channelId = 'old-voice';
    ctx.now = week.startsAt - 60000;
    ctx.rest.patch = async (_route, { body }) => assert.equal(body.channel_id, 'voice-existing');

    await movieEvent.ensureEvent(ctx);

    assert.equal(created, false);
    assert.equal(week.channelId, 'voice-existing');
});

test('ensureEvent reconciles a crash-lost event id by matching the scheduled start time', async () => {
    const week = baseWeek({ channelId: 'voice-1' });
    const startIso = new Date(week.startsAt).toISOString();
    let postCalled = false;
    const { ctx } = ctxFor(week, [
        { method: 'get', route: `/channels/voice-1`, handle: () => ({ id: 'voice-1' }) },
        { method: 'get', route: `/guilds/${GUILD_ID}/scheduled-events`, handle: () => [
            { id: 'raid', scheduled_start_time: startIso, creator_id: 'other', name: 'Raid' },
            { id: 'event-recovered', creator_id: BOT_ID, name: 'Movie Night: Arrival (2016)', scheduled_start_time: startIso, status: movieEvent.EVENT_STATUS_SCHEDULED },
        ] },
        { method: 'post', route: `/guilds/${GUILD_ID}/scheduled-events`, handle: () => { postCalled = true; return { id: 'should-not-happen' }; } },
    ]);

    await movieEvent.ensureEvent(ctx);

    assert.equal(postCalled, false);
    assert.equal(week.eventId, 'event-recovered');
    assert.equal(week.cancelled, undefined);
});

test('ensureEvent respects a canceled event found during crash reconciliation', async () => {
    const week = baseWeek({ channelId: 'voice-1' });
    const startIso = new Date(week.startsAt).toISOString();
    const { ctx } = ctxFor(week, [
        { method: 'get', route: `/channels/voice-1`, handle: () => ({ id: 'voice-1' }) },
        { method: 'get', route: `/guilds/${GUILD_ID}/scheduled-events`, handle: () => [
            { id: 'event-dead', creator_id: BOT_ID, name: 'Movie Night: Arrival (2016)', scheduled_start_time: startIso, status: movieEvent.EVENT_STATUS_CANCELED },
        ] },
    ]);

    await movieEvent.ensureEvent(ctx);

    assert.equal(week.cancelled, true);
    assert.equal(week.eventId, undefined);
});

test('ensureEvent marks the week cancelled when the live event was deleted, and never recreates it', async () => {
    const week = baseWeek({ channelId: 'voice-1', eventId: 'event-1' });
    const { ctx } = ctxFor(week, [
        { method: 'get', route: `/channels/voice-1`, handle: () => ({ id: 'voice-1' }) },
        { method: 'get', route: `/guilds/${GUILD_ID}/scheduled-events/event-1`, handle: () => {
            throw Object.assign(new Error('unknown event'), { status: 404 });
        } },
    ]);

    ctx.now = week.startsAt;
    await movieEvent.ensureEvent(ctx);
    assert.equal(week.cancelled, true);

    // A later tick must no-op entirely: no REST calls at all once cancelled.
    const callsBefore = ctx.rest.calls.length;
    await movieEvent.ensureEvent(ctx);
    assert.equal(ctx.rest.calls.length, callsBefore);
});

test('ensureEvent only switches to a voice entity at T-15 minutes, not earlier', async () => {
    const week = baseWeek({ channelId: 'voice-1', eventId: 'event-1' });
    let patched = null;
    const handlers = [
        { method: 'get', route: `/channels/voice-1`, handle: () => ({ id: 'voice-1' }) },
        { method: 'get', route: `/guilds/${GUILD_ID}/scheduled-events/event-1`, handle: () => ({
            status: movieEvent.EVENT_STATUS_SCHEDULED, entity_type: movieEvent.ENTITY_TYPE_EXTERNAL,
        }) },
        { method: 'patch', route: `/guilds/${GUILD_ID}/scheduled-events/event-1`, handle: (_r, opts) => { patched = opts.body; return {}; } },
    ];

    const { ctx: tooEarly } = ctxFor(week, handlers, { now: week.startsAt - 20 * 60 * 1000 });
    await movieEvent.ensureEvent(tooEarly);
    assert.equal(patched, null);
    assert.equal(week.switchedToVoice, undefined);

    const { ctx: atLead } = ctxFor(week, handlers, { now: week.startsAt - 15 * 60 * 1000 });
    await movieEvent.ensureEvent(atLead);
    assert.deepEqual(patched, { entity_type: movieEvent.ENTITY_TYPE_VOICE, channel_id: 'voice-1', entity_metadata: null });
    assert.equal(week.switchedToVoice, true);
});

test('ensureEvent caches paginated subscribers before activating at showtime', async () => {
    const week = baseWeek({ channelId: 'voice-1', eventId: 'event-1' });
    const page1 = Array.from({ length: 100 }, (_, i) => ({ user_id: `user-${i}` }));
    const page2 = [{ user_id: 'user-100' }, { user_id: BOT_ID }];
    let activated = null;
    const { ctx } = ctxFor(week, [
        { method: 'get', route: `/channels/voice-1`, handle: () => ({ id: 'voice-1' }) },
        { method: 'get', route: `/guilds/${GUILD_ID}/scheduled-events/event-1`, handle: () => ({
            status: movieEvent.EVENT_STATUS_SCHEDULED, entity_type: movieEvent.ENTITY_TYPE_VOICE,
        }) },
        { method: 'get', route: /scheduled-events\/event-1\/users/, handle: (_r, opts) => {
            return opts.query.get('after') ? page2 : page1;
        } },
        { method: 'patch', route: `/guilds/${GUILD_ID}/scheduled-events/event-1`, handle: (_r, opts) => { activated = opts.body; return {}; } },
    ], { now: week.startsAt });

    await movieEvent.ensureEvent(ctx);

    assert.equal(week.subscribers.length, 101); // bot id filtered out of the 102 raw entries
    assert.ok(!week.subscribers.includes(BOT_ID));
    assert.deepEqual(activated, { status: movieEvent.EVENT_STATUS_ACTIVE });
    assert.equal(week.activated, true);
});

test('notifyGuests does not send and does not claim readiness when the launch is not ready', async () => {
    const week = baseWeek({ channelId: 'voice-1', subscribers: ['u1'] });
    const { ctx } = ctxFor(week, []);

    const result = await movieEvent.notifyGuests(ctx, { messageUrl: null, ready: false });

    assert.equal(result.sent, false);
    assert.equal(week.notified, undefined);
    assert.equal(ctx.rest.calls.length, 0);
});

test('notifyGuests dedupes subscribers, excludes the bot, chunks over the mention limit, and locks down mentions', async () => {
    const subscribers = Array.from({ length: 90 }, (_, i) => `user-${i}`);
    subscribers.push('user-0', BOT_ID); // duplicate + bot id must both be dropped
    const week = baseWeek({ channelId: 'voice-1', subscribers });
    const posted = [];
    const { ctx } = ctxFor(week, [
        { method: 'post', route: `/channels/thread-1/messages`, handle: (_r, opts) => { posted.push(opts.body); return {}; } },
    ]);

    const result = await movieEvent.notifyGuests(ctx, { messageUrl: 'https://discord.com/x', ready: true });

    assert.equal(posted.length, 2);
    assert.equal(posted[0].allowed_mentions.parse.length, 0);
    assert.deepEqual(posted.flatMap(p => p.allowed_mentions.users), subscribers.slice(0, 90));
    assert.ok(posted.every(p => p.content.length <= 2000 && p.enforce_nonce));
    assert.match(posted[0].content, /<#voice-1>/);
    assert.match(posted[0].content, /https:\/\/discord\.com\/x/);
    assert.equal(result.recipients, 90);
    assert.equal(week.notified, true);
});

test('notifyGuests is idempotent: a second call for an already-notified week sends nothing more', async () => {
    const week = baseWeek({ channelId: 'voice-1', subscribers: ['u1'], notified: true, notifiedChunks: 1 });
    const { ctx } = ctxFor(week, []);

    const result = await movieEvent.notifyGuests(ctx, { messageUrl: 'https://discord.com/x', ready: true });

    assert.equal(result.sent, false);
    assert.equal(ctx.rest.calls.length, 0);
});

test('notifyGuests resumes from a partial chunk count left over from a crash', async () => {
    const subscribers = Array.from({ length: 90 }, (_, i) => `user-${i}`);
    const week = baseWeek({ channelId: 'voice-1', subscribers, notifiedChunks: 1 });
    const posted = [];
    const { ctx } = ctxFor(week, [
        { method: 'post', route: `/channels/thread-1/messages`, handle: (_r, opts) => { posted.push(opts.body); return {}; } },
    ]);

    await movieEvent.notifyGuests(ctx, { messageUrl: 'https://discord.com/x', ready: true });

    assert.equal(posted.length, 1); // only the remaining second chunk is sent
    assert.deepEqual(posted[0].allowed_mentions.users, subscribers.slice(movieEvent.MAX_MENTIONS_PER_MESSAGE));
    assert.equal(week.notified, true);
});

test('chunkArray and dedupeSubscribers are pure helpers', () => {
    assert.deepEqual(movieEvent.chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
    assert.deepEqual(movieEvent.dedupeSubscribers(['a', 'b', 'a', null, BOT_ID], BOT_ID), ['a', 'b']);
});
