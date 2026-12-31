// Jellyfin's VOD media playlist is seekable. Use it directly: its master can
// advertise extra encoded variants even when the requested tracks are copied.
'use strict';

const http = require('node:http');
const https = require('node:https');

// Restrict negotiated capabilities to tracks the TS player can demux.
// Never forward arbitrary browser-provided codec names to Jellyfin.
function streamProfile(tracks, viewer) {
    const audioIndex = viewer.audioIndex ?? tracks.defaultAudio;
    const subtitleIndex = tracks.subtitles.find(t => t.index === viewer.subtitleIndex && !t.text)?.index;
    const { videoCodec } = tracks;
    const audioCodec = tracks.audioCodecs.get(audioIndex);
    const codecs = viewer.codecs ?? [];
    const copyVideo = !viewer.limitVideo && subtitleIndex == null && (videoCodec === 'h264' ||
        (['hevc', 'hevc10'].includes(videoCodec) && codecs.includes(videoCodec)));
    const copyAudio = audioIndex == null || ['aac', 'mp3'].includes(audioCodec) ||
        (['ac3', 'eac3'].includes(audioCodec) && codecs.includes(audioCodec));
    return { audioIndex, subtitleIndex, videoCodec, copyVideo, copyAudio };
}

// Jellyfin's own main.m3u8 response echoes these back per segment; they're playback bookkeeping
// (stream index, timing offsets, cache tag), never identity, so passing through what the client
// already received from us is safe. Everything else is always rebuilt from the trusted `opts`.
const PASSTHROUGH_PARAMS = ['VideoStreamIndex', 'StartTimeTicks', 'Tag',
    'runtimeTicks', 'actualSegmentLengthTicks'];

const SEGMENT = /^hls1\/[\w-]+\/\d+\.ts$/;

// What the router may ask us to fetch, and what a manifest line may point back at.
function parseTarget(url) {
    const qIndex = url.indexOf('?');
    const path = (qIndex === -1 ? url : url.slice(0, qIndex)).replace(/^\/+/, '');
    const query = qIndex === -1 ? '' : url.slice(qIndex + 1);
    if (path === 'main.m3u8' || SEGMENT.test(path)) return { path, query };
    return null;
}

function buildQuery({ itemId, deviceId, playSessionId, audioIndex, subtitleIndex, copyVideo, copyAudio }, incomingQuery) {
    const params = new URLSearchParams({
        DeviceId: deviceId,
        MediaSourceId: itemId,
        PlaySessionId: playSessionId,
        VideoCodec: copyVideo ? 'copy' : 'h264',
        AudioCodec: copyAudio ? 'copy' : 'aac',
        AllowVideoStreamCopy: String(copyVideo),
        AllowAudioStreamCopy: String(copyAudio),
        SegmentContainer: 'ts',
        static: 'false',
    });
    if (!copyVideo) {
        params.set('MaxWidth', '1280');
        params.set('MaxHeight', '720');
        params.set('VideoBitrate', '3200000');
    }
    if (!copyAudio) {
        params.set('TranscodingMaxAudioChannels', '2');
        params.set('AudioBitrate', '128000');
    }
    if (audioIndex != null) params.set('AudioStreamIndex', audioIndex);
    if (subtitleIndex != null) {
        params.set('SubtitleStreamIndex', subtitleIndex);
        params.set('SubtitleMethod', 'Encode');
    }
    if (incomingQuery) {
        const incoming = new URLSearchParams(incomingQuery);
        for (const key of PASSTHROUGH_PARAMS) {
            if (incoming.has(key)) params.set(key, incoming.get(key));
        }
    }
    return params;
}

// Only relative, scoped URLs may reach hls.js. Never forward Jellyfin's authentication parameters.
function sanitizeManifest(text) {
    const out = [];
    for (const raw of text.split('\n')) {
        const line = raw.replace(/\r$/, '');
        if (line === '' || line.startsWith('#')) {
            if (/URI=/i.test(line)) throw new Error('Unexpected manifest directive');
            out.push(line);
            continue;
        }
        const path = line.split('?', 1)[0];
        if (!SEGMENT.test(path)) throw new Error('Unexpected manifest URL');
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

    const query = buildQuery(opts, target.query);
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

    if (target.path !== 'main.m3u8') {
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
        body = sanitizeManifest(body);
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

module.exports = { stream, buildQuery, streamProfile };
