// Deterministic unit tests for metrics.cjs. Run with: node metrics.test.cjs
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createMetrics } = require('./metrics.cjs');

function room({ host = {}, restoring = false, duration = 3600, viewers = [] } = {}) {
    const map = new Map();
    for (const viewer of viewers) map.set(viewer.key ?? viewer, viewer);
    return { host, restoring, selection: { duration }, viewers: map };
}

function metrics(overrides = {}) {
    return createMetrics({
        present: () => true,
        position: () => 0,
        getRooms: () => new Map(),
        intervalMs: 3600000,
        ...overrides,
    });
}

test('render() exposes text-format counters, gauges, and histograms', () => {
    const m = metrics();
    m.recordRequest({ target: 'jellyfin-api', outcome: 'ok', durationMs: 120 });
    const text = m.render();
    assert.match(text, /# TYPE patch_cinema_requests_total counter/);
    assert.match(text, /patch_cinema_requests_total\{target="jellyfin-api",outcome="ok"\} 1/);
    assert.match(text, /# TYPE patch_cinema_request_duration_seconds histogram/);
    assert.match(text, /patch_cinema_request_duration_seconds_bucket\{le="\+Inf"\} 1/);
});

test('sample() counts only present viewers, split into active rooms and buffering state', () => {
    const now = Date.now();
    const host = { key: 'host', health: { at: now, buffering: false, buffer: 20, position: 100, height: 1080, dropped: 0 } };
    const stuck = { key: 'guest', health: { at: now, buffering: true, buffer: 0.5, position: 90, height: 360, dropped: 3 } };
    const r = room({ host, viewers: [host, stuck] });
    const m = metrics({
        present: () => true,
        position: () => 100,
        getRooms: () => new Map([['g:c', r]]),
    });
    m.sample();
    const text = m.render();
    assert.match(text, /patch_cinema_rooms_active 1/);
    assert.match(text, /patch_cinema_viewers_present 2/);
    assert.match(text, /patch_cinema_viewers_buffering 1/);
    assert.match(text, /patch_cinema_viewer_lag_seconds_sum 10/); // |100 - 90|, host excluded
});

test('sample() flags viewers with no fresh health report as stale, not buffering', () => {
    const stale = { key: 'guest', health: { at: Date.now() - 60000, buffering: true } };
    const r = room({ host: stale, viewers: [stale] });
    const m = metrics({ getRooms: () => new Map([['g:c', r]]) });
    m.sample();
    const text = m.render();
    assert.match(text, /patch_cinema_viewers_stale 1/);
    assert.match(text, /patch_cinema_viewers_buffering 0/);
});

test('completed screenings do not trigger stale alerts or dilute the live buffering ratio', () => {
    const ended = room({ duration: 120, viewers: [{ key: 'left-open' }] });
    const live = room({ duration: 300, viewers: [{ key: 'watching', health: { at: Date.now(), buffering: true } }] });
    const m = metrics({ getRooms: () => new Map([['finished', ended], ['live', live]]), position: () => 120 });
    m.sample();
    const text = m.render();
    assert.match(text, /patch_cinema_viewers_present 1/);
    assert.match(text, /patch_cinema_viewers_buffering 1/);
    assert.match(text, /patch_cinema_viewers_stale 0/);
    m.stop();
});

test('sample() treats dropped-frame counts as monotonic, reporting only the delta', () => {
    const now = Date.now();
    const viewer = { key: 'guest', health: { at: now, dropped: 5 } };
    const r = room({ host: viewer, viewers: [viewer] });
    const m = metrics({ getRooms: () => new Map([['g:c', r]]) });
    m.sample();
    viewer.health = { at: now, dropped: 12 };
    m.sample();
    assert.match(m.render(), /patch_cinema_viewer_dropped_frames_total 7/);
});

test('sample() treats a lower dropped-frame count as a fresh session, not a negative delta', () => {
    const now = Date.now();
    const viewer = { key: 'guest', health: { at: now, dropped: 20 } };
    const r = room({ host: viewer, viewers: [viewer] });
    const m = metrics({ getRooms: () => new Map([['g:c', r]]) });
    m.sample();
    viewer.health = { at: now, dropped: 3 }; // reconnected: new video element, counter reset
    m.sample();
    assert.match(m.render(), /patch_cinema_viewer_dropped_frames_total 3/);
});

test('timeRequest records "ok" on success and "timeout" on an AbortError', async () => {
    const m = metrics();
    await m.timeRequest('jellyfin-api', async () => 'fine');
    await assert.rejects(m.timeRequest('jellyfin-api', async () => {
        throw Object.assign(new Error('timed out'), { name: 'AbortError' });
    }));
    await assert.rejects(m.timeRequest('jellyfin-api', async () => { throw new Error('boom'); }));
    const text = m.render();
    assert.match(text, /patch_cinema_requests_total\{target="jellyfin-api",outcome="ok"\} 1/);
    assert.match(text, /patch_cinema_requests_total\{target="jellyfin-api",outcome="timeout"\} 1/);
    assert.match(text, /patch_cinema_requests_total\{target="jellyfin-api",outcome="error"\} 1/);
});

test('recordRequest only adds bytes when positive', () => {
    const m = metrics();
    m.recordRequest({ target: 'segment', outcome: 'ok', durationMs: 5, bytes: 0 });
    m.recordRequest({ target: 'segment', outcome: 'ok', durationMs: 5, bytes: 4096 });
    assert.match(m.render(), /patch_cinema_request_bytes_total\{target="segment"\} 4096/);
});
