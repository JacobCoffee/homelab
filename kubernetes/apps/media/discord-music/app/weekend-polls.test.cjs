// Deterministic unit tests for weekend-polls.cjs. Run with: node --test weekend-polls.test.cjs
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
    schedule, pickWinnerIndex, postPoll, result, zonedEpoch, FIRST_WEEKEND_ID,
} = require('./weekend-polls.cjs');

function ct(year, month, day, hour, minute = 0) {
    return zonedEpoch(year, month, day, hour, minute);
}

// ---- schedule: ordinary week --------------------------------------------------------

test('schedule: a plain January week opens Mon 9am, nominations close Tue 6pm, both close Wed 6pm', () => {
    // Mon 2027-01-04 .. Sun 2027-01-10, weekend Fri 2027-01-08.
    const s = schedule(ct(2027, 1, 5, 12, 0)); // Tuesday noon, mid-week
    assert.equal(s.id, '2027-01-08');
    assert.equal(s.openAt, ct(2027, 1, 4, 9, 0));
    assert.equal(s.nominationsClose, ct(2027, 1, 5, 18, 0));
    assert.equal(s.closeAt, ct(2027, 1, 6, 18, 0));
});

test('schedule: every nowMs within the same Mon-Sun block resolves to the same weekend', () => {
    const monday = schedule(ct(2027, 1, 4, 0, 1));
    const sunday = schedule(ct(2027, 1, 10, 23, 0));
    assert.deepEqual(monday, sunday);
});

test('schedule: nine slots across Fri/Sat/Sun at 6pm/8pm/10pm CT, in order', () => {
    const s = schedule(ct(2027, 1, 5, 12, 0));
    assert.equal(s.slots.length, 9);
    const expected = [
        ['Friday 6:00 PM', ct(2027, 1, 8, 18, 0)],
        ['Friday 8:00 PM', ct(2027, 1, 8, 20, 0)],
        ['Friday 10:00 PM', ct(2027, 1, 8, 22, 0)],
        ['Saturday 6:00 PM', ct(2027, 1, 9, 18, 0)],
        ['Saturday 8:00 PM', ct(2027, 1, 9, 20, 0)],
        ['Saturday 10:00 PM', ct(2027, 1, 9, 22, 0)],
        ['Sunday 6:00 PM', ct(2027, 1, 10, 18, 0)],
        ['Sunday 8:00 PM', ct(2027, 1, 10, 20, 0)],
        ['Sunday 10:00 PM', ct(2027, 1, 10, 22, 0)],
    ];
    assert.deepEqual(s.slots.map(sl => [sl.label, sl.startsAt]), expected);
});

// ---- schedule: first (launch) weekend -----------------------------------------------

test('schedule: the first weekend (Dec 25 2026) shifts nominations/close one day later', () => {
    const s = schedule(ct(2026, 12, 23, 10, 0)); // "now" per the assignment
    assert.equal(s.id, FIRST_WEEKEND_ID);
    assert.equal(s.id, '2026-12-25');
    // openAt still follows the usual Monday-of-week rule (2026-12-21), even though
    // that instant has already passed by the time the bot is deployed.
    assert.equal(s.openAt, ct(2026, 12, 21, 9, 0));
    assert.equal(s.nominationsClose, ct(2026, 12, 23, 18, 0));
    assert.equal(s.closeAt, ct(2026, 12, 24, 18, 0));
});

test('schedule: the weekend right after launch is back to the usual Mon/Tue/Wed cadence', () => {
    const s = schedule(ct(2027, 1, 1, 10, 0));
    assert.equal(s.id, '2027-01-01');
    assert.equal(s.nominationsClose, ct(2026, 12, 29, 18, 0));
    assert.equal(s.closeAt, ct(2026, 12, 30, 18, 0));
});

// ---- schedule: DST boundaries --------------------------------------------------------

test('schedule: spring-forward week (CST -> CDT) keeps slots at correct wall-clock hours', () => {
    // 2027-03-14 is the US spring-forward date; the weekend is Fri 2027-03-12 (CST,
    // before the transition) - slots should still land on 18:00/20:00/22:00 local.
    const s = schedule(ct(2027, 3, 9, 10, 0));
    assert.equal(s.id, '2027-03-12');
    const fri6pm = s.slots.find(sl => sl.label === 'Friday 6:00 PM').startsAt;
    assert.equal(fri6pm, ct(2027, 3, 12, 18, 0));
    // CST is UTC-6: 18:00 CST == 00:00 UTC next day.
    assert.equal(new Date(fri6pm).getUTCHours(), 0);
});

test('schedule: fall-back week (CDT -> CST) keeps slots at correct wall-clock hours', () => {
    // 2027-11-07 is the US fall-back date; weekend after it is Fri 2027-11-12 (CST).
    const s = schedule(ct(2027, 11, 9, 10, 0));
    assert.equal(s.id, '2027-11-12');
    const sun10pm = s.slots.find(sl => sl.label === 'Sunday 10:00 PM').startsAt;
    assert.equal(sun10pm, ct(2027, 11, 14, 22, 0));
    // CST is UTC-6: 22:00 CST == 04:00 UTC next day.
    assert.equal(new Date(sun10pm).getUTCHours(), 4);
});

test('schedule: a week straddling the spring-forward transition still opens at 9am CST Monday', () => {
    // Mon 2027-03-08 is CST (-6); the transition to CDT happens Sun 2027-03-14 at 2am,
    // after this week's Wed close. openAt must use the pre-transition offset.
    const s = schedule(ct(2027, 3, 9, 10, 0));
    assert.equal(s.openAt, ct(2027, 3, 8, 9, 0));
    assert.equal(new Date(s.openAt).getUTCHours(), 15); // 09:00 CST == 15:00 UTC
});

// ---- pickWinnerIndex (pure tallying) -------------------------------------------------

test('pickWinnerIndex: highest count wins', () => {
    assert.equal(pickWinnerIndex([1, 5, 2]), 1);
});

test('pickWinnerIndex: a tie resolves to the first (lowest-index) label', () => {
    assert.equal(pickWinnerIndex([3, 3, 1]), 0);
});

test('pickWinnerIndex: no votes at all returns null', () => {
    assert.equal(pickWinnerIndex([0, 0, 0]), null);
});

// ---- postPoll: payload shape, idempotence, limits ------------------------------------

function fakeRest(overrides = {}) {
    const calls = [];
    return {
        calls,
        post: async (path, opts) => {
            calls.push({ method: 'post', path, opts });
            if (overrides.post) return overrides.post(path, opts);
            return { id: 'msg-1' };
        },
        get: async (path) => {
            calls.push({ method: 'get', path });
            if (overrides.get) return overrides.get(path);
            throw new Error('unexpected GET');
        },
    };
}

test('postPoll: posts a non-pinging native poll with the given labels and an idempotent nonce', async () => {
    const rest = fakeRest();
    const now = ct(2027, 1, 4, 9, 0);
    const closeAt = ct(2027, 1, 6, 18, 0);
    const id = await postPoll(rest, 'thread-1', {
        question: 'Which weekend works?', labels: ['Fri 6pm', 'Fri 8pm'], multi: true, closeAt, now, nonce: 'abc123',
    });
    assert.equal(id, 'msg-1');
    assert.equal(rest.calls.length, 1);
    const { path, opts } = rest.calls[0];
    assert.equal(path, '/channels/thread-1/messages');
    assert.equal(opts.body.nonce, 'abc123');
    assert.equal(opts.body.enforce_nonce, true);
    assert.deepEqual(opts.body.allowed_mentions, { parse: [] });
    assert.equal(opts.body.poll.question.text, 'Which weekend works?');
    assert.deepEqual(opts.body.poll.answers, [{ poll_media: { text: 'Fri 6pm' } }, { poll_media: { text: 'Fri 8pm' } }]);
    assert.equal(opts.body.poll.allow_multiselect, true);
    assert.equal(opts.body.poll.layout_type, 1);
});

test('postPoll: duration is whole hours and never ends before closeAt', async () => {
    const rest = fakeRest();
    const now = ct(2027, 1, 4, 9, 0);
    const closeAt = now + 90 * 60 * 1000; // 1.5 hours out
    await postPoll(rest, 'thread-1', { question: 'Q', labels: ['A', 'B'], closeAt, now, nonce: 'n1' });
    assert.equal(rest.calls[0].opts.body.poll.duration, 2); // ceil(1.5) = 2 whole hours
});

test('postPoll: rejects more than 10 answers', async () => {
    const rest = fakeRest();
    const labels = Array.from({ length: 11 }, (_, i) => `opt${i}`);
    await assert.rejects(
        postPoll(rest, 'thread-1', { question: 'Q', labels, closeAt: Date.now() + HOUR(), now: Date.now(), nonce: 'n' }),
        /at most 10 answers/,
    );
});

test('postPoll: rejects a closeAt that is not in the future', async () => {
    const rest = fakeRest();
    const now = Date.now();
    await assert.rejects(
        postPoll(rest, 'thread-1', { question: 'Q', labels: ['A'], closeAt: now, now, nonce: 'n' }),
        /future/,
    );
});

test('postPoll: rejects a missing nonce (no idempotence without one)', async () => {
    const rest = fakeRest();
    await assert.rejects(
        postPoll(rest, 'thread-1', { question: 'Q', labels: ['A'], closeAt: Date.now() + HOUR(), now: Date.now() }),
        /nonce/,
    );
});

test('postPoll: rejects an answer label over Discord\'s 55-character limit', async () => {
    const rest = fakeRest();
    await assert.rejects(
        postPoll(rest, 'thread-1', {
            question: 'Q', labels: ['x'.repeat(56)], closeAt: Date.now() + HOUR(), now: Date.now(), nonce: 'n',
        }),
        /55-character/,
    );
});

test('postPoll: throws on an unexpected (missing id) response instead of returning an unknown id', async () => {
    const rest = fakeRest({ post: async () => ({}) });
    await assert.rejects(
        postPoll(rest, 'thread-1', { question: 'Q', labels: ['A'], closeAt: Date.now() + HOUR(), now: Date.now(), nonce: 'n' }),
        /unexpected response/,
    );
});

function HOUR() { return 60 * 60 * 1000; }

// ---- result: answer-id mapping, ties/no-votes, finalization race, errors ------------

function poll(answers, counts, finalized = true) {
    return {
        poll: {
            answers: answers.map((text, i) => ({ answer_id: String(i + 1), poll_media: { text } })),
            results: finalized
                ? { is_finalized: true, answer_counts: counts.map((count, i) => ({ id: String(i + 1), count })) }
                : { is_finalized: false, answer_counts: counts.map((count, i) => ({ id: String(i + 1), count })) },
        },
    };
}

test('result: maps Discord answer ids back to the 0-based label index of the winner', async () => {
    const message = poll(['A', 'B', 'C'], [1, 5, 2]);
    const rest = fakeRest({ get: async () => message });
    assert.equal(await result(rest, 'thread-1', 'msg-1', ['A', 'B', 'C']), 1);
});

test('result: a tie resolves to the first label, matching pickWinnerIndex', async () => {
    const message = poll(['A', 'B'], [4, 4]);
    const rest = fakeRest({ get: async () => message });
    assert.equal(await result(rest, 'thread-1', 'msg-1', ['A', 'B']), 0);
});

test('result: no votes at all returns null, never a false winner', async () => {
    const message = poll(['A', 'B'], [0, 0]);
    const rest = fakeRest({ get: async () => message });
    assert.equal(await result(rest, 'thread-1', 'msg-1', ['A', 'B']), null);
});

test('result: an unfinalized poll is expired exactly once, then re-fetched until finalized', async () => {
    let gets = 0;
    let expires = 0;
    const rest = fakeRest({
        get: async () => {
            gets++;
            // First GET (pre-expire) and the first retry GET come back unfinalized;
            // the second retry GET reports finalized results.
            return poll(['A', 'B'], [1, 2], gets >= 3);
        },
        post: async (path) => {
            expires++;
            assert.equal(path, '/channels/thread-1/polls/msg-1/expire');
            return {};
        },
    });
    const winner = await result(rest, 'thread-1', 'msg-1', ['A', 'B']);
    assert.equal(winner, 1);
    assert.equal(expires, 1, 'expire must be called exactly once, never a double poll/expiry');
    assert.ok(gets >= 3);
});

test('result: throws rather than guessing a winner if results never finalize', async () => {
    const rest = fakeRest({
        get: async () => poll(['A', 'B'], [1, 2], false),
        post: async () => ({}),
    });
    await assert.rejects(result(rest, 'thread-1', 'msg-1', ['A', 'B']), /never finalized/);
});

test('result: tolerates expire failing (already expired/finalized natively) and still reads results', async () => {
    let gets = 0;
    const rest = fakeRest({
        get: async () => { gets++; return poll(['A', 'B'], [1, 2], gets >= 2); },
        post: async () => { throw Object.assign(new Error('poll already ended'), { status: 400 }); },
    });
    assert.equal(await result(rest, 'thread-1', 'msg-1', ['A', 'B']), 1);
});

test('result: throws an explicit error for a deleted message', async () => {
    const rest = fakeRest({ get: async () => { throw new Error('404: Unknown Message'); } });
    await assert.rejects(result(rest, 'thread-1', 'missing', ['A']), /deleted or inaccessible/);
});

test('result: throws an explicit error for a message with no poll (malformed)', async () => {
    const rest = fakeRest({ get: async () => ({ id: 'msg-1', content: 'not a poll' }) });
    await assert.rejects(result(rest, 'thread-1', 'msg-1', ['A']), /no poll/);
});

test('result: throws when the label set does not match the poll\'s actual answers', async () => {
    const message = poll(['A', 'B'], [1, 2]);
    const rest = fakeRest({ get: async () => message });
    await assert.rejects(result(rest, 'thread-1', 'msg-1', ['A', 'C']), /no poll answer matches/);
});

test('result: throws when the label count does not match the poll\'s answer count', async () => {
    const message = poll(['A', 'B', 'C'], [1, 2, 3]);
    const rest = fakeRest({ get: async () => message });
    await assert.rejects(result(rest, 'thread-1', 'msg-1', ['A', 'B']), /3 answers but 2 labels/);
});
