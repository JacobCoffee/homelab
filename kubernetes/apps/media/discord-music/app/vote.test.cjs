// Deterministic unit tests for vote.cjs. Run with: node vote.test.cjs
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vote = require('./vote.cjs');

const options = () => vote.buildOptions([
    { id: 'a', title: 'Alpha', year: 2001, posterId: 'a' },
    { id: 'b', title: 'Bravo', year: 2002, posterId: 'b' },
    { id: 'c', title: 'Charlie', year: 2003, posterId: 'c' },
]);

test('buildOptions dedupes and caps at the limit, keeping recommendation order', () => {
    const built = vote.buildOptions([
        { id: 'x', title: 'X' }, { id: 'x', title: 'X dup' }, { id: 'y', title: 'Y' },
        { id: 'z', title: 'Z' }, { id: 'w', title: 'W' },
    ], 3);
    assert.deepEqual(built.map(o => o.id), ['x', 'y', 'z']);
});

test('buildOptions skips malformed entries', () => {
    const built = vote.buildOptions([null, { title: 'no id' }, { id: 'ok', title: 'OK' }]);
    assert.deepEqual(built.map(o => o.id), ['ok']);
});

test('voting: a cast ballot is reflected in the poll view tally', () => {
    const poll = vote.createPoll({ id: 'p1', manual: true, options: options(), now: 0 });
    assert.equal(vote.castVote(poll, 'viewer-1', 'b'), true);
    const view = vote.pollView(poll, 'viewer-1', 0);
    assert.equal(view.mine, 'b');
    assert.deepEqual(view.options.map(o => o.votes), [0, 1, 0]);
});

test('voting: an unknown option id is rejected and never recorded', () => {
    const poll = vote.createPoll({ id: 'p1', manual: true, options: options(), now: 0 });
    assert.equal(vote.castVote(poll, 'viewer-1', 'nope'), false);
    assert.equal(poll.votes.size, 0);
});

test('voting: a viewer gets exactly one editable ballot, overwritten by a later vote', () => {
    const poll = vote.createPoll({ id: 'p1', manual: true, options: options(), now: 0 });
    vote.castVote(poll, 'viewer-1', 'a');
    vote.castVote(poll, 'viewer-1', 'c');
    assert.equal(poll.votes.size, 1);
    assert.equal(poll.votes.get('viewer-1'), 'c');
    const tally = vote.tally(poll);
    assert.equal(tally.get('a'), undefined);
    assert.equal(tally.get('c'), 1);
});

test('isolation: ballots from different viewers never clash', () => {
    const poll = vote.createPoll({ id: 'p1', manual: true, options: options(), now: 0 });
    vote.castVote(poll, 'viewer-1', 'a');
    vote.castVote(poll, 'viewer-2', 'b');
    vote.castVote(poll, 'viewer-3', 'a');
    assert.equal(vote.pollView(poll, 'viewer-1', 0).mine, 'a');
    assert.equal(vote.pollView(poll, 'viewer-2', 0).mine, 'b');
    assert.equal(vote.pollView(poll, 'viewer-4', 0).mine, null);
    const tally = vote.tally(poll);
    assert.equal(tally.get('a'), 2);
    assert.equal(tally.get('b'), 1);
});

test('isolation: two independent polls never share vote state', () => {
    const first = vote.createPoll({ id: 'p1', manual: true, options: options(), now: 0 });
    const second = vote.createPoll({ id: 'p2', manual: false, options: options(), now: 0 });
    vote.castVote(first, 'viewer-1', 'a');
    assert.equal(second.votes.size, 0);
    assert.equal(vote.pickWinner(second), null);
});

test('ties resolve by suggestion order, not by vote insertion order', () => {
    const poll = vote.createPoll({ id: 'p1', manual: true, options: options(), now: 0 });
    vote.castVote(poll, 'viewer-1', 'c');
    vote.castVote(poll, 'viewer-2', 'a');
    const winner = vote.pickWinner(poll);
    assert.equal(winner.id, 'a');
});

test('pickWinner returns null when nobody voted', () => {
    const poll = vote.createPoll({ id: 'p1', manual: true, options: options(), now: 0 });
    assert.equal(vote.pickWinner(poll), null);
});

test('everyone can edit until the full 30 seconds elapse, even when all voted', () => {
    const poll = vote.createPoll({ id: 'p1', manual: true, options: options(), now: 1000 });
    vote.castVote(poll, 'a', 'a');
    vote.castVote(poll, 'b', 'b');
    assert.equal(vote.isDue(poll, 30999), false);
    vote.castVote(poll, 'a', 'b');
    assert.equal(vote.isDue(poll, 31000), true);
    assert.equal(vote.pickWinner(poll).id, 'b');
});

test('pollView marks an automatic (at-end) poll vs. a manual one', () => {
    const manual = vote.createPoll({ id: 'p1', manual: true, options: options(), now: 0 });
    const atEnd = vote.createPoll({ id: 'p2', manual: false, options: options(), now: 0 });
    assert.equal(vote.pollView(manual, 'v', 0).atEnd, false);
    assert.equal(vote.pollView(atEnd, 'v', 0).atEnd, true);
});

test('pollView remainingMs never goes negative past the deadline', () => {
    const poll = vote.createPoll({ id: 'p1', manual: true, options: options(), now: 0, durationMs: 5000 });
    assert.equal(vote.pollView(poll, 'v', 9000).remainingMs, 0);
});

test('transitions: a fully entitled, playable movie produces a transition plan', () => {
    const option = { id: 'b', title: 'Bravo', year: 2002, posterId: 'b' };
    const plan = vote.planTransition(option, { entitled: true,
        movie: { title: 'Bravo', overview: 'ov', rating: 'PG', year: 2002, durationSeconds: 5400, playAccess: 'Full' } });
    assert.deepEqual(plan, { title: 'Bravo', episode: null, overview: 'ov', rating: 'PG', year: 2002,
        duration: 5400, itemId: 'b', posterId: 'b' });
});

test('transitions: lost entitlement blocks the switch even with a valid movie record', () => {
    const option = { id: 'b', title: 'Bravo' };
    const plan = vote.planTransition(option, { entitled: false,
        movie: { title: 'Bravo', durationSeconds: 5400, playAccess: 'Full' } });
    assert.equal(plan, null);
});

test('transitions: a missing movie lookup blocks the switch', () => {
    const option = { id: 'b', title: 'Bravo' };
    assert.equal(vote.planTransition(option, { entitled: true, movie: null }), null);
});

test('transitions: restricted play access blocks the switch', () => {
    const option = { id: 'b', title: 'Bravo' };
    const plan = vote.planTransition(option, { entitled: true,
        movie: { title: 'Bravo', durationSeconds: 5400, playAccess: 'Partial' } });
    assert.equal(plan, null);
});

test('transitions: a zero or missing duration blocks the switch', () => {
    const option = { id: 'b', title: 'Bravo' };
    assert.equal(vote.planTransition(option, { entitled: true,
        movie: { title: 'Bravo', durationSeconds: 0, playAccess: 'Full' } }), null);
});
