// Jellyfin serves one VOD playlist. Buffer health is telemetry, not a reason
// to throw that playlist away and start another encoding job.
function bufferedAhead(video) {
    const t = video.currentTime;
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
        if (t >= ranges.start(i) - 0.1 && t <= ranges.end(i) + 0.1) return Math.max(0, ranges.end(i) - t);
    }
    return 0;
}

export const HLS_PRELOAD_S = 60;

export function shouldSync(video, { position, paused, duration }, changed, preloadSeconds = HLS_PRELOAD_S) {
    if (video.seeking || video.readyState < 1) return false;
    const drift = position - video.currentTime;
    if (changed || paused) return Math.abs(drift) > 0.15;
    if (video.readyState < 3 || Math.abs(drift) <= 2) return false;
    if (drift < 0) return true;

    // A canplay event after a stall doesn't mean we have the room's next
    // segment. Seeking past the buffer cancels that download on every poll.
    const ahead = bufferedAhead(video);
    if (ahead >= drift + Math.min(6, duration - position) - 0.1) return true;
    // A long disconnect can put the room beyond the entire preload window.
    return drift + 6 >= preloadSeconds && ahead >= preloadSeconds / 2;
}

// Only advertise codecs supported by both the browser and the TS demuxer.
// hls.js cannot demux Dolby Digital Plus, even with a hardware decoder.
export function supportedCodecs(video, useHls) {
    const supported = new Set();
    const formats = { hevc: 'hvc1.1.6.L120.B0', hevc10: 'hvc1.2.4.L150.B0', ac3: 'ac-3' };
    if (!useHls) formats.eac3 = 'ec-3';
    for (const [name, codec] of Object.entries(formats)) {
        const type = `${name.startsWith('hevc') ? 'video' : 'audio'}/mp4; codecs="${codec}"`;
        if (useHls ? (window.MediaSource ?? window.ManagedMediaSource)?.isTypeSupported(type) : video.canPlayType(type)) {
            supported.add(name);
        }
    }
    return supported;
}

export function createStreaming({ el, panel, getState, isCompatible }) {
    const video = el.video;
    let waiting = false;
    function reset() { waiting = false; }
    video.addEventListener('waiting', () => { waiting = true; });
    for (const event of ['playing', 'canplay', 'emptied']) video.addEventListener(event, reset);

    function sample() {
        return {
            buffering: waiting && !getState()?.paused,
            buffer: Math.round(bufferedAhead(video) * 10) / 10,
            position: video.currentTime || 0,
            height: video.videoHeight || 0,
            dropped: video.getVideoPlaybackQuality?.().droppedVideoFrames ?? video.webkitDroppedFrameCount ?? 0,
        };
    }

    function update({ delivery }) {
        const { buffer, height, dropped } = sample();
        const mode = isCompatible() ? 'Compatibility mode' : !delivery ? '' :
            !delivery.copyVideo ? 'Converted video' : delivery.copyAudio ? 'Original video and audio' : 'Original video, converted audio';
        panel.textContent = [mode, height ? `${video.videoWidth} × ${height}` : 'Waiting for video',
            `${buffer.toFixed(1)}s buffered`, `${dropped} dropped frames`].filter(Boolean).join(' · ');
    }

    return { update, reset, sample };
}
