import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldSync } from './streaming.js';

function player(end, readyState = 3) {
    return { currentTime: 100, readyState, buffered: { length: 1, start: () => 90, end: () => end } };
}

const room = { position: 110, duration: 300 };

test('a recovering player keeps downloading until it can catch up without immediately stalling', () => {
    assert.equal(shouldSync(player(100, 2), room, false), false);
    assert.equal(shouldSync(player(104), room, false), false);
    assert.equal(shouldSync(player(111), room, false), false);
    assert.equal(shouldSync(player(116), room, false), true);
    assert.equal(shouldSync(player(112), { ...room, duration: 112 }, false), true);
});

test('an explicit seek or pause can interrupt a stall, but not an in-flight seek', () => {
    const video = player(100, 2);
    assert.equal(shouldSync(video, room, true), true);
    assert.equal(shouldSync(video, { ...room, paused: true }, false), true);
    video.seeking = true;
    assert.equal(shouldSync(video, room, true), false);
});

test('ordinary drift is tolerated and a long disconnect cannot strand a recovered viewer', () => {
    assert.equal(shouldSync(player(140), { ...room, position: 101 }, false), false);
    assert.equal(shouldSync(player(140), { ...room, position: 95 }, false), true);
    const distant = { ...room, position: 190 };
    assert.equal(shouldSync(player(103), distant, false, 60), false);
    assert.equal(shouldSync(player(140), distant, false, 60), true);
    assert.equal(shouldSync(player(112), distant, false, 15), true);
});
