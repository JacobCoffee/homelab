// Per-device viewer preferences: subtitle selection & appearance, timing offset,
// mobile double-tap seek, picture-in-picture, a keyboard/gesture reference, and
// optional local dialogue enhancement via Web Audio. Everything here is scoped
// to this browser (localStorage) — nothing is sent to the room; subtitle track
// selection already applies per-viewer via the existing /api/tracks call.

const STORAGE_KEY = 'patch-cinema-prefs-v1';
const DOUBLE_TAP_MS = 320;

const DEFAULTS = Object.freeze({
    subtitleMode: 'off', // 'off' | 'english' | 'sdh'
    subtitleSize: 'medium', // 'small' | 'medium' | 'large' | 'xlarge'
    subtitleColor: '#f6f3ea',
    subtitleBg: 'translucent', // 'none' | 'translucent' | 'solid'
    subtitleOffset: 0, // seconds, -10..10
    dialogueBoost: false,
    normalize: false,
});

const SIZE_EM = { small: 0.85, medium: 1.1, large: 1.4, xlarge: 1.8 };
const BG_COLOR = { none: 'transparent', translucent: 'rgba(0, 0, 0, 0.6)', solid: 'rgba(0, 0, 0, 0.95)' };

// ---------- Pure helpers (exported for tests) ----------

export function isSdhLabel(label) {
    return /\bsdh\b|closed caption|\bcc\b/i.test(label || '');
}

export function isEnglishTrack(track) {
    const lang = (track?.language || '').toLowerCase();
    return lang.startsWith('en') || /english/i.test(track?.label || '');
}

export function pickSubtitleTrack(subtitles, mode) {
    if (mode === 'off' || !Array.isArray(subtitles) || !subtitles.length) return null;
    const english = subtitles.filter(isEnglishTrack);
    return english.find(t => isSdhLabel(t.label) === (mode === 'sdh')) || english[0] || null;
}

export function fingerprintTracks(subtitles) {
    return (subtitles || []).map(t => `${t.index}:${t.label}:${t.language}`).join('|');
}

export function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

export function formatOffset(seconds) {
    const rounded = Math.round(seconds * 10) / 10;
    if (rounded === 0) return 'No offset';
    return `${rounded > 0 ? '+' : ''}${rounded}s${rounded > 0 ? ' later' : ' earlier'}`;
}

function loadPrefs() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return { ...DEFAULTS };
        const parsed = JSON.parse(raw);
        return { ...DEFAULTS, ...parsed };
    } catch {
        return { ...DEFAULTS };
    }
}

function savePrefs(prefs) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    } catch {
        // Storage unavailable (private mode quota, etc.) — preferences just won't persist.
    }
}

// ---------- Factory ----------

export function createPreferences(ctx) {
    const prefs = loadPrefs();
    const video = ctx.el?.video;
    let lastSubtitles = [];
    let appliedFingerprint = null;
    let cueOriginals = new WeakMap();
    let currentTrackEl = null;
    let audio = null;
    let audioUnsupportedReason = null;

    const cueStyle = document.createElement('style');
    document.head.append(cueStyle);

    function renderCueStyle() {
        cueStyle.textContent = `video::cue {
            color: ${prefs.subtitleColor};
            background-color: ${BG_COLOR[prefs.subtitleBg] ?? BG_COLOR.translucent};
            font-size: ${SIZE_EM[prefs.subtitleSize] ?? SIZE_EM.medium}em;
        }`;
    }

    // ---------- Timing offset ----------

    function applyOffsetToTrack(track) {
        if (!track?.cues) return;
        // Updating startTime can reorder the live TextTrackCueList.
        for (const cue of Array.from(track.cues)) {
            let orig = cueOriginals.get(cue);
            if (!orig) {
                orig = { start: cue.startTime, end: cue.endTime };
                cueOriginals.set(cue, orig);
            }
            const start = Math.max(0, orig.start + prefs.subtitleOffset);
            cue.startTime = start;
            cue.endTime = Math.max(start, orig.end + prefs.subtitleOffset);
        }
    }

    function attachTrack(trackEl) {
        currentTrackEl = trackEl;
        const apply = () => applyOffsetToTrack(trackEl.track);
        trackEl.addEventListener('load', apply);
        if (trackEl.track?.cues?.length) apply();
    }

    if (video) {
        new MutationObserver(mutations => {
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    if (node.tagName === 'TRACK') attachTrack(node);
                }
            }
        }).observe(video, { childList: true });
        const existing = video.querySelector('track');
        if (existing) attachTrack(existing);
    }

    // ---------- Dialogue enhancement & normalization (Web Audio, optional) ----------

    function ensureAudioGraph() {
        if (audio || audioUnsupportedReason || !video) return audio;
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) {
            audioUnsupportedReason = 'Dialogue enhancement isn’t supported on this device.';
            return null;
        }
        try {
            const context = new Ctx();
            const source = context.createMediaElementSource(video);
            const dialogue = context.createBiquadFilter();
            dialogue.type = 'peaking';
            dialogue.frequency.value = 2500;
            dialogue.Q.value = 1;
            dialogue.gain.value = 0;
            const compressor = context.createDynamicsCompressor();
            compressor.threshold.value = 0;
            compressor.ratio.value = 1;
            compressor.attack.value = 0.003;
            compressor.release.value = 0.25;
            const makeup = context.createGain();
            makeup.gain.value = 1;
            source.connect(dialogue);
            dialogue.connect(compressor);
            compressor.connect(makeup);
            makeup.connect(context.destination);
            audio = { context, dialogue, compressor, makeup };
            const resume = () => { context.resume().catch(() => {}); };
            document.addEventListener('pointerdown', resume, { once: true });
            document.addEventListener('keydown', resume, { once: true });
            resume();
        } catch {
            audioUnsupportedReason = 'Dialogue enhancement isn’t available for this stream.';
            audio = null;
        }
        return audio;
    }

    function applyAudioPrefs() {
        if (!prefs.dialogueBoost && !prefs.normalize) {
            if (audio) bypassAudioGraph();
            return true;
        }
        const graph = ensureAudioGraph();
        if (!graph) return false;
        const now = graph.context.currentTime;
        graph.dialogue.gain.setTargetAtTime(prefs.dialogueBoost ? 6 : 0, now, 0.05);
        graph.compressor.threshold.setTargetAtTime(prefs.normalize ? -24 : 0, now, 0.05);
        graph.compressor.ratio.setTargetAtTime(prefs.normalize ? 4 : 1, now, 0.05);
        graph.makeup.gain.setTargetAtTime(prefs.normalize ? 1.6 : 1, now, 0.05);
        return true;
    }

    function bypassAudioGraph() {
        const now = audio.context.currentTime;
        audio.dialogue.gain.setTargetAtTime(0, now, 0.05);
        audio.compressor.threshold.setTargetAtTime(0, now, 0.05);
        audio.compressor.ratio.setTargetAtTime(1, now, 0.05);
        audio.makeup.gain.setTargetAtTime(1, now, 0.05);
    }

    // ---------- Subtitle auto-selection ----------

    function maybeApplyPreferredSubtitle() {
        if (!lastSubtitles.length) return;
        const state = ctx.getState?.();
        const currentIndex = state?.tracks?.subtitleIndex ?? null;
        if (prefs.subtitleMode === 'off') {
            if (currentIndex !== null) ctx.changeTracks({ subtitleIndex: null });
            return;
        }
        const target = pickSubtitleTrack(lastSubtitles, prefs.subtitleMode);
        if (target && target.index !== currentIndex) ctx.changeTracks({ subtitleIndex: target.index });
    }

    // ---------- Panel ----------

    const root = document.createElement('div');
    root.className = 'prefs';
    ctx.panel.append(root);

    function group(legendText) {
        const fieldset = document.createElement('fieldset');
        fieldset.className = 'tracks-menu__group prefs__group';
        const legend = document.createElement('legend');
        legend.textContent = legendText;
        fieldset.append(legend);
        root.append(fieldset);
        return fieldset;
    }

    // Subtitles
    const subsGroup = group('Subtitles · Just for you');
    const subsRadios = document.createElement('div');
    subsRadios.setAttribute('role', 'radiogroup');
    subsRadios.setAttribute('aria-label', 'Subtitle preference');
    const subsHint = document.createElement('p');
    subsHint.className = 'prefs__hint';
    subsHint.hidden = true;
    subsHint.textContent = 'No subtitles for this title.';
    const SUBTITLE_CHOICES = [
        ['off', 'Off'],
        ['english', 'English'],
        ['sdh', 'English (SDH)'],
    ];
    for (const [value, label] of SUBTITLE_CHOICES) {
        const wrap = document.createElement('label');
        wrap.className = 'tracks-menu__option';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'prefs-subtitle-mode';
        input.value = value;
        input.checked = prefs.subtitleMode === value;
        input.addEventListener('change', () => {
            if (!input.checked) return;
            prefs.subtitleMode = value;
            savePrefs(prefs);
            maybeApplyPreferredSubtitle();
        });
        const span = document.createElement('span');
        span.textContent = label;
        wrap.append(input, span);
        subsRadios.append(wrap);
    }
    subsGroup.append(subsRadios, subsHint);

    // Appearance
    const appearanceGroup = group('Subtitle appearance');
    function field(labelText, input) {
        const label = document.createElement('label');
        label.className = 'prefs__field';
        const span = document.createElement('span');
        span.textContent = labelText;
        label.append(span, input);
        appearanceGroup.append(label);
        return input;
    }
    const sizeSelect = document.createElement('select');
    for (const [value, text] of [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large'], ['xlarge', 'Extra large']]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        option.selected = prefs.subtitleSize === value;
        sizeSelect.append(option);
    }
    field('Size', sizeSelect);
    sizeSelect.addEventListener('change', () => {
        prefs.subtitleSize = sizeSelect.value;
        savePrefs(prefs);
        renderCueStyle();
    });

    const colorInput = document.createElement('input');
    colorInput.type = 'color';
    colorInput.value = prefs.subtitleColor;
    field('Text color', colorInput);
    colorInput.addEventListener('input', () => {
        prefs.subtitleColor = colorInput.value;
        savePrefs(prefs);
        renderCueStyle();
    });

    const bgSelect = document.createElement('select');
    for (const [value, text] of [['none', 'None'], ['translucent', 'Semi-transparent'], ['solid', 'Solid']]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        option.selected = prefs.subtitleBg === value;
        bgSelect.append(option);
    }
    field('Background', bgSelect);
    bgSelect.addEventListener('change', () => {
        prefs.subtitleBg = bgSelect.value;
        savePrefs(prefs);
        renderCueStyle();
    });

    // Timing offset
    const timingGroup = group('Subtitle timing');
    const offsetRow = document.createElement('div');
    offsetRow.className = 'prefs__offset';
    const nudgeBack = document.createElement('button');
    nudgeBack.type = 'button';
    nudgeBack.className = 'text-btn';
    nudgeBack.textContent = '\u22120.5s';
    const offsetRange = document.createElement('input');
    offsetRange.type = 'range';
    offsetRange.min = '-10';
    offsetRange.max = '10';
    offsetRange.step = '0.1';
    offsetRange.value = String(prefs.subtitleOffset);
    offsetRange.setAttribute('aria-label', 'Subtitle timing offset in seconds');
    const nudgeForward = document.createElement('button');
    nudgeForward.type = 'button';
    nudgeForward.className = 'text-btn';
    nudgeForward.textContent = '+0.5s';
    offsetRow.append(nudgeBack, offsetRange, nudgeForward);
    const offsetValue = document.createElement('p');
    offsetValue.className = 'prefs__offset-value';
    offsetValue.setAttribute('aria-live', 'polite');
    offsetValue.textContent = formatOffset(prefs.subtitleOffset);
    const resetOffsetBtn = document.createElement('button');
    resetOffsetBtn.type = 'button';
    resetOffsetBtn.className = 'text-btn';
    resetOffsetBtn.textContent = 'Reset timing';
    timingGroup.append(offsetRow, offsetValue, resetOffsetBtn);

    function setOffset(value, persist) {
        prefs.subtitleOffset = clamp(Math.round(value * 10) / 10, -10, 10);
        offsetRange.value = String(prefs.subtitleOffset);
        offsetValue.textContent = formatOffset(prefs.subtitleOffset);
        applyOffsetToTrack(currentTrackEl?.track);
        if (persist) savePrefs(prefs);
    }
    offsetRange.addEventListener('input', () => setOffset(Number(offsetRange.value), false));
    offsetRange.addEventListener('change', () => setOffset(Number(offsetRange.value), true));
    nudgeBack.addEventListener('click', () => setOffset(prefs.subtitleOffset - 0.5, true));
    nudgeForward.addEventListener('click', () => setOffset(prefs.subtitleOffset + 0.5, true));
    resetOffsetBtn.addEventListener('click', () => setOffset(0, true));

    // Audio
    const audioGroup = group('Audio');
    const audioHint = document.createElement('p');
    audioHint.className = 'prefs__hint';
    audioHint.hidden = true;

    function audioToggle(labelText, key) {
        const label = document.createElement('label');
        label.className = 'tracks-menu__toggle';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = prefs[key];
        const span = document.createElement('span');
        span.textContent = labelText;
        label.append(input, span);
        audioGroup.append(label);
        input.addEventListener('change', () => {
            prefs[key] = input.checked;
            savePrefs(prefs);
            const ok = applyAudioPrefs();
            if (!ok) {
                input.checked = false;
                prefs[key] = false;
                savePrefs(prefs);
                audioHint.hidden = false;
                audioHint.textContent = audioUnsupportedReason;
                ctx.toast(audioUnsupportedReason);
            }
        });
        return input;
    }
    audioToggle('Boost dialogue clarity', 'dialogueBoost');
    audioToggle('Even out volume', 'normalize');
    audioGroup.append(audioHint);

    // Picture-in-picture
    const pipGroup = group('Picture-in-picture');
    const pipBtn = document.createElement('button');
    pipBtn.type = 'button';
    pipBtn.className = 'text-btn';
    pipBtn.textContent = 'Open picture-in-picture';
    pipGroup.append(pipBtn);
    function updatePipAvailability() {
        const supported = Boolean(document.pictureInPictureEnabled && video && typeof video.requestPictureInPicture === 'function');
        pipGroup.hidden = !supported;
    }
    pipBtn.addEventListener('click', async () => {
        try {
            if (document.pictureInPictureElement) await document.exitPictureInPicture();
            else await video.requestPictureInPicture();
        } catch {
            ctx.toast('Picture-in-picture isn’t available right now.');
        }
    });
    if (video) {
        video.addEventListener('enterpictureinpicture', () => { pipBtn.textContent = 'Close picture-in-picture'; });
        video.addEventListener('leavepictureinpicture', () => { pipBtn.textContent = 'Open picture-in-picture'; });
    }
    updatePipAvailability();

    // Keyboard & gesture reference
    const shortcuts = document.createElement('details');
    shortcuts.className = 'prefs__shortcuts';
    const summary = document.createElement('summary');
    summary.textContent = 'Keyboard shortcuts & gestures';
    shortcuts.append(summary);
    const dl = document.createElement('dl');
    for (const [keys, action] of [
        ['Space / K', 'Play or pause'],
        ['\u2190 / \u2192', 'Back or forward 10 seconds'],
        ['\u2191 / \u2193', 'Volume up or down'],
        ['F', 'Toggle fullscreen'],
        ['M', 'Mute or unmute'],
        ['V', 'Start a vote (when available)'],
        ['Double-tap left/right edge (mobile)', 'Skip \u221210s / +10s (host only)'],
    ]) {
        const row = document.createElement('div');
        const dt = document.createElement('dt');
        dt.textContent = keys;
        const dd = document.createElement('dd');
        dd.textContent = action;
        row.append(dt, dd);
        dl.append(row);
    }
    shortcuts.append(dl);
    root.append(shortcuts);

    // ---------- Mobile double-tap seek ----------

    if (ctx.overlay) {
        [
            ['left', -10],
            ['right', 10],
        ].forEach(([side, delta]) => {
            const zone = document.createElement('div');
            zone.className = `prefs-tap-zone prefs-tap-zone--${side}`;
            zone.setAttribute('aria-hidden', 'true');
            const flash = document.createElement('span');
            flash.className = 'prefs-tap-zone__flash';
            flash.textContent = delta > 0 ? `+${delta}s` : `${delta}s`;
            zone.append(flash);
            ctx.overlay.append(zone);
            let lastTap = 0;
            zone.addEventListener('pointerup', event => {
                if (event.pointerType !== 'touch') return;
                const now = Date.now();
                const isDouble = now - lastTap < DOUBLE_TAP_MS;
                lastTap = isDouble ? 0 : now;
                if (!isDouble) return;
                const state = ctx.getState?.();
                if (!state?.host) {
                    ctx.toast('Only the host can seek.');
                    return;
                }
                const current = video && video.readyState >= 1 ? video.currentTime : (state.position || 0);
                ctx.seekTo(current + delta);
                flash.classList.remove('is-active');
                // Force reflow so the flash can restart its animation on a rapid repeat tap.
                void flash.offsetWidth;
                flash.classList.add('is-active');
            });
        });
    }

    // Apply persisted appearance/audio preferences immediately.
    renderCueStyle();
    if (prefs.dialogueBoost || prefs.normalize) applyAudioPrefs();

    return {
        rememberSubtitle(index) {
            const track = lastSubtitles.find(t => t.index === index);
            if (track && !isEnglishTrack(track)) return;
            prefs.subtitleMode = !track ? 'off' : isSdhLabel(track.label) ? 'sdh' : 'english';
            savePrefs(prefs);
            for (const input of subsRadios.querySelectorAll('input')) input.checked = input.value === prefs.subtitleMode;
        },
        update(data) {
            lastSubtitles = data?.tracks?.subtitles || [];
            const fingerprint = `${data.posterId}:${data.episode}:${fingerprintTracks(lastSubtitles)}`;
            subsHint.hidden = lastSubtitles.length > 0;
            for (const input of subsRadios.querySelectorAll('input')) input.disabled = lastSubtitles.length === 0;
            if (fingerprint !== appliedFingerprint) {
                appliedFingerprint = fingerprint;
                maybeApplyPreferredSubtitle();
            }
            updatePipAvailability();
        },
        reset() {
            appliedFingerprint = null;
            currentTrackEl = null;
            cueOriginals = new WeakMap();
            lastSubtitles = [];
            subsHint.hidden = true;
        },
    };
}
