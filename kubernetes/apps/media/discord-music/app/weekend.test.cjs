const test = require('node:test');
const assert = require('node:assert/strict');
const { schedule } = require('./weekend-polls.cjs');
const { tick, accept } = require('./weekend.cjs');

const calendar = schedule(Date.parse('2026-12-23T10:00Z'));
const nomination = { mediaId: 42, label: 'Arrival (2016)' };
const guildId = '1564671275316543508';

function weekend({ noVotes = false, denied = false } = {}) {
    const polls = new Map(), messages = [], downloads = [], launches = [];
    let event, available = false;
    const rest = {
        async get(path) {
            if (path.endsWith('/threads/active')) return { threads: [] };
            if (path.endsWith('/scheduled-events')) return [];
            if (path.endsWith('/channels')) return [];
            if (path.endsWith('/channels/voice')) return { id: 'voice' };
            if (path.endsWith('/scheduled-events/event')) return event;
            if (path.endsWith('/event/users')) return [{ user: { id: '42' } }, { user: { id: '44', bot: true } }];
            const poll = polls.get(path.split('/').pop());
            assert.ok(poll, path);
            return { poll: { answers: poll.answers.map((a, i) => ({ ...a, answer_id: i + 1 })), results: {
                is_finalized: true, answer_counts: noVotes ? [] : [{ id: poll.allow_multiselect ? 5 : 1, count: 2 }],
            } } };
        },
        async post(path, { body }) {
            if (path.endsWith('/threads')) {
                assert.equal(path, '/channels/1565145620509888662/threads');
                return { id: 'forum-post' };
            }
            if (path.endsWith('/channels')) {
                assert.equal(body.type, 2);
                assert.equal(body.parent_id, 'sidequest');
                return { id: 'voice' };
            }
            if (path.endsWith('/scheduled-events')) {
                if (denied) throw Object.assign(new Error('Permission denied'), { code: 50013 });
                assert.equal(body.scheduled_start_time, '2026-12-27T02:00:00.000Z');
                event = { id: 'event', ...body, status: 1 };
                return event;
            }
            assert.equal(path, '/channels/forum-post/messages');
            messages.push(body);
            const id = String(messages.length);
            if (body.poll) polls.set(id, body.poll);
            return { id };
        },
        async patch(path, { body }) {
            assert.equal(path, `/guilds/${guildId}/scheduled-events/event`);
            Object.assign(event, body);
        },
    };
    const media = {
        async suggestions() { return [nomination, { mediaId: 23, label: 'Another movie' }]; },
        async prepare(movie) { downloads.push(movie); return 'queued'; },
        async start(channel, movie) {
            launches.push([channel, movie]);
            return available ? 'https://discord.com/channels/g/voice/message' : null;
        },
    };
    const ctx = { calendar, rest, guildId, categoryId: 'sidequest', botId: 'bot', media,
        week: { id: calendar.id, nominations: [] }, save() {} };
    async function run(now) {
        ctx.now = now;
        await tick(ctx);
        ctx.week = JSON.parse(JSON.stringify(ctx.week));
        return ctx.week;
    }
    return { run, messages, polls, downloads, launches, ready() { available = true; } };
}

test('only the winning nomination is requested, a late import pings real RSVPs once, even after restarts', async () => {
    const { run, messages, polls, downloads, launches, ready } = weekend();
    const week = await run(calendar.openAt);
    assert.equal(accept(week, calendar, calendar.openAt, '1', nomination), null);
    assert.match(accept(week, calendar, calendar.openAt, '1', { mediaId: 2 }), /already/);
    assert.match(accept(week, calendar, calendar.openAt, '2', nomination), /Already/);
    assert.match(accept(week, calendar, calendar.nominationsClose, '2', { mediaId: 2 }), /closed/);
    await run(calendar.nominationsClose);
    await run(calendar.nominationsClose + 1000);
    assert.deepEqual(Array.from(polls.values(), p => [p.allow_multiselect, p.answers.length]), [[true, 9], [false, 2]]);
    assert.deepEqual(downloads, []);
    const { startsAt } = await run(calendar.closeAt);
    assert.equal(startsAt, calendar.slots[4].startsAt);
    await run(startsAt - 900000);
    assert.deepEqual(downloads, [nomination]);
    assert.deepEqual(launches, []);
    assert.equal((await run(startsAt)).notified, undefined);
    ready();
    await run(startsAt + 60000);
    await run(startsAt + 120000);
    assert.deepEqual(launches, [['voice', nomination], ['voice', nomination]]);
    assert.deepEqual(messages.flatMap(m => m.allowed_mentions.users ?? []), ['42']);
});

test('no votes means no download, event or launch', async () => {
    const { run, downloads, launches } = weekend({ noVotes: true });
    await run(calendar.openAt);
    await run(calendar.nominationsClose);
    assert.equal((await run(calendar.closeAt)).skipped, true);
    const week = await run(calendar.slots[0].startsAt);
    assert.equal(week.eventId, undefined);
    assert.deepEqual(downloads, []);
    assert.deepEqual(launches, []);
});

test('missing Create Events never substitutes poll voters for RSVPs or blocks the voice invite', async () => {
    const { run, downloads, messages, ready } = weekend({ denied: true });
    await run(calendar.openAt);
    await run(calendar.nominationsClose);
    const { startsAt } = await run(calendar.closeAt);
    await run(startsAt - 600000);
    ready();
    assert.equal((await run(startsAt)).done, true);
    assert.deepEqual(downloads, [nomination]);
    assert.deepEqual(messages.flatMap(m => m.allowed_mentions.users ?? []), []);
    assert.equal(messages.filter(m => m.content?.includes('Create Events')).length, 1);
});
