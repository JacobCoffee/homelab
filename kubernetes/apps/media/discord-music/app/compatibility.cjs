// Transcodes one HLS/TS segment from the existing /api/video proxy into an independent
// WebM (VP8/Vorbis) segment for viewers whose Discord client has hardware acceleration off
// and can't decode H264. Each output segment is self-contained (own EBML/Tracks/Cluster,
// keyframe first) with timestamps reset to ~0, so the caller's MediaSource SourceBuffer
// can play them back-to-back by advancing `timestampOffset` at each EXTINF boundary.
//
// This module never talks to Jellyfin directly and never trusts the client for the
// upstream origin: `cinemaOrigin` is supplied by the caller's own trusted config, and the
// upstream (cinema.cjs's existing /api/video route) performs all session/room/viewer
// authentication. We only forward the identity material the client already has (cookie,
// Discord activity proxy signature) and the already-sanitized segment path/query.
'use strict';

const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');

// Same shape the client already received from our own sanitized main.m3u8 (see
// video.cjs's SEGMENT/PASSTHROUGH_PARAMS). Re-validated here independently: this module
// never trusts that upstream sanitization ran, and never forwards an unlisted query key.
const COMPAT_PATH = /^\/api\/compat\/([0-9a-f]{32})\/(hls1\/[\w-]+\/\d+\.ts)(?:\?(.*))?$/;
const PASSTHROUGH_PARAMS = ['AudioStreamIndex', 'VideoStreamIndex', 'StartTimeTicks', 'Tag',
    'runtimeTicks', 'actualSegmentLengthTicks'];
// Only identity material the browser already attaches to every request. Never the Host
// header, never anything else a client could use to redirect or inject upstream.
const FORWARD_HEADERS = ['cookie', 'x-discord-proxy-payload', 'x-signature-ed25519', 'x-signature-timestamp'];

const MAX_CONCURRENCY = Number(process.env.COMPAT_MAX_CONCURRENCY || 4);
const UPSTREAM_TIMEOUT_MS = 10_000;
const FFMPEG_TIMEOUT_MS = 20_000;
// Hard limit well above one segment, including large keyframes.
const MAX_INPUT_BYTES = 48 * 1024 * 1024;

const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';
let active = 0;

function fail(res, status) {
    if (!res.headersSent) res.writeHead(status);
    res.end();
}

function filteredQuery(raw) {
    const out = new URLSearchParams();
    if (!raw) return out;
    const incoming = new URLSearchParams(raw);
    for (const key of PASSTHROUGH_PARAMS) {
        if (incoming.has(key)) out.set(key, incoming.get(key));
    }
    return out;
}

function upstreamHeaders(reqHeaders) {
    const headers = {};
    for (const name of FORWARD_HEADERS) {
        if (reqHeaders[name] !== undefined) headers[name] = reqHeaders[name];
    }
    return headers;
}

// GET only, no redirects, origin always comes from the caller's trusted config. Returns
// the live ClientRequest immediately (via `onRequest`) so the caller can abort it even
// before a response arrives, e.g. when the client disconnects mid-fetch.
function requestUpstream(url, headers, onRequest) {
    const client = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
        const req = client.request(url, { method: 'GET', headers }, resolve);
        onRequest(req);
        req.on('error', reject);
        req.setTimeout(UPSTREAM_TIMEOUT_MS, () => req.destroy(new Error('upstream timeout')));
        req.end();
    });
}

function ffmpegArgs() {
    return [
        '-nostdin', '-hide_banner', '-loglevel', 'error',
        // The only protocol ffmpeg is allowed to open: our own stdin pipe. No http(s),
        // file, concat, or anything an attacker-controlled manifest/segment could pivot to.
        '-protocol_whitelist', 'pipe',
        '-threads', '2', '-filter_threads', '1', '-f', 'mpegts', '-i', 'pipe:0',
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-threads', '2',
        '-vf', "scale='min(iw,854)':'min(ih,480)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,setpts=PTS-STARTPTS",
        '-pix_fmt', 'yuv420p',
        '-b:v', '2M', '-crf', '30',
        // First (and only, within one short segment) frame is a keyframe, so the segment
        // is independently decodable and seekable from its own start.
        '-g', '9999', '-force_key_frames', 'expr:eq(n,0)',
        // FFmpeg interleaves Opus using timestamps before applying pre-skip. Chromium
        // rejects the resulting non-monotonic blocks in WebM MediaSource playback.
        '-c:a', 'libvorbis', '-ac', '2', '-b:a', '128k', '-af', 'asetpts=PTS-STARTPTS',
        '-avoid_negative_ts', 'make_zero', '-f', 'webm',
        '-flush_packets', '1',
        'pipe:1',
    ];
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} cinemaOrigin trusted base URL of the existing cinema server; never derived from the request
 */
async function serveSegment(req, res, cinemaOrigin) {
    if (req.method !== 'GET') return fail(res, 405);

    const match = COMPAT_PATH.exec(req.url);
    if (!match) return fail(res, 404);
    const [, session, segmentPath, rawQuery] = match;

    if (active >= MAX_CONCURRENCY) return fail(res, 503);
    active++;

    let upstreamReq;
    let upstreamRes;
    let ffmpeg;
    let settled = false;
    const cleanup = () => {
        active--;
        clearTimeout(watchdog);
        upstreamReq?.destroy();
        upstreamRes?.destroy();
        if (ffmpeg && !ffmpeg.killed) ffmpeg.kill('SIGKILL');
    };
    const bail = (status) => {
        if (settled) return;
        settled = true;
        if (res.headersSent) res.destroy();
        else fail(res, status);
        cleanup();
    };

    const watchdog = setTimeout(() => bail(504), FFMPEG_TIMEOUT_MS);
    res.once('close', () => { if (!settled) { settled = true; cleanup(); } });

    let origin;
    try {
        origin = new URL(cinemaOrigin);
    } catch {
        return bail(500);
    }
    const target = new URL(`/api/video/${session}/${segmentPath}?${filteredQuery(rawQuery)}`, origin);

    let upstream;
    try {
        upstream = await requestUpstream(target, upstreamHeaders(req.headers), (r) => { upstreamReq = r; });
    } catch {
        return bail(502);
    }
    upstreamRes = upstream;
    if (settled) { upstream.resume(); return; }

    if (upstream.statusCode !== 200) {
        // Mirror the status cinema.cjs's own auth/room checks produced (401/403/404/...),
        // never the body: it's Jellyfin/cinema diagnostic text, not for the client.
        upstream.resume();
        return bail(upstream.statusCode && upstream.statusCode >= 300 && upstream.statusCode < 600 ? upstream.statusCode : 502);
    }

    try {
        ffmpeg = spawn(FFMPEG_PATH, ffmpegArgs(), { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
        upstream.destroy();
        return bail(502);
    }

    ffmpeg.on('error', () => bail(502));
    ffmpeg.stderr.resume(); // never forwarded; discarded to avoid leaking upstream/ffmpeg internals

    let inputBytes = 0;
    upstream.on('data', (chunk) => {
        inputBytes += chunk.length;
        if (inputBytes > MAX_INPUT_BYTES) {
            bail(502);
        }
    });
    upstream.pipe(ffmpeg.stdin);
    upstream.on('error', () => bail(502));
    ffmpeg.stdin.on('error', () => {}); // upstream ending early/EPIPE is expected, not a failure

    ffmpeg.stdout.once('data', () => {
        if (settled) return;
        res.writeHead(200, { 'Content-Type': 'video/webm', 'Cache-Control': 'no-store' });
    });
    ffmpeg.stdout.pipe(res, { end: false });
    ffmpeg.stdout.on('error', () => bail(502));

    ffmpeg.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        active--;
        upstreamReq?.destroy();
        upstreamRes?.destroy();
        if (!res.headersSent) return fail(res, 502);
        if (code !== 0) return res.destroy();
        res.end();
    });
}

module.exports = { serveSegment };
