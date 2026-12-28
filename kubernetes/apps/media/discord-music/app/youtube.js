// Patch controls the shared clock. Each browser loads the official player
// directly and controls its own sound, buffering and autoplay permission.

const STATE_POLL_MS = 1500;
const DRIFT_S = 2;
const SEEK_SCALE = 1000;

function optionalStorage(name) {
    return {
        getItem(key) { try { return window[name].getItem(key); } catch { return null; } },
        setItem(key, value) {
            try {
                if (value === null) window[name].removeItem(key);
                else window[name].setItem(key, value);
            } catch { /* Keep the current setting in memory. */ }
        },
    };
}
const storage = optionalStorage('localStorage');
const session = optionalStorage('sessionStorage');

const els = {
    screens: new Map([...document.querySelectorAll('.screen')].map(s => [s.dataset.screen, s])),
    errorDetail: document.getElementById('error-detail'),
    retryBtn: document.getElementById('retry-btn'),
    viewers: document.getElementById('viewers'),
    viewerCount: document.getElementById('viewer-count'),
    videoWrap: document.getElementById('video-wrap'),
    ytTarget: document.getElementById('yt-target'),
    unmuteBtn: document.getElementById('unmute-btn'),
    buffering: document.getElementById('buffering'),
    ytBlock: document.getElementById('yt-block'),
    seek: document.getElementById('seek'),
    timeCurrent: document.getElementById('time-current'),
    timeDuration: document.getElementById('time-duration'),
    playBtn: document.getElementById('play-btn'),
    playIcon: document.querySelector('#play-btn .icon--play'),
    pauseIcon: document.querySelector('#play-btn .icon--pause'),
    muteBtn: document.getElementById('mute-btn'),
    volIcon: document.querySelector('#mute-btn .icon--vol'),
    mutedIcon: document.querySelector('#mute-btn .icon--muted'),
    volume: document.getElementById('volume'),
    nowPlaying: document.getElementById('now-playing'),
    nextBtn: document.getElementById('next-btn'),
    detailsBtn: document.getElementById('details-btn'),
    infoPanel: document.getElementById('info-panel'),
    fullscreenBtn: document.getElementById('fullscreen-btn'),
    infoTitle: document.getElementById('info-title'),
    infoMeta: document.getElementById('info-meta'),
    role: document.getElementById('role'),
    endBtn: document.getElementById('end-btn'),
    queueForm: document.getElementById('queue-form'),
    queueUrl: document.getElementById('queue-url'),
    queueList: document.getElementById('queue-list'),
    queueEmpty: document.getElementById('queue-empty'),
    toast: document.getElementById('toast'),
};

function showScreen(name) {
    for (const [key, el] of els.screens) el.classList.toggle('is-active', key === name);
}

function showError(message) {
    els.errorDetail.textContent = message;
    showScreen('error');
}

let toastTimer = null;
function toast(message) {
    els.toast.textContent = message;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 3200);
}

function formatTime(seconds) {
    const total = Math.max(0, Math.round(seconds));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
}

// ---------- Ticket / session ----------

const TICKET_RE = /^[0-9a-f]{32}$/;
function getTicket() {
    const hash = location.hash.replace(/^#/, '');
    return TICKET_RE.test(hash) ? hash : null;
}
const ticket = getTicket();
const sessionKey = 'patch-youtube-token';
let token = location.hash ? null : session.getItem(sessionKey);
if (location.hash) history.replaceState(null, '', location.pathname);

async function api(path, { method = 'GET', body } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000) });
}

async function ensureSession() {
    if (token) return true;
    if (!ticket) { showScreen('invalid'); return false; }
    let res;
    try {
        res = await fetch('/api/youtube/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket }),
            signal: AbortSignal.timeout(10000),
        });
    } catch {
        showError('Couldn\u2019t reach the room. Check your connection and try again.');
        return false;
    }
    if (res.status === 401) { showScreen('invalid'); return false; }
    if (res.status === 403) { showScreen('denied'); return false; }
    if (res.status === 404) { showScreen('ended'); return false; }
    if (!res.ok) { showError('Couldn\u2019t reach the room. Check your connection and try again.'); return false; }
    const data = await res.json();
    token = data.token;
    session.setItem(sessionKey, token);
    return true;
}

// ---------- Room state ----------

let state = null;
let currentGeneration = -1;
let endedReportedFor = -1;
let durationReportedFor = -1;
let lastSync = { position: 0, receivedAt: 0, paused: true };
let pollTimer = null;
let seeking = false;

function roomPosition() {
    if (!state) return 0;
    if (lastSync.paused) return lastSync.position;
    const elapsed = (Date.now() - lastSync.receivedAt) / 1000;
    const pos = lastSync.position + elapsed;
    return state.duration ? Math.min(pos, state.duration) : pos;
}

async function handleStateResponse(res) {
    if (!token) return null;
    if ([401, 404, 204].includes(res.status)) {
        stopPolling();
        session.setItem(sessionKey, null);
        token = state = null;
        player?.destroy();
        playerReady = false;
        els.viewers.hidden = true;
        showScreen(res.status === 401 ? 'invalid' : 'ended');
        return null;
    }
    if (res.status === 403) { toast('Only the current host can do that.'); return null; }
    if (res.status === 422) { toast('That link doesn\u2019t look like a playable YouTube video.'); return null; }
    if (res.status === 429) { toast('Queue\u2019s full \u2014 try again once something plays.'); return null; }
    if (!res.ok) throw new Error(`request failed: ${res.status}`);
    return res.json();
}

let reading = false;
async function refreshState() {
    if (reading || !token) return;
    reading = true;
    const previous = state;
    try {
        const res = await api('/api/youtube/state');
        const data = await handleStateResponse(res);
        if (data && state === previous) applyServerState(data);
    } catch {
        if (!state) showError('Could not reach the room. Try again.');
        else if (Date.now() - lastSync.receivedAt > 15000) {
            player?.pauseVideo();
            toast('Lost connection. Reconnecting…');
        }
    } finally {
        reading = false;
    }
}

async function sendControl(action, extra = {}) {
    if (!state) return;
    try {
        const res = await api('/api/youtube/control', {
            method: 'POST',
            body: { action, revision: state.revision, generation: state.generation, ...extra },
        });
        if (res.status === 409) { await refreshState(); return; }
        const data = await handleStateResponse(res);
        if (data && token) {
            applyServerState(data);
            return true;
        }
    } catch {
        toast('Connection hiccup \u2014 try again.');
    }
}

function startPolling() {
    stopPolling();
    pollTimer = setInterval(refreshState, STATE_POLL_MS);
}
function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
}

document.addEventListener('visibilitychange', () => { if (!document.hidden && state) refreshState(); });

function applyServerState(data) {
    if (!token || (state && state.revision > data.revision)) return;
    const previous = state;
    const videoChanged = data.generation !== currentGeneration;
    state = data;
    lastSync = { position: data.position, receivedAt: Date.now(), paused: data.paused };
    if (!previous) showScreen('player');
    if (videoChanged || previous?.host !== data.host) renderMeta();
    if (videoChanged || previous?.queue.length !== data.queue.length) renderQueue();
    if (previous?.viewers !== data.viewers) renderViewers();
    if (videoChanged) {
        endedReportedFor = -1;
        durationReportedFor = -1;
        els.ytBlock.hidden = true;
        currentGeneration = data.generation;
    }
    renderHostControls();
    renderPlayback();
    renderUnmutePrompt();
    updateSeekUI();
    if (videoChanged) {
        if (playerReady) loadVideoForState();
    } else if (playerReady) {
        reconcilePlayback(previous?.revision !== data.revision);
        reportDurationIfNeeded();
    }
}

function renderMeta() {
    const video = state.video;
    els.infoTitle.textContent = video ? video.title : 'Nothing queued';
    els.infoMeta.textContent = video ? video.author : '';
    els.nowPlaying.textContent = video ? video.title : '';
    els.role.textContent = state.host ? 'Hosting' : '';
    document.title = video ? `${video.title} \u00b7 Patch Cinema` : 'Patch Cinema \u00b7 YouTube';
}

function renderQueue() {
    const queue = state.queue || [];
    els.queueEmpty.hidden = queue.length > 0;
    els.queueList.replaceChildren(...queue.map((video, index) => {
        const li = document.createElement('li');
        const idx = document.createElement('span');
        idx.className = 'yt-queue__index';
        idx.textContent = String(index + 1);
        const title = document.createElement('div');
        title.className = 'yt-queue__title';
        const main = document.createElement('span');
        main.textContent = video.title;
        const sub = document.createElement('small');
        sub.textContent = video.author;
        title.append(main, sub);
        li.append(idx, title);
        return li;
    }));
}

function renderViewers() {
    els.viewers.hidden = false;
    els.viewerCount.textContent = String(state.viewers);
}

function renderHostControls() {
    els.nextBtn.hidden = !state.host;
    els.nextBtn.disabled = !state.queue.length;
    els.endBtn.hidden = !state.host;
}

function renderPlayback() {
    const paused = !state.video || state.paused;
    els.playIcon.toggleAttribute('hidden', !paused);
    els.pauseIcon.toggleAttribute('hidden', paused);
    els.playBtn.setAttribute('aria-label', paused ? 'Play for everyone' : 'Pause for everyone');
    els.playBtn.title = els.playBtn.getAttribute('aria-label');
    els.playBtn.setAttribute('aria-pressed', String(!paused));
    els.playBtn.disabled = !playerReady || !els.ytBlock.hidden;
}

function renderUnmutePrompt() {
    els.unmuteBtn.hidden = joinUnlocked || !playerReady || state.paused;
}

// ---------- YouTube player ----------

let player = null;
let playerReady = false;
let joinUnlocked = false;
let loadingPlayer;
function requestPlayerCreation() {
    if (window.YT?.Player) return createPlayer();
    window.onYouTubeIframeAPIReady = createPlayer;
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.onerror = () => playerError('Could not load YouTube. Check your content blocker and reload this tab.');
    document.head.append(script);
    loadingPlayer = setTimeout(() => {
        if (!playerReady && state) playerError('YouTube did not respond. Check your connection and reload this tab.');
    }, 15000);
}

function createPlayer() {
    if (player || !state) return;
    player = new YT.Player(els.ytTarget, {
        videoId: state.video.videoId,
        host: 'https://www.youtube-nocookie.com',
        playerVars: {
            autoplay: 0,
            controls: 0,
            disablekb: 1,
            rel: 0,
            fs: 0,
            iv_load_policy: 3,
            playsinline: 1,
            origin: location.origin,
        },
        events: {
            onReady: onPlayerReady,
            onStateChange: onPlayerStateChange,
            onError: onPlayerError,
        },
    });
}

function onPlayerReady() {
    clearTimeout(loadingPlayer);
    if (!state) return;
    playerReady = true;
    player.mute();
    els.ytBlock.hidden = true;
    els.volume.value = '0';
    els.muteBtn.setAttribute('aria-label', 'Unmute');
    els.mutedIcon.removeAttribute('hidden');
    els.volIcon.setAttribute('hidden', '');
    renderPlayback();
    renderUnmutePrompt();
    loadVideoForState();
}

function loadVideoForState() {
    const video = state.video;
    const startAt = state.finished ? 0 : Math.max(0, Math.floor(roomPosition()));
    if (state.paused) player.cueVideoById({ videoId: video.videoId, startSeconds: startAt });
    else player.loadVideoById({ videoId: video.videoId, startSeconds: startAt });
}

function safeCurrentTime() {
    try { return player.getCurrentTime() || 0; } catch { return 0; }
}

function reconcilePlayback(changed) {
    if (!playerReady || !els.ytBlock.hidden) return;
    const target = roomPosition();
    const current = player.getPlayerState();
    if (state.paused) {
        if (current === YT.PlayerState.PLAYING || (changed && current === YT.PlayerState.BUFFERING)) player.pauseVideo();
        if (changed && !state.finished && Math.abs(safeCurrentTime() - target) > 0.25) player.seekTo(target, true);
        return;
    }
    if (current !== YT.PlayerState.PLAYING && current !== YT.PlayerState.BUFFERING) {
        player.seekTo(target, true);
        player.playVideo();
    } else if (current === YT.PlayerState.PLAYING && Math.abs(safeCurrentTime() - target) > (changed ? 0.25 : DRIFT_S)) {
        player.seekTo(target, true);
    }
}

function reportDurationIfNeeded() {
    if (!state?.host || state.duration != null || player.getVideoData()?.video_id !== state.video.videoId) return;
    if (durationReportedFor === currentGeneration) return;
    let duration = 0;
    try { duration = player.getDuration(); } catch { duration = 0; }
    if (!duration) return;
    durationReportedFor = currentGeneration;
    const generation = currentGeneration;
    sendControl('duration', { duration }).then(ok => {
        if (!ok && currentGeneration === generation) durationReportedFor = -1;
    });
}

function onPlayerStateChange(event) {
    els.buffering.hidden = event.data !== YT.PlayerState.BUFFERING;
    if (!state || !playerReady) return;
    // A click on YouTube's own central play icon focuses the iframe. Avoid
    // turning a background tab suspension or a buffering event into a group pause.
    if (event.data === YT.PlayerState.PLAYING && state.paused &&
        document.activeElement === player.getIframe() && !document.hidden &&
        player.getVideoData()?.video_id === state.video.videoId) {
        player.getIframe().blur();
        sendControl('play');
        return;
    }
    if (event.data === YT.PlayerState.PLAYING) reportDurationIfNeeded();
    if (event.data === YT.PlayerState.ENDED && state?.host && !state.paused &&
        player.getVideoData()?.video_id === state.video.videoId && endedReportedFor !== currentGeneration) {
        endedReportedFor = currentGeneration;
        sendControl('ended');
    }
}

function playerError(message) {
    els.buffering.hidden = true;
    els.ytBlock.textContent = message;
    els.ytBlock.hidden = false;
    els.playBtn.disabled = true;
}

function onPlayerError(event) {
    const message = [100, 101, 150].includes(event.data)
        ? 'YouTube does not allow this video here. The host can skip to the next video.'
        : `YouTube player error ${event.data}. Reload the tab or try a different video.`;
    playerError(message);
}

// ---------- Volume (local only, never synced) ----------

let lastVolume = 1;
function setPlayerVolume(value) {
    if (!playerReady) return;
    if (value <= 0) player.mute();
    else { player.unMute(); player.setVolume(Math.round(value * 100)); }
    els.volume.value = String(value);
    els.volIcon.toggleAttribute('hidden', value <= 0);
    els.mutedIcon.toggleAttribute('hidden', value > 0);
    els.muteBtn.setAttribute('aria-label', value > 0 ? 'Mute' : 'Unmute');
    storage.setItem('patch-cinema-volume', String(value));
}

function unlockJoin(initialVolume) {
    joinUnlocked = true;
    els.unmuteBtn.hidden = true;
    setPlayerVolume(initialVolume);
}

// ---------- Seek bar ----------

function updateSeekUI() {
    const hasVideo = Boolean(state?.video);
    const duration = state?.duration;
    els.seek.disabled = !hasVideo || !duration;
    if (!hasVideo) {
        els.timeCurrent.textContent = '0:00';
        els.timeDuration.textContent = '0:00';
        els.seek.value = '0';
        return;
    }
    els.timeDuration.textContent = duration ? formatTime(duration) : '\u2013\u2013:\u2013\u2013';
    if (seeking) return;
    const pos = duration ? Math.min(roomPosition(), duration) : roomPosition();
    els.timeCurrent.textContent = formatTime(pos);
    els.seek.value = duration ? String(Math.round((pos / duration) * SEEK_SCALE)) : '0';
}
setInterval(updateSeekUI, 500);

function seekValueToSeconds(value) {
    return (Number(value) / SEEK_SCALE) * (state?.duration || 0);
}

// ---------- Fullscreen ----------

function updateFullscreenUI() {
    const expanded = document.fullscreenElement === els.videoWrap || els.videoWrap.classList.contains('expanded');
    els.fullscreenBtn.setAttribute('aria-pressed', String(expanded));
    const label = expanded ? 'Exit fullscreen' : 'Fullscreen';
    els.fullscreenBtn.title = label;
    els.fullscreenBtn.setAttribute('aria-label', label);
}

async function exitPlayerFullscreen() {
    els.videoWrap.classList.remove('expanded');
    if (document.fullscreenElement === els.videoWrap) {
        try { await document.exitFullscreen(); } catch { /* Escape still works. */ }
    }
    updateFullscreenUI();
}

async function toggleFullscreen() {
    if (document.fullscreenElement === els.videoWrap || els.videoWrap.classList.contains('expanded')) {
        return exitPlayerFullscreen();
    }
    if (document.fullscreenEnabled && els.videoWrap.requestFullscreen) {
        try { await els.videoWrap.requestFullscreen(); return; } catch { /* fall back below */ }
    }
    els.videoWrap.classList.add('expanded');
    updateFullscreenUI();
}

function setDetailsVisible(visible) {
    els.infoPanel.hidden = !visible;
    els.detailsBtn.setAttribute('aria-expanded', String(visible));
    const label = visible ? 'Hide details' : 'Show details';
    els.detailsBtn.title = label;
    els.detailsBtn.setAttribute('aria-label', label);
}

// ---------- Bindings ----------

els.retryBtn.addEventListener('click', () => { showScreen('loading'); init(); });

els.unmuteBtn.addEventListener('click', () => {
    const stored = Number(storage.getItem('patch-cinema-volume') ?? 1);
    unlockJoin(stored > 0 && stored <= 1 ? stored : 1);
    if (!state.paused) player.playVideo();
});

els.playBtn.addEventListener('click', () => {
    if (!state || !state.video) return;
    if (state.paused && !joinUnlocked) unlockJoin(Number(storage.getItem('patch-cinema-volume') ?? 1));
    sendControl(state.paused ? 'play' : 'pause');
});

els.seek.addEventListener('input', () => {
    seeking = true;
    els.timeCurrent.textContent = formatTime(seekValueToSeconds(els.seek.value));
});
els.seek.addEventListener('change', () => {
    const position = seekValueToSeconds(els.seek.value);
    seeking = false;
    sendControl('seek', { position: Math.round(position) });
});

els.volume.addEventListener('input', () => {
    const value = Number(els.volume.value);
    if (!joinUnlocked) unlockJoin(value);
    else setPlayerVolume(value);
});
els.muteBtn.addEventListener('click', () => {
    const current = Number(els.volume.value);
    if (current > 0) {
        lastVolume = current;
        els.volume.value = '0';
        if (!joinUnlocked) unlockJoin(0); else setPlayerVolume(0);
    } else {
        const restore = lastVolume || 1;
        els.volume.value = String(restore);
        if (!joinUnlocked) unlockJoin(restore); else setPlayerVolume(restore);
    }
});

els.nextBtn.addEventListener('click', () => sendControl('next'));
els.endBtn.addEventListener('click', () => {
    if (window.confirm('End the screening for everyone?')) sendControl('end');
});

els.queueForm.addEventListener('submit', async event => {
    event.preventDefault();
    const url = els.queueUrl.value.trim();
    if (!url) return;
    const button = els.queueForm.querySelector('button');
    if (button.disabled) return;
    button.disabled = true;
    if (await sendControl('enqueue', { url }) && els.queueUrl.value.trim() === url) els.queueUrl.value = '';
    button.disabled = false;
});
els.detailsBtn.addEventListener('click', () => setDetailsVisible(els.infoPanel.hidden));
els.fullscreenBtn.addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', updateFullscreenUI);

document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && els.videoWrap.classList.contains('expanded')) exitPlayerFullscreen();
});
els.videoWrap.addEventListener('keydown', event => {
    if (event.target !== els.videoWrap) return;
    if (event.code === 'Space') { event.preventDefault(); els.playBtn.click(); }
});
updateFullscreenUI();

// ---------- Boot ----------

let initializing = false;
async function init() {
    if (initializing) return;
    initializing = true;
    try {
        if (!(await ensureSession())) return;
        await refreshState();
        if (state) {
            requestPlayerCreation();
            startPolling();
        }
    } finally {
        initializing = false;
    }
}
init();
