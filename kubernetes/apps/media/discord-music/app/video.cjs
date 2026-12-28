// Jellyfin's dynamic VOD playlists include every segment up front. Fetching a segment
// starts transcoding at that offset, including after seeks. Upstream only accepts GET.
'use strict';

const http = require('node:http');
const https = require('node:https');

const VIDEO_CODEC = 'h264';
const AUDIO_CODEC = 'aac';
const SEGMENT_CONTAINER = 'ts';
const AUDIO_CHANNELS = '2';
const AUDIO_BITRATE = '128000';

// One Jellyfin transcode per rendition: there's no single multi-bitrate ladder
// from Jellyfin to pick a level from, so a quality switch means requesting a
// different (width/height/bitrate) triple, which rendition() keys as a
// distinct encoding (new deviceId/playSessionId, same audio/subtitle choice).
const RENDITIONS = {
    360: { maxWidth: 640, maxHeight: 360, videoBitrate: '800000' },
    480: { maxWidth: 854, maxHeight: 480, videoBitrate: '1500000' },
    720: { maxWidth: 1280, maxHeight: 720, videoBitrate: '3200000' },
    1080: { maxWidth: 1920, maxHeight: 1080, videoBitrate: '6000000' },
};
// Preserves the previous fixed 1280x720/3.2Mbps behavior for any viewer without
// a stored preference.
const DEFAULT_QUALITY = 720;

// Jellyfin's own main.m3u8 response echoes these back per segment; they're playback bookkeeping
// (stream index, timing offsets, cache tag), never identity, so passing through what the client
// already received from us is safe. Everything else is always rebuilt from the trusted `opts`.
const PASSTHROUGH_PARAMS = ['VideoStreamIndex', 'StartTimeTicks', 'Tag',
    'runtimeTicks', 'actualSegmentLengthTicks'];

const MAIN_PLAYLIST = /^main\.m3u8$/;
const SEGMENT = /^hls1\/[\w-]+\/\d+\.ts$/;

// What the router may ask us to fetch, and what a manifest line may point back at.
function parseTarget(url) {
    const qIndex = url.indexOf('?');
    const path = (qIndex === -1 ? url : url.slice(0, qIndex)).replace(/^\/+/, '');
    const query = qIndex === -1 ? '' : url.slice(qIndex + 1);
    if (path === 'master.m3u8') return { path, kind: 'master', query };
    if (MAIN_PLAYLIST.test(path) || SEGMENT.test(path)) return { path, kind: 'sub', query };
    return null;
}

function buildQuery({ itemId, deviceId, playSessionId, audioIndex, subtitleIndex, quality }, kind, incomingQuery) {
    const { maxWidth, maxHeight, videoBitrate } = RENDITIONS[quality] ?? RENDITIONS[DEFAULT_QUALITY];
    const params = new URLSearchParams({
        DeviceId: deviceId,
        MediaSourceId: itemId,
        PlaySessionId: playSessionId,
        VideoCodec: VIDEO_CODEC,
        AudioCodec: AUDIO_CODEC,
        SegmentContainer: SEGMENT_CONTAINER,
        TranscodingMaxAudioChannels: AUDIO_CHANNELS,
        MaxWidth: String(maxWidth),
        MaxHeight: String(maxHeight),
        VideoBitrate: videoBitrate,
        AudioBitrate: AUDIO_BITRATE,
        static: 'false',
    });
    if (audioIndex != null) params.set('AudioStreamIndex', audioIndex);
    if (subtitleIndex != null) {
        params.set('SubtitleStreamIndex', subtitleIndex);
        params.set('SubtitleMethod', 'Encode');
        params.set('AllowVideoStreamCopy', 'false');
    }
    if (kind === 'sub' && incomingQuery) {
        const incoming = new URLSearchParams(incomingQuery);
        for (const key of PASSTHROUGH_PARAMS) {
            if (incoming.has(key)) params.set(key, incoming.get(key));
        }
    }
    return params;
}

// Only relative, scoped URLs may reach hls.js. Never forward Jellyfin's authentication parameters.
function sanitizeManifest(text, allowed) {
    const out = [];
    for (const raw of text.split('\n')) {
        const line = raw.replace(/\r$/, '');
        if (line === '' || line.startsWith('#')) {
            if (/URI=/i.test(line)) throw new Error('Unexpected manifest directive');
            out.push(line);
            continue;
        }
        const path = line.split('?', 1)[0];
        if (!allowed.test(path)) throw new Error('Unexpected manifest URL');
        const params = new URLSearchParams(line.slice(path.length));
        for (const key of [...params.keys()]) if (!PASSTHROUGH_PARAMS.includes(key)) params.delete(key);
        out.push(params.size ? `${path}?${params}` : path);
    }
    return out.join('\n');
}

function upstreamRequest(url, headers, res) {
    const client = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
        const req = client.request(url, { method: 'GET', headers }, resolve);
        req.on('error', reject);
        req.setTimeout(30000, () => req.destroy(new Error('Jellyfin timeout')));
        res.once('close', () => req.destroy());
        req.end();
    });
}

function readBody(reply) {
    const chunks = [];
    return new Promise((resolve, reject) => {
        reply.on('data', (c) => chunks.push(c));
        reply.on('end', () => resolve(Buffer.concat(chunks)));
        reply.on('error', reject);
    });
}

async function stream(req, res, opts) {
    const { server, auth, itemId, viewerSession } = opts;
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
    const target = parseTarget(req.url.slice(`/api/video/${viewerSession}/`.length));
    if (!target) return res.writeHead(404).end();

    const query = buildQuery(opts, target.kind, target.query);
    const upstreamUrl = new URL(`/Videos/${encodeURIComponent(itemId)}/${target.path}?${query}`, server);

    let upstream;
    try {
        upstream = await upstreamRequest(upstreamUrl, { Authorization: auth }, res);
    } catch {
        if (!res.headersSent) res.writeHead(502).end();
        return;
    }

    if (upstream.statusCode !== 200) {
        // Mirror the status (404 missing item, 401 expired viewer session, 400 bad params) but
        // never forward Jellyfin's response body: it's diagnostic text we don't need to trust.
        upstream.resume();
        return res.writeHead(upstream.statusCode || 502).end();
    }

    const isPlaylist = target.path === 'master.m3u8' || MAIN_PLAYLIST.test(target.path);
    if (!isPlaylist) {
        // A segment: stream MPEG-TS straight through, no buffering.
        if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
        res.writeHead(200, { 'Content-Type': upstream.headers['content-type'] || 'video/mp2t', 'Cache-Control': 'no-store' });
        if (req.method === 'HEAD') { upstream.destroy(); return res.end(); }
        return new Promise((resolve) => {
            upstream.pipe(res);
            upstream.on('error', () => res.destroy());
            res.on('finish', resolve);
            res.on('close', resolve);
        });
    }

    // A manifest: small text, buffer and validate before serving.
    let body;
    try {
        body = (await readBody(upstream)).toString('utf8');
        body = sanitizeManifest(body, target.path === 'master.m3u8' ? MAIN_PLAYLIST : SEGMENT);
    } catch {
        return res.writeHead(502).end();
    }
    res.setHeader('Content-Length', Buffer.byteLength(body));
    res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
}

module.exports = { stream, buildQuery, RENDITIONS, DEFAULT_QUALITY };
