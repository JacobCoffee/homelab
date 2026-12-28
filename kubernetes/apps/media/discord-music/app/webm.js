// Discord can advertise H.264 support but fail to initialize its decoder with GPU
// acceleration disabled. Keep Jellyfin's VOD timeline; only change the bytes this
// viewer appends to their MediaSource.
const mime = 'video/webm; codecs="vp8,vorbis"';
export const WEBM_PRELOAD_S = 15;
export const supportsWebM = () => Boolean(window.MediaSource?.isTypeSupported(mime));

function segments(text) {
    const list = [];
    let start = 0;
    let duration;
    for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('#EXTINF:')) duration = parseFloat(line.slice(8));
        if (!line || line.startsWith('#')) continue;
        if (!/^hls1\/[\w-]+\/\d+\.ts(?:\?.*)?$/.test(line) || !Number.isFinite(duration) || duration <= 0) {
            throw new Error('Invalid segment');
        }
        list.push({ start, end: start + duration, path: line });
        start += duration;
        duration = undefined;
    }
    if (!list.length) throw new Error('Empty playlist');
    return list;
}

export function playWebM(video, session, position, onError) {
    const source = new MediaSource();
    const url = URL.createObjectURL(source);
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let buffer, list, fetching, next = 0, target = position;
    let retryTimer, failures = 0;

    function stop() {
        lifetime.abort();
        fetching?.abort();
        clearTimeout(retryTimer);
        URL.revokeObjectURL(url);
    }

    function fail() {
        if (signal.aborted) return;
        stop();
        onError();
    }

    function seek() {
        target = video.currentTime;
        if (!list) return;
        // A backwards seek can land in an earlier, disconnected range. Continue
        // filling from its end instead of waiting for playback to cross the gap.
        let resume = target;
        const ranges = video.buffered;
        for (let i = 0; i < ranges.length; i++) {
            if (ranges.start(i) > resume + 0.12) break;
            resume = Math.max(resume, ranges.end(i));
        }
        const start = resume === target ? target : resume + 0.12;
        const index = list.findIndex(segment => segment.end > start);
        if (index < 0) return;
        if (index !== next) {
            fetching?.abort();
            next = index;
        }
        pump();
    }

    // Each WebM is independently muxed. Audio packet boundaries don't always
    // coincide with keyframes; skip only a sub-frame gap, never missing video.
    function bridgeGap() {
        if (video.paused || video.seeking) return;
        for (let i = 0; i < video.buffered.length; i++) {
            const gap = video.buffered.start(i) - video.currentTime;
            if (gap > 0 && gap < 0.12) { video.currentTime += gap + 0.001; break; }
        }
    }

    async function pump() {
        if (!buffer || signal.aborted || fetching || retryTimer || buffer.updating || source.readyState !== 'open') return;
        try {
            const at = video.readyState ? video.currentTime : target;
            if (buffer.buffered.length && at - buffer.buffered.start(0) > 45) {
                buffer.remove(0, at - 25);
                return;
            }
            if (next >= list.length || list[next].start > at + WEBM_PRELOAD_S) return;
            const segment = list[next];
            const controller = fetching = new AbortController();
            const response = await fetch(`/api/compat/${session}/${segment.path}`, {
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
            });
            if (!response.ok) throw new Error('Segment unavailable');
            const bytes = await response.arrayBuffer();
            if (controller.signal.aborted) return;
            buffer.timestampOffset = segment.start;
            buffer.appendBuffer(bytes);
            next++;
            failures = 0;
        } catch {
            if (signal.aborted) return;
            if (fetching?.signal.aborted) return;
            // Keep retrying a missing segment during a brief admission recheck,
            // bounded by the player's 32-second seat recovery window.
            if (++failures > 12) return fail();
            retryTimer = setTimeout(() => { retryTimer = null; pump(); }, Math.min(failures * 750, 3000));
        } finally {
            const cancelled = fetching?.signal.aborted;
            fetching = null;
            if (cancelled && !signal.aborted) pump();
        }
    }

    source.addEventListener('sourceopen', async () => {
        try {
            const response = await fetch(`/api/video/${session}/main.m3u8`, { signal });
            if (!response.ok) throw new Error('Playlist unavailable');
            list = segments(await response.text());
            if (signal.aborted) return;
            source.duration = list.at(-1).end;
            buffer = source.addSourceBuffer(mime);
            buffer.addEventListener('error', fail, { signal });
            buffer.addEventListener('updateend', () => { bridgeGap(); pump(); }, { signal });
            video.addEventListener('seeking', seek, { signal });
            video.addEventListener('timeupdate', pump, { signal });
            video.addEventListener('waiting', bridgeGap, { signal });
            next = Math.max(0, list.findIndex(segment => segment.end > target));
            video.currentTime = target;
            pump();
        } catch { fail(); }
    }, { once: true, signal });
    video.src = url;
    return stop;
}
