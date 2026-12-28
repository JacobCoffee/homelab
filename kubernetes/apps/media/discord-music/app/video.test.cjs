// Deterministic unit tests for video.cjs's quality-ladder query building.
// Run with: node video.test.cjs
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { buildQuery, RENDITIONS, DEFAULT_QUALITY } = require('./video.cjs');

const baseOpts = { itemId: 'item-1', deviceId: 'device-1', playSessionId: 'session-1' };

test('buildQuery maps a known quality to its rendition triple', () => {
    const params = buildQuery({ ...baseOpts, quality: 360 }, 'master');
    assert.equal(params.get('MaxWidth'), String(RENDITIONS[360].maxWidth));
    assert.equal(params.get('MaxHeight'), String(RENDITIONS[360].maxHeight));
    assert.equal(params.get('VideoBitrate'), RENDITIONS[360].videoBitrate);
});

test('buildQuery falls back to DEFAULT_QUALITY for a missing or unknown quality', () => {
    const missing = buildQuery({ ...baseOpts }, 'master');
    const unknown = buildQuery({ ...baseOpts, quality: 2160 }, 'master');
    for (const params of [missing, unknown]) {
        assert.equal(params.get('MaxWidth'), String(RENDITIONS[DEFAULT_QUALITY].maxWidth));
        assert.equal(params.get('MaxHeight'), String(RENDITIONS[DEFAULT_QUALITY].maxHeight));
        assert.equal(params.get('VideoBitrate'), RENDITIONS[DEFAULT_QUALITY].videoBitrate);
    }
});

test('buildQuery preserves the previous fixed 720p default exactly', () => {
    // Regression guard: rooms/viewers without a stored preference must see identical
    // behavior to the pre-ABR hardcoded 1280x720 / 3.2Mbps transcode.
    const params = buildQuery(baseOpts, 'master');
    assert.equal(params.get('MaxWidth'), '1280');
    assert.equal(params.get('MaxHeight'), '720');
    assert.equal(params.get('VideoBitrate'), '3200000');
});

test('buildQuery still passes through only allow-listed sub-playlist params', () => {
    const params = buildQuery({ ...baseOpts, quality: 1080 }, 'sub',
        'VideoStreamIndex=0&Tag=abc&EvilParam=1');
    assert.equal(params.get('VideoStreamIndex'), '0');
    assert.equal(params.get('Tag'), 'abc');
    assert.equal(params.get('EvilParam'), null);
    assert.equal(params.get('MaxHeight'), String(RENDITIONS[1080].maxHeight));
});

test('buildQuery sets AudioStreamIndex and subtitle burn-in params when provided', () => {
    const params = buildQuery({ ...baseOpts, quality: 480, audioIndex: 2, subtitleIndex: 3 }, 'master');
    assert.equal(params.get('AudioStreamIndex'), '2');
    assert.equal(params.get('SubtitleStreamIndex'), '3');
    assert.equal(params.get('SubtitleMethod'), 'Encode');
    assert.equal(params.get('AllowVideoStreamCopy'), 'false');
});
