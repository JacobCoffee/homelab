'use strict';

// The first successful HLS segment is the decoder/encoder check. Reuse the
// player's real request rather than starting a second transcode per screening.
function preflight(room, server, subtitlePath) {
    const { tracks, selection: { itemId } } = room;
    if (tracks.checks) return tracks.checks;
    const text = tracks.subtitles.find(track => track.external && track.text);
    const checks = tracks.checks = {
        file: 'Checking', subtitles: text ? 'Checking' : tracks.subtitles.length ? 'Embedded' : 'Missing',
        transcode: 'Waiting for video',
    };
    const auth = room.host.auth;
    async function probe(path, kind) {
        const headers = { Authorization: auth };
        if (kind === 'file') headers.Range = 'bytes=0-4095';
        const response = await fetch(server + path, { headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
        if (!response.body) return false;
        try {
            if (!response.ok) return false;
            if (kind === 'file') {
                const reader = response.body.getReader();
                try { return (await reader.read()).value?.length > 0; }
                finally { reader.releaseLock(); }
            }
            const vtt = await response.text();
            return vtt.includes('-->');
        } finally {
            if (!response.bodyUsed || kind === 'file') await response.body.cancel();
        }
    }
    function check(path, kind) {
        probe(path, kind).then(ok => { checks[kind] = ok ? 'Ready' : 'Failed'; }, () => { checks[kind] = 'Failed'; });
    }
    check(`/Videos/${itemId}/stream?static=true`, 'file');
    if (text) check(subtitlePath(itemId, text.index), 'subtitles');
    return checks;
}

module.exports = { preflight };
