// Client-side adaptive bitrate for Patch Cinema. Jellyfin only produces one
// transcode per rendition (no single multi-bitrate ladder to level-switch
// inside hls.js), so "adaptive" here means choosing which of four fixed
// renditions (360/480/720/1080) this viewer's playSessionId should be
// transcoded at, in auto or manual mode, and requesting a switch via the
// `streaming-quality` feature action when conditions change. It also watches
// for sustained buffering and recovers (drop quality, then as a last resort
// ask the host app to rebuild the source) and exposes a stats sample for the
// Metrics panel.

const RENDITIONS = [
    { quality: 360, label: '360p', bitrate: 800_000 },
    { quality: 480, label: '480p', bitrate: 1_500_000 },
    { quality: 720, label: '720p', bitrate: 3_200_000 },
    { quality: 1080, label: '1080p', bitrate: 6_000_000 },
];
const LOWEST_QUALITY = RENDITIONS[0].quality;
const DEFAULT_QUALITY = 720;

const STORAGE_AUTO = 'patch-cinema-quality-auto';
const STORAGE_QUALITY = 'patch-cinema-quality';

// ABR tuning.
const SAFETY_FACTOR = 0.7; // only commit to a bandwidth estimate we comfortably beat
const LOW_BUFFER_S = 8; // never step up with less buffered-ahead than this
const STEP_UP_STABLE_TICKS = 3; // ticks of sustained headroom required before climbing
const MONITOR_INTERVAL_MS = 3000;
const MIN_SWITCH_INTERVAL_MS = 15000; // debounce non-forced auto switches
const STALL_RECOVER_MS = 7000; // sustained buffering before recovery acts
const STALL_RETRY_MS = 20000; // cooldown between escalating recovery attempts

function clampQuality(value) {
    const q = Number(value);
    return RENDITIONS.some(r => r.quality === q) ? q : DEFAULT_QUALITY;
}

function bufferedAhead(video) {
    const t = video.currentTime;
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
        if (t >= ranges.start(i) - 0.1 && t <= ranges.end(i) + 0.1) return Math.max(0, ranges.end(i) - t);
    }
    return 0;
}

function droppedFrames(video) {
    const quality = video.getVideoPlaybackQuality?.();
    if (quality) return quality.droppedVideoFrames || 0;
    return video.webkitDroppedFrameCount || 0;
}

export function createStreaming(ctx) {
    const { el, panel, toast, request, getHls, retryPlayback } = ctx;
    const video = el.video;

    const { storage } = ctx;
    let autoMode = storage.getItem(STORAGE_AUTO) !== 'false';
    let manualQuality = clampQuality(storage.getItem(STORAGE_QUALITY));
    let currentQuality = DEFAULT_QUALITY;
    let active = false; // true once update() has run for an authenticated session
    let switching = false;
    let lastSwitchAt = 0;
    let upCandidateTicks = 0;
    let isBuffering = false;
    let bufferingSince = 0;
    let lastRecoveryAt = 0;
    let monitorTimer = null;

    panel.innerHTML = `
      <fieldset class="tracks-menu__group quality-menu__group">
        <legend>Video quality</legend>
        <div class="quality-menu__options"></div>
      </fieldset>
      <p class="quality-menu__status" aria-live="polite"></p>
      <p class="quality-menu__stats"></p>
    `;
    const optionsEl = panel.querySelector('.quality-menu__options');
    const statusEl = panel.querySelector('.quality-menu__status');
    const statsEl = panel.querySelector('.quality-menu__stats');

    function makeOption(value, label, checked) {
        const wrapper = document.createElement('label');
        wrapper.className = 'tracks-menu__option quality-menu__option';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'streaming-quality';
        input.value = value;
        input.checked = checked;
        input.addEventListener('change', () => { if (input.checked) choose(value); });
        wrapper.append(input, document.createTextNode(label));
        return wrapper;
    }

    function renderOptions() {
        optionsEl.replaceChildren(
            makeOption('auto', 'Auto', autoMode),
            ...RENDITIONS.map(r => makeOption(String(r.quality), r.label, !autoMode && manualQuality === r.quality)),
        );
    }

    function renderStatus() {
        statusEl.textContent = active ? (autoMode ? `Auto \u00b7 ${currentQuality}p` : `${currentQuality}p`) : '';
    }

    function choose(value) {
        if (value === 'auto') {
            autoMode = true;
            storage.setItem(STORAGE_AUTO, 'true');
            renderStatus();
            runMonitor();
            return;
        }
        autoMode = false;
        manualQuality = clampQuality(value);
        storage.setItem(STORAGE_AUTO, 'false');
        storage.setItem(STORAGE_QUALITY, String(manualQuality));
        renderStatus();
        applyQuality(manualQuality, true);
    }

    async function applyQuality(quality, force) {
        if (!active || switching || quality === currentQuality) return;
        if (!force && Date.now() - lastSwitchAt < MIN_SWITCH_INTERVAL_MS) return;
        switching = true;
        lastSwitchAt = Date.now();
        try {
            await request('streaming-quality', { quality });
            currentQuality = quality;
            upCandidateTicks = 0;
            renderStatus();
        } catch {
            toast('Could not change video quality. Try again.');
        } finally {
            switching = false;
        }
    }

    function renderStats() {
        const { buffer, height, dropped } = sample();
        const hls = getHls();
        const level = hls?.levels?.[hls.currentLevel];
        const rate = level?.realBitrate || level?.bitrate;
        const cap = RENDITIONS.find(r => r.quality === currentQuality).bitrate;
        statsEl.textContent = [
            height ? `${video.videoWidth} × ${height}` : 'Waiting for video',
            rate ? `${(rate / 1e6).toFixed(2)} Mbps` : `${cap / 1e6} Mbps video limit`,
            `${buffer.toFixed(1)}s buffered`, `${dropped} dropped frames`,
        ].join(' · ');
    }

    function pickForBandwidth(bandwidth) {
        if (!Number.isFinite(bandwidth) || bandwidth <= 0) return currentQuality;
        const safe = bandwidth * SAFETY_FACTOR;
        let best = LOWEST_QUALITY;
        for (const r of RENDITIONS) if (r.bitrate <= safe) best = r.quality;
        return best;
    }

    function runMonitor() {
        if (!active || ctx.getState()?.paused || video.ended) return;
        const buffered = bufferedAhead(video);
        const stalled = isBuffering && bufferingSince && Date.now() - bufferingSince > STALL_RECOVER_MS;

        if (stalled) {
            if (autoMode && currentQuality !== LOWEST_QUALITY) {
                toast('Dropping video quality to recover playback.');
                applyQuality(LOWEST_QUALITY, true);
                bufferingSince = Date.now(); // give the lower rendition a chance before re-judging
            } else if (Date.now() - lastRecoveryAt > STALL_RETRY_MS) {
                lastRecoveryAt = Date.now();
                toast('Reconnecting the stream.');
                retryPlayback?.();
            }
            return;
        }

        if (!autoMode) return;

        // Decoded bytes measure media bitrate, not network headroom. Native
        // players without throughput estimates still recover on stalls.
        const target = pickForBandwidth(getHls()?.bandwidthEstimate);
        if (target === currentQuality) { upCandidateTicks = 0; return; }
        if (target < currentQuality) { applyQuality(target, true); return; } // step down now, no debounce
        if (buffered < LOW_BUFFER_S) { upCandidateTicks = 0; return; } // risky to climb right now
        upCandidateTicks++;
        if (upCandidateTicks >= STEP_UP_STABLE_TICKS) applyQuality(target, false);
    }

    function onWaiting() {
        isBuffering = true;
        bufferingSince ||= Date.now();
    }
    function onPlaying() {
        isBuffering = false;
        bufferingSince = 0;
    }

    video.addEventListener('waiting', onWaiting);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('canplay', onPlaying);

    function update(data) {
        const wasActive = active;
        active = true;
        currentQuality = clampQuality(data.quality ?? currentQuality);
        if (!wasActive) {
            renderOptions();
            if (!monitorTimer) monitorTimer = setInterval(runMonitor, MONITOR_INTERVAL_MS);
            if (!autoMode && manualQuality !== currentQuality) applyQuality(manualQuality, true);
        }
        renderStatus();
        renderStats();
    }

    function reset() {
        active = false;
        switching = false;
        isBuffering = false;
        bufferingSince = 0;
        upCandidateTicks = 0;
        if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null; }
        renderStatus();
    }

    function sample() {
        return {
            buffering: isBuffering && !ctx.getState()?.paused,
            buffer: Math.round(bufferedAhead(video) * 10) / 10,
            position: video.currentTime || 0,
            height: video.videoHeight || 0,
            dropped: droppedFrames(video),
        };
    }

    renderOptions();
    renderStatus();

    return { update, reset, sample };
}
