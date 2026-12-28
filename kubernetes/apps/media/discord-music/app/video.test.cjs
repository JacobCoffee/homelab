'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { buildQuery, streamProfile } = require('./video.cjs');

const tracks = {
    videoCodec: 'hevc10', defaultAudio: 2,
    audioCodecs: new Map([[2, 'eac3'], [3, 'aac']]),
    subtitles: [{ index: 4, text: true }, { index: 5, text: false }],
};
const base = { itemId: 'item-1', deviceId: 'device-1', playSessionId: 'session-1' };
function request(viewer, incoming, source = tracks) {
    return buildQuery({ ...base, ...streamProfile(source, viewer) }, incoming);
}

test('compatible video and audio stay at source resolution, bitrate and channel count', () => {
    for (const params of [request({ codecs: ['hevc10', 'eac3'] }),
        request({ audioIndex: 3 }, '', { ...tracks, videoCodec: 'h264' })]) {
        assert.equal(params.get('VideoCodec'), 'copy');
        assert.equal(params.get('AudioCodec'), 'copy');
        for (const key of ['MaxWidth', 'MaxHeight', 'VideoBitrate', 'AudioBitrate', 'TranscodingMaxAudioChannels']) {
            assert.equal(params.has(key), false);
        }
    }
});

test('HEVC Main 10 with unsupported Dolby audio converts only audio; text captions leave video intact', () => {
    const params = request({ codecs: ['hevc10'], subtitleIndex: 4 });
    assert.equal(params.get('VideoCodec'), 'copy');
    assert.equal(params.get('AudioCodec'), 'aac');
    assert.equal(params.get('AudioStreamIndex'), '2');
    assert.equal(params.has('SubtitleMethod'), false);
});

test('8-bit HEVC support does not imply Main 10 support, and compatible audio is preserved', () => {
    const params = request({ codecs: ['hevc'], audioIndex: 3 });
    assert.equal(params.get('VideoCodec'), 'h264');
    assert.equal(params.get('AllowVideoStreamCopy'), 'false');
    assert.equal(params.get('AudioCodec'), 'copy');
    assert.equal(params.get('AudioStreamIndex'), '3');
});

test('image subtitles force burn-in only for the viewer who selected them', () => {
    const params = request({ codecs: ['hevc10'], subtitleIndex: 5 });
    assert.equal(params.get('SubtitleStreamIndex'), '5');
    assert.equal(params.get('SubtitleMethod'), 'Encode');
    assert.equal(params.get('VideoCodec'), 'h264');
    assert.equal(request({ codecs: ['hevc10'] }).get('VideoCodec'), 'copy');
});

test('segment parameters cannot change the negotiated codecs, limits or upstream identity', () => {
    const params = request({ codecs: ['hevc10'] },
        'VideoStreamIndex=1&Tag=abc&VideoCodec=h264&VideoBitrate=500&AudioCodec=copy&DeviceId=other&api_key=bad');
    assert.equal(params.get('VideoStreamIndex'), '1');
    assert.equal(params.get('Tag'), 'abc');
    assert.equal(params.get('VideoCodec'), 'copy');
    assert.equal(params.get('AudioCodec'), 'aac');
    assert.equal(params.has('VideoBitrate'), false);
    assert.equal(params.get('DeviceId'), base.deviceId);
    assert.equal(params.has('api_key'), false);
});
