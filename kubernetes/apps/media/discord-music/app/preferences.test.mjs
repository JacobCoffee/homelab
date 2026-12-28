import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSdhLabel, isEnglishTrack, pickSubtitleTrack, fingerprintTracks, clamp, formatOffset } from './preferences.js';

test('isSdhLabel matches common SDH/CC markers only', () => {
    assert.equal(isSdhLabel('English (SDH)'), true);
    assert.equal(isSdhLabel('English [CC]'), true);
    assert.equal(isSdhLabel('Closed Caption'), true);
    assert.equal(isSdhLabel('English'), false);
    assert.equal(isSdhLabel(''), false);
    assert.equal(isSdhLabel(undefined), false);
});

test('isEnglishTrack matches by language code or label', () => {
    assert.equal(isEnglishTrack({ language: 'eng', label: 'English' }), true);
    assert.equal(isEnglishTrack({ language: 'en', label: 'Forced' }), true);
    assert.equal(isEnglishTrack({ language: 'spa', label: 'English dub notes' }), true);
    assert.equal(isEnglishTrack({ language: 'fre', label: 'French' }), false);
    assert.equal(isEnglishTrack({}), false);
});

test('pickSubtitleTrack returns null for off or empty lists', () => {
    const subs = [{ index: 1, language: 'eng', label: 'English' }];
    assert.equal(pickSubtitleTrack(subs, 'off'), null);
    assert.equal(pickSubtitleTrack([], 'english'), null);
    assert.equal(pickSubtitleTrack(undefined, 'english'), null);
});

test('pickSubtitleTrack prefers non-SDH English track for "english" mode', () => {
    const subs = [
        { index: 1, language: 'eng', label: 'English (SDH)' },
        { index: 2, language: 'eng', label: 'English' },
        { index: 3, language: 'fre', label: 'French' },
    ];
    assert.equal(pickSubtitleTrack(subs, 'english').index, 2);
});

test('pickSubtitleTrack falls back to any English track when only SDH exists', () => {
    const subs = [
        { index: 1, language: 'eng', label: 'English (SDH)' },
        { index: 2, language: 'fre', label: 'French' },
    ];
    assert.equal(pickSubtitleTrack(subs, 'english').index, 1);
});

test('pickSubtitleTrack prefers SDH English track for "sdh" mode', () => {
    const subs = [
        { index: 1, language: 'eng', label: 'English' },
        { index: 2, language: 'eng', label: 'English (SDH)' },
    ];
    assert.equal(pickSubtitleTrack(subs, 'sdh').index, 2);
});

test('English SDH falls back to English rather than enabling unrelated French captions', () => {
    const sdhOtherLang = [
        { index: 1, language: 'fre', label: 'French (SDH)' },
        { index: 2, language: 'eng', label: 'English' },
    ];
    assert.equal(pickSubtitleTrack(sdhOtherLang, 'sdh').index, 2);

    const noSdhAtAll = [
        { index: 1, language: 'eng', label: 'English' },
        { index: 2, language: 'fre', label: 'French' },
    ];
    assert.equal(pickSubtitleTrack(noSdhAtAll, 'sdh').index, 1);
});

test('English stays off when no English track exists', () => {
    const subs = [
        { index: 1, language: 'fre', label: 'French' },
        { index: 2, language: 'jpn', label: 'Japanese' },
    ];
    assert.equal(pickSubtitleTrack(subs, 'english'), null);
});

test('fingerprintTracks is stable for identical lists and changes with content', () => {
    const a = [{ index: 1, label: 'English', language: 'eng' }];
    const b = [{ index: 1, label: 'English', language: 'eng' }];
    const c = [{ index: 2, label: 'French', language: 'fre' }];
    assert.equal(fingerprintTracks(a), fingerprintTracks(b));
    assert.notEqual(fingerprintTracks(a), fingerprintTracks(c));
    assert.equal(fingerprintTracks([]), '');
    assert.equal(fingerprintTracks(undefined), '');
});

test('clamp bounds values on both sides', () => {
    assert.equal(clamp(5, -10, 10), 5);
    assert.equal(clamp(-20, -10, 10), -10);
    assert.equal(clamp(20, -10, 10), 10);
});

test('formatOffset describes direction and rounds to one decimal', () => {
    assert.equal(formatOffset(0), 'No offset');
    assert.equal(formatOffset(0.02), 'No offset');
    assert.equal(formatOffset(1.23), '+1.2s later');
    assert.equal(formatOffset(-2), '-2s earlier');
});
