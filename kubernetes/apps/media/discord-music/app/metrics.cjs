// Private Prometheus listener for Cinema's own process: stream health (buffering, playback
// lag, dropped frames) sampled from the live `rooms` map, plus outbound/served request outcomes
// recorded by cinema.cjs at its own call sites. No prom-client: the exposition format is tiny and
// this keeps the container dependency-free. Never exposed publicly -- see networkpolicy.yaml.
'use strict';

const { createServer } = require('node:http');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const escapeLabel = value => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

function labelString(labelNames, labels) {
    if (!labelNames.length) return '';
    return `{${labelNames.map(name => `${name}="${escapeLabel(labels[name] ?? '')}"`).join(',')}}`;
}

class Counter {
    constructor(name, help, labelNames = []) {
        this.name = name;
        this.help = help;
        this.labelNames = labelNames;
        this.values = new Map();
    }
    inc(labels = {}, value = 1) {
        if (value < 0) throw new RangeError(`${this.name}: counters only increase`);
        const key = labelString(this.labelNames, labels);
        this.values.set(key, (this.values.get(key) ?? 0) + value);
    }
    serialize() {
        const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
        for (const [key, value] of this.values) lines.push(`${this.name}${key} ${value}`);
        return lines;
    }
}

class Gauge {
    constructor(name, help, labelNames = []) {
        this.name = name;
        this.help = help;
        this.labelNames = labelNames;
        this.values = new Map();
    }
    set(value, labels = {}) {
        this.values.set(labelString(this.labelNames, labels), value);
    }
    serialize() {
        const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
        for (const [key, value] of this.values) lines.push(`${this.name}${key} ${value}`);
        return lines;
    }
}

// Cumulative histogram, Prometheus style: each bucket counts observations <= its bound, plus a
// +Inf bucket, a running sum, and a count. No labels -- every histogram here is global.
class Histogram {
    constructor(name, help, buckets) {
        this.name = name;
        this.help = help;
        this.buckets = buckets;
        this.counts = new Array(buckets.length).fill(0);
        this.sum = 0;
        this.count = 0;
    }
    observe(value) {
        this.sum += value;
        this.count++;
        for (let i = 0; i < this.buckets.length; i++) if (value <= this.buckets[i]) this.counts[i]++;
    }
    serialize() {
        const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
        for (let i = 0; i < this.buckets.length; i++) lines.push(`${this.name}_bucket{le="${this.buckets[i]}"} ${this.counts[i]}`);
        lines.push(`${this.name}_bucket{le="+Inf"} ${this.count}`);
        lines.push(`${this.name}_sum ${this.sum}`);
        lines.push(`${this.name}_count ${this.count}`);
        return lines;
    }
}

const DEFAULT_PORT = 9108;
const DEFAULT_INTERVAL_MS = 15000;
const DEFAULT_HEALTH_STALE_MS = 20000;

// `getRooms` returns the live `rooms` Map (guild:channel -> room) each tick; `present`/`position`
// are cinema.cjs's own helpers so "present" and "live screening" stay defined in exactly one
// place. Nothing here keeps a reference to `rooms` itself between ticks, only per-viewer deltas.
function createMetrics({ present, position, getRooms, port = DEFAULT_PORT,
    intervalMs = DEFAULT_INTERVAL_MS, healthStaleMs = DEFAULT_HEALTH_STALE_MS } = {}) {
    if (typeof present !== 'function' || typeof position !== 'function' || typeof getRooms !== 'function') {
        throw new TypeError('createMetrics requires present, position, and getRooms');
    }

    const roomsActive = new Gauge('patch_cinema_rooms_active', 'Screening rooms currently playing');
    const viewersPresent = new Gauge('patch_cinema_viewers_present', 'Present viewers across all rooms');
    const viewersBuffering = new Gauge('patch_cinema_viewers_buffering', 'Present viewers currently buffering');
    const viewersStale = new Gauge('patch_cinema_viewers_stale', 'Present viewers with no recent health report (player likely stuck)');
    const bufferSeconds = new Histogram('patch_cinema_viewer_buffer_seconds',
        'Seconds of playback buffered ahead, per present viewer with fresh health', [0, 1, 2, 5, 10, 20, 30, 60]);
    const lagSeconds = new Histogram('patch_cinema_viewer_lag_seconds',
        'Seconds a guest viewer trails the host playback position', [0, 1, 2, 5, 10, 20, 30, 60, 120]);
    const renditionHeight = new Histogram('patch_cinema_viewer_height_pixels',
        'Reported video element height, per present viewer with fresh health', [240, 360, 480, 720, 1080, 1440]);
    const droppedFrames = new Counter('patch_cinema_viewer_dropped_frames_total',
        'Cumulative dropped video frames across all viewer sessions');

    const requestsTotal = new Counter('patch_cinema_requests_total',
        'Outbound/served requests by coarse target and outcome', ['target', 'outcome']);
    const requestDuration = new Histogram('patch_cinema_request_duration_seconds',
        'Request duration in seconds, all targets combined', [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10]);
    const requestBytes = new Counter('patch_cinema_request_bytes_total',
        'Bytes transferred for served/fetched requests, by target', ['target']);

    const processMemory = new Gauge('patch_cinema_process_resident_memory_bytes', 'Resident memory of the Node process');
    const eventloopLag = new Gauge('patch_cinema_eventloop_lag_seconds', 'Mean event loop delay over the last sample interval');

    // Per-viewer baseline for the monotonic dropped-frame counter the browser reports. A WeakMap
    // keyed by the viewer object itself needs no cleanup: once a viewer is evicted from
    // room.viewers it becomes unreachable and this entry is collected with it.
    const dropBaseline = new WeakMap();
    const loopDelay = monitorEventLoopDelay({ resolution: 20 });
    loopDelay.enable();

    function sampleHealth(room, viewer, now, isHost) {
        const health = viewer.health;
        if (!health || now - health.at > healthStaleMs) {
            viewersStale.set((viewersStale.values.get('') ?? 0) + 1);
            return;
        }
        if (health.buffering) viewersBuffering.set((viewersBuffering.values.get('') ?? 0) + 1);
        if (Number.isFinite(health.buffer)) bufferSeconds.observe(Math.max(0, health.buffer));
        if (Number.isFinite(health.height)) renditionHeight.observe(health.height);
        if (!isHost && Number.isFinite(health.position)) lagSeconds.observe(Math.max(0, position(room) - health.position));
        if (Number.isFinite(health.dropped)) {
            const baseline = dropBaseline.get(viewer) ?? health.dropped;
            const delta = health.dropped >= baseline ? health.dropped - baseline : health.dropped;
            if (delta > 0) droppedFrames.inc({}, delta);
            dropBaseline.set(viewer, health.dropped);
        }
    }

    function sample() {
        const now = Date.now();
        let rooms = 0;
        let present_ = 0;
        viewersBuffering.set(0);
        viewersStale.set(0);
        for (const room of getRooms().values()) {
            // Open Discord tabs can outlive the movie. Only active screenings
            // expect playback reports or belong in the buffering denominator.
            if (!room.host || room.restoring || position(room) >= room.selection.duration) continue;
            rooms++;
            for (const viewer of room.viewers.values()) {
                if (!present(room, viewer)) continue;
                present_++;
                sampleHealth(room, viewer, now, viewer === room.host);
            }
        }
        roomsActive.set(rooms);
        viewersPresent.set(present_);
        processMemory.set(process.memoryUsage().rss);
        eventloopLag.set(loopDelay.mean / 1e9 || 0);
        loopDelay.reset();
    }

    // `target` must stay a short fixed label (e.g. "jellyfin-api", "segment", "quickconnect") --
    // never an item id, user id, or room key. `outcome` is one of "ok" | "error" | "timeout" |
    // "aborted" ("aborted" = the client disconnected before the response finished, the shape of a
    // dropped HLS segment request).
    function recordRequest({ target, outcome, durationMs, bytes = 0 }) {
        requestsTotal.inc({ target, outcome });
        if (Number.isFinite(durationMs)) requestDuration.observe(durationMs / 1000);
        if (bytes > 0) requestBytes.inc({ target }, bytes);
    }

    // Convenience wrapper for a single outbound call: times it and infers ok/error/timeout from
    // whether `fn` throws (an AbortError from an AbortSignal.timeout() counts as "timeout"). Bytes
    // aren't known here; call recordRequest directly when they matter.
    async function timeRequest(target, fn) {
        const start = process.hrtime.bigint();
        try {
            const result = await fn();
            recordRequest({ target, outcome: result?.ok === false ? 'error' : 'ok',
                durationMs: Number(process.hrtime.bigint() - start) / 1e6 });
            return result;
        } catch (error) {
            const outcome = error.name === 'AbortError' || error.name === 'TimeoutError' ? 'timeout' : 'error';
            recordRequest({ target, outcome, durationMs: Number(process.hrtime.bigint() - start) / 1e6 });
            throw error;
        }
    }

    const registry = [roomsActive, viewersPresent, viewersBuffering, viewersStale, bufferSeconds, lagSeconds,
        renditionHeight, droppedFrames, requestsTotal, requestDuration, requestBytes, processMemory, eventloopLag];

    function render() {
        return registry.flatMap(metric => metric.serialize()).join('\n') + '\n';
    }

    let server;
    let timer;
    function start() {
        timer = setInterval(sample, intervalMs);
        timer.unref();
        server = createServer((req, res) => {
            if (req.method !== 'GET' || req.url.split('?', 1)[0] !== '/metrics') return res.writeHead(404).end();
            res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' }).end(render());
        });
        server.listen(port);
        return server;
    }

    function stop() {
        clearInterval(timer);
        loopDelay.disable();
        server?.close();
    }

    return { start, stop, sample, recordRequest, timeRequest, render };
}

module.exports = { createMetrics };
