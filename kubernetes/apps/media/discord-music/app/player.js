import { DiscordSDK } from '@discord/embedded-app-sdk';
import Hls from 'hls.js';
import { playWebM, supportsWebM, WEBM_PRELOAD_S } from './webm.js';
import { createAudience } from './audience.js';
import { createStreaming, HLS_PRELOAD_S, shouldSync, supportedCodecs } from './streaming.js';
import { createPreferences } from './preferences.js';
import { createParty } from './party.js';
import { createEpisodes } from './episodes.js';

const CLIENT_ID = '1585017970571354174';
const STATE_POLL_MS = 1500;
const CONNECT_POLL_MS = 3000;
const SEEK_SCALE = 1000;
const LIBRARY_DEBOUNCE_MS = 350;

// Embedded mobile browsers may deny persistent storage. Playback still works.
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

const params = new URLSearchParams(location.search);
const inDiscord = params.has('frame_id');

const el = {
    viewers: document.getElementById('viewers'),
    viewerCount: document.getElementById('viewer-count'),
    errorDetail: document.getElementById('error-detail'),
    retryBtn: document.getElementById('retry-btn'),
    connectTitle: document.getElementById('connect-title'),
    connectMeta: document.getElementById('connect-meta'),
    connectCode: document.getElementById('connect-code'),
    lobby: document.getElementById('lobby'),
    waitMessage: document.getElementById('wait-message'),
    rememberToggle: document.getElementById('remember-toggle'),
    rememberHint: document.getElementById('remember-hint'),
    hostBtn: document.getElementById('host-btn'),
    hostingHint: document.getElementById('hosting-hint'),
    reclaimBtn: document.getElementById('reclaim-btn'),
    reclaimDialog: document.getElementById('reclaim-dialog'),
    reclaimCode: document.getElementById('reclaim-code'),
    hostLogin: document.getElementById('host-login'),
    cancelHost: document.getElementById('cancel-host'),
    unlinkLobbyBtn: document.getElementById('unlink-lobby-btn'),
    unlinkPanelBtn: document.getElementById('unlink-panel-btn'),
    unlinkDialog: document.getElementById('unlink-dialog'),
    videoWrap: document.getElementById('video-wrap'),
    video: document.getElementById('video'),
    autoplayBlock: document.getElementById('autoplay-block'),
    autoplayBtn: document.getElementById('autoplay-btn'),
    buffering: document.getElementById('buffering'),
    compatBlock: document.getElementById('compat-block'),
    compatDetail: document.getElementById('compat-detail'),
    compatBtn: document.getElementById('compat-btn'),
    seek: document.getElementById('seek'),
    seekReclaim: document.getElementById('seek-reclaim'),
    guestPauseLabel: document.getElementById('guest-pause-label'),
    timeCurrent: document.getElementById('time-current'),
    timeDuration: document.getElementById('time-duration'),
    backBtn: document.getElementById('back-btn'),
    playBtn: document.getElementById('play-btn'),
    forwardBtn: document.getElementById('forward-btn'),
    muteBtn: document.getElementById('mute-btn'),
    volume: document.getElementById('volume'),
    nowPlaying: document.getElementById('now-playing'),
    tracksBtn: document.getElementById('tracks-btn'),
    tracksMenu: document.getElementById('tracks-menu'),
    tracksStatus: document.getElementById('tracks-status'),
    tracksAudioOptions: document.getElementById('tracks-audio-options'),
    tracksSubsOptions: document.getElementById('tracks-subs-options'),
    compatibleToggle: document.getElementById('compatible-toggle'),
    fullscreenBtn: document.getElementById('fullscreen-btn'),
    infoPoster: document.getElementById('info-poster'),
    infoEpisode: document.getElementById('info-episode'),
    role: document.getElementById('role'),
    resumeBtn: document.getElementById('resume-btn'),
    roomLog: document.getElementById('room-log'),
    actions: document.getElementById('room-actions'),
    guestPause: document.getElementById('guest-pause'),
    guestPauseSetting: document.getElementById('guest-pause-setting'),
    pauseDialog: document.getElementById('pause-dialog'),
    voteBtn: document.getElementById('vote-btn'),
    pollOverlay: document.getElementById('poll-overlay'),
    pollHeading: document.getElementById('poll-heading'),
    pollTimeLeft: document.getElementById('poll-time-left'),
    pollTimerFill: document.getElementById('poll-timer-fill'),
    pollOptions: document.getElementById('poll-options'),
    pollHint: document.getElementById('poll-hint'),
    upNext: document.getElementById('up-next'),
    upNextPoster: document.getElementById('up-next-poster'),
    upNextTitle: document.getElementById('up-next-title'),
    previousBtn: document.getElementById('previous-btn'),
    nextBtn: document.getElementById('next-btn'),
    detailsBtn: document.getElementById('details-btn'),
    panel: document.getElementById('info-panel'),
    library: document.getElementById('library'),
    libraryToggle: document.getElementById('library-toggle'),
    libraryPanel: document.getElementById('library-panel'),
    libraryTabMovie: document.getElementById('library-tab-movie'),
    libraryTabTv: document.getElementById('library-tab-tv'),
    librarySearch: document.getElementById('library-search'),
    libraryBack: document.getElementById('library-back'),
    libraryList: document.getElementById('library-list'),
    libraryMore: document.getElementById('library-more'),
    libraryEmpty: document.getElementById('library-empty'),
    libraryConfirm: document.getElementById('library-confirm'),
    libraryConfirmText: document.getElementById('library-confirm-text'),
    libraryConfirmCancel: document.getElementById('library-confirm-cancel'),
    libraryConfirmSwitch: document.getElementById('library-confirm-switch'),
    reloadBtn: document.getElementById('reload-btn'),
    reloadDialog: document.getElementById('reload-dialog'),
    compatSetting: document.getElementById('compat-setting'),
    endBtn: document.getElementById('end-btn'),
    endDialog: document.getElementById('end-dialog'),
    infoTitle: document.getElementById('info-title'),
    infoMeta: document.getElementById('info-meta'),
    infoOverview: document.getElementById('info-overview'),
    toast: document.getElementById('toast'),
};

const screens = document.querySelectorAll('[data-screen]');
let currentScreen = 'loading';

function showScreen(name) {
    if (name === currentScreen) return;
    if (currentScreen === 'player') exitPlayerFullscreen();
    currentScreen = name;
    for (const screen of screens) screen.classList.toggle('is-active', screen.dataset.screen === name);
}

let toastTimer;
function toast(message) {
    el.toast.textContent = message;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 3200);
}

function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
    const total = Math.floor(seconds);
    const m = Math.floor(total / 60);
    const s = total % 60;
    const h = Math.floor(m / 60);
    if (h > 0) return `${h}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
}

// ---------- Discord Activity bootstrap ----------

let sdk;
const instanceId = params.get('instance_id');
// This is only a hint to try the existing seat. The server still verifies its
// cookie or Discord signature and the live Activity roster on every request.
let joined = inDiscord && instanceId && session.getItem('patch-cinema-instance') === instanceId;

async function discordCommand(command, ms) {
    let timer;
    try {
        return await Promise.race([command, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Discord did not respond')), ms);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

async function joinSession(code) {
    return fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId, code }),
        signal: AbortSignal.timeout(8000),
    });
}

async function authorizeDiscord(ms) {
    await discordCommand(sdk.ready(), 3500);
    const { code } = await discordCommand(sdk.commands.authorize({
        client_id: CLIENT_ID, response_type: 'code', scope: ['identify'], prompt: 'none',
    }), ms);
    return code;
}

async function getState() {
    const playing = activeSessionId && el.video.readyState >= 2 && !el.video.ended &&
        (!el.video.paused || state?.paused);
    const query = new URLSearchParams();
    if (playing) query.set('playing', '1');
    query.set('codecs', [...codecs].join(','));
    if (activeSessionId && state?.authenticated) {
        const s = streaming.sample();
        const fields = [appliedRevision, Number(s.buffering), s.buffer, s.position, s.height, s.dropped];
        if (fields.every(Number.isFinite)) query.set('health', fields.map(n => Math.round(n * 100) / 100).join(','));
    }
    const readState = () => fetch(query.size ? `/api/state?${query}` : '/api/state', { signal: AbortSignal.timeout(8000) });
    if (!inDiscord) return readState();
    if (!instanceId) return new Response(null, { status: 401 });
    sdk ??= new DiscordSDK(CLIENT_ID);
    if (joined) {
        const response = await readState();
        if (response.status !== 401) return response;
        // Ending or replacing a screening discards its browser sessions.
        joined = false;
        session.setItem('patch-cinema-instance', null);
    }
    // A reloaded iframe may never receive a second READY event. Only Discord
    // RPC needs it, not Patch's own signed session or playback requests.
    let response = await joinSession();
    if (response.status === 200 && (await response.json()).identify) {
        let code = null;
        try {
            code = await authorizeDiscord(12000);
        } catch {
            // Declined or unavailable Discord RPC still permits a roster-checked guest seat.
        }
        response = await joinSession(code);
    }
    if (!response.ok) return response;
    joined = true;
    session.setItem('patch-cinema-instance', instanceId);
    return readState();
}

// ---------- Poster ----------

let lastPosterId = undefined;
let posterGeneration = 0;

function updatePoster(data) {
    const posterId = data.authenticated ? (data.posterId ?? data.playSessionId) : null;
    if (posterId === lastPosterId) return;
    lastPosterId = posterId;
    posterGeneration++;
    const generation = posterGeneration;
    el.infoPoster.hidden = true;
    if (!posterId) {
        el.infoPoster.removeAttribute('src');
        return;
    }
    // Preload off-element so a slower, now-superseded request can never clobber
    // a poster that loaded after it.
    const preload = new Image();
    preload.onload = () => {
        if (generation !== posterGeneration) return;
        el.infoPoster.src = preload.src;
        el.infoPoster.hidden = false;
    };
    preload.src = `/api/poster?v=${encodeURIComponent(posterId)}`;
}

// ---------- Info panel ----------

function updateActions(data) {
    const latest = data.actions?.[0];
    el.roomLog.hidden = !latest;
    if (!latest) {
        if (el.actions.childElementCount) el.actions.replaceChildren();
        return;
    }
    if (latest.at === state?.actions?.[0]?.at) return;
    if (latest.action === 'paused' && state?.authenticated && data.paused) toast(`${latest.actor} paused at ${formatTime(latest.position)}`);
    el.actions.replaceChildren(...data.actions.map(entry => {
        const row = document.createElement('li');
        const description = document.createElement('span');
        const actor = document.createElement('bdi');
        actor.textContent = entry.actor;
        description.append(actor, ` ${entry.action}`);
        const time = document.createElement('time');
        time.textContent = formatTime(entry.position);
        time.title = new Date(entry.at).toLocaleTimeString();
        row.append(description, time);
        return row;
    }));
    el.actions.scrollTop = 0;
}

function updateInfo(data) {
    const episodeLabel = data.episode ? data.episode : null;
    const title = data.title || 'Patch Cinema';
    const metaParts = [data.year, data.rating, data.duration ? `${Math.round(data.duration / 60)} min` : null].filter(Boolean);
    const meta = metaParts.join(' \u00b7 ');

    for (const titleEl of [el.connectTitle, el.infoTitle]) titleEl.textContent = title;
    el.connectMeta.textContent = [episodeLabel, meta].filter(Boolean).join(' \u00b7 ');
    el.infoEpisode.hidden = !episodeLabel;
    el.infoEpisode.textContent = episodeLabel || '';
    el.role.textContent = data.host ? 'You’re hosting' : data.paused ? 'Paused · Anyone can play'
        : data.hostAway ? 'Host away' : 'Following the host';
    el.resumeBtn.hidden = !data.host || !data.paused || !data.resumeAt;
    if (!el.resumeBtn.hidden) el.resumeBtn.textContent = `Resume at ${formatTime(data.resumeAt)}`;
    el.reclaimBtn.hidden = !data.canReclaim;
    el.reclaimBtn.textContent = data.curator ? 'Take over hosting' : 'Resume hosting';
    el.seekReclaim.textContent = `${el.reclaimBtn.textContent} to seek`;
    if (!data.canReclaim && el.reclaimDialog.open && !el.reclaimDialog.dataset.transfer) el.reclaimDialog.close();
    el.hostingHint.textContent = data.identityVerified === undefined
        ? 'Stay in this Activity to keep the screening running.'
        : 'Leaving won’t stop the movie. Choose End screening to stop it for everyone.';
    el.endBtn.hidden = !data.host;
    el.reloadBtn.hidden = !data.host || !Object.hasOwn(data, 'reloadId');
    el.compatSetting.hidden = !supportsWebM();
    el.guestPauseSetting.hidden = !data.host || data.guestPause === undefined;
    el.guestPause.checked = data.guestPause !== false;
    el.playBtn.disabled = tracksBusy || (!data.host && (data.paused ? data.position >= data.duration : data.guestPause === false));
    el.guestPauseLabel.hidden = data.host || data.paused || data.guestPause === false;
    updatePlayIcon(data.paused, data);
    el.previousBtn.hidden = el.nextBtn.hidden = !data.host || !episodeLabel;
    el.previousBtn.disabled = tracksBusy || !data.previous;
    el.nextBtn.disabled = tracksBusy || !data.next;
    el.backBtn.hidden = el.forwardBtn.hidden = !data.host;
    el.backBtn.disabled = el.forwardBtn.disabled = el.seek.disabled = tracksBusy || !data.host;
    el.seekReclaim.hidden = !data.canReclaim;
    el.seek.title = data.host ? 'Seek position' : data.canReclaim ? 'Resume hosting to seek' : 'Only the host can seek';
    el.infoMeta.textContent = meta;
    el.infoOverview.textContent = data.overview || '';
    el.nowPlaying.textContent = episodeLabel ? `${title} \u2014 ${episodeLabel}` : title;

    if (typeof data.viewers === 'number') {
        el.viewers.hidden = false;
        el.viewerCount.textContent = String(data.viewers);
    } else {
        el.viewers.hidden = true;
    }

    el.hostBtn.textContent = !data.hosting && data.position > 0 ? `Host from ${formatTime(data.position)}`
        : data.curator ? 'Start screening' : data.linked ? 'Host with saved account' : 'Host with Jellyfin';
    el.rememberHint.textContent = data.identityVerified ? 'For my Discord account' : 'On this device';
    el.unlinkLobbyBtn.hidden = !data.linked;
    el.unlinkPanelBtn.hidden = !data.linked;

    el.rememberToggle.closest('label').hidden = data.hosting || !Object.hasOwn(data, 'linked');
    el.library.hidden = !data.host || !data.library;
    if (!data.host && libraryOpen) closeLibrary();

    updatePoster(data);
}

// ---------- Quick Connect ----------

let connectPollTimer = null;

// Media Curators host through Patch, so there is no code to approve.
async function takeOverHost(path) {
    try {
        const response = await fetch(path, { method: 'POST' });
        if (!response.ok) throw new Error(`host ${response.status}`);
        await pollState();
    } catch {
        toast('Could not take over hosting. Try again.');
    }
}

async function reclaimHost(transfer = false) {
    if (state?.curator) return takeOverHost(transfer ? '/api/transfer' : '/api/reclaim');
    el.reclaimDialog.dataset.transfer = transfer ? 'yes' : '';
    document.getElementById('reclaim-question').textContent = transfer ? 'Take over hosting' : 'Resume hosting';
    el.reclaimDialog.querySelector('p').textContent = transfer
        ? 'In your Jellyfin account, approve this code under Profile → Quick Connect. Your account needs access to this title.'
        : 'Open Jellyfin with the account that started this screening. Enter this code under Profile → Quick Connect.';
    el.reclaimCode.textContent = '••••••';
    el.reclaimDialog.showModal();
    const life = new AbortController();
    el.reclaimDialog.addEventListener('close', () => life.abort(), { once: true });
    let method = 'POST';
    while (el.reclaimDialog.open && !life.signal.aborted) {
        try {
            const response = await fetch(transfer ? '/api/transfer' : '/api/reclaim', { method, signal: life.signal });
            if (response.status === 410) { method = 'POST'; continue; }
            if (!response.ok) {
                el.reclaimDialog.close();
                toast(transfer ? 'Offer expired or your account can’t play this title.' :
                    response.status === 403 ? 'Use the Jellyfin account that started this screening.' : 'Could not resume hosting. Try again.');
                return;
            }
            const data = await response.json();
            if (life.signal.aborted) return;
            if (data.authenticated) {
                el.reclaimDialog.close();
                await pollState();
                return;
            }
            if (data.code) el.reclaimCode.textContent = data.code;
            method = 'GET';
        } catch {
            if (life.signal.aborted) return;
        }
        await new Promise(resolve => setTimeout(resolve, CONNECT_POLL_MS));
    }
}

async function requestConnectCode() {
    try {
        const response = await fetch('/api/connect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ remember: el.rememberToggle.checked }),
        });
        if (response.status === 403) {
            stopConnectFlow();
            toast('Your account can’t play this title. Another viewer can host.');
            return;
        }
        if (response.status === 410) {
            stopConnectFlow();
            toast('Your saved account expired. Host again to relink.');
            return;
        }
        if (response.status === 409) {
            // Someone else started hosting first.
            stopConnectFlow();
            pollState();
            return;
        }
        if (!response.ok) throw new Error(`connect ${response.status}`);
        const data = await response.json();
        if (data.authenticated) {
            stopConnectFlow();
            pollState();
            return;
        }
        el.connectCode.textContent = data.code;
        el.lobby.hidden = true;
        el.hostLogin.hidden = false;
        connectPollTimer ??= setInterval(pollConnect, CONNECT_POLL_MS);
    } catch {
        stopConnectFlow();
        toast('Could not start hosting. Try again.');
    }
}

async function pollConnect() {
    try {
        const response = await fetch('/api/connect');
        if (response.status === 410) { await requestConnectCode(); return; }
        if (response.status === 403) {
            stopConnectFlow();
            toast('Your account can’t play this title. Another viewer can host.');
            return;
        }
        if (!response.ok) return;
        const { authenticated } = await response.json();
        if (authenticated) {
            stopConnectFlow();
            pollState();
        }
    } catch {
        // Keep waiting; the next tick will retry.
    }
}

async function startConnectFlow() {
    el.hostBtn.disabled = true;
    try {
        // Patch can only recognize a Media Curator by their Discord account. If the
        // launch prompt was missed, ask again before falling back to a Jellyfin code.
        if (inDiscord && state?.identityVerified === false) {
            try { await joinSession(await authorizeDiscord(60000)); }
            catch { /* Declined or unavailable. Jellyfin still works. */ }
        }
        await requestConnectCode();
    } finally {
        el.hostBtn.disabled = false;
    }
}

function stopConnectFlow() {
    clearInterval(connectPollTimer);
    connectPollTimer = null;
    el.lobby.hidden = false;
    el.hostLogin.hidden = true;
    el.connectCode.textContent = '';
}

async function performUnlink() {
    try {
        const response = await fetch('/api/connect', { method: 'DELETE' });
        if (response.status === 204) {
            toast('Jellyfin account unlinked.');
            pollState();
            return;
        }
        throw new Error(`unlink ${response.status}`);
    } catch {
        toast('Could not unlink. Try again.');
    }
}

function requestUnlink() {
    if (state?.host) {
        el.unlinkDialog.returnValue = 'cancel';
        el.unlinkDialog.showModal();
        return;
    }
    performUnlink();
}

// ---------- HLS playback ----------

let hls = null;
const codecs = supportedCodecs(el.video, Hls.isSupported());
let retryCodec = null;
let activeSessionId = null;
let sourceGeneration = 0;
let stopWebM;
let compatible = supportsWebM() && storage.getItem('patch-cinema-webm') === 'true';
let reconnectSince = 0;
let reconnectSource = false;
let seatCheckSince = 0;

function ensureSource(playSessionId) {
    if (activeSessionId === playSessionId) return;
    teardownSource();
    activeSessionId = playSessionId;
    sourceGeneration++;
    const generation = sourceGeneration;
    el.compatibleToggle.checked = compatible;
    if (compatible) {
        stopWebM = playWebM(el.video, playSessionId, state.position, () => {
            if (generation === sourceGeneration) offerCompatibility('Compatibility playback stopped');
        });
        return;
    }
    const src = `/api/video/${playSessionId}/main.m3u8`;
    if (Hls.isSupported()) {
        hls = new Hls({
            lowLatencyMode: false, startPosition: state.position,
            // Spend the MSE buffer on upcoming video, not already played 4K frames.
            backBufferLength: 8, maxBufferLength: HLS_PRELOAD_S, maxMaxBufferLength: HLS_PRELOAD_S,
        });
        hls.on(Hls.Events.ERROR, (_event, data) => {
            if (generation !== sourceGeneration || !data.fatal) return;
            if ([401, 403, 404].includes(data.response?.code)) {
                reconnectSource = true;
                pollState();
                return;
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR || data.details === Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR) {
                offerCompatibility('The stream could not be decoded on this device');
                return;
            }
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) return reconnect();
            streamError('The stream stopped. Try again.');
        });
        hls.loadSource(src);
        hls.attachMedia(el.video);
    } else if (el.video.canPlayType('application/vnd.apple.mpegurl')) {
        el.video.src = src;
    } else {
        offerCompatibility('This device cannot play the standard stream');
    }
}

function retryPlayback() {
    const sid = activeSessionId;
    if (!sid) return;
    activeSessionId = null;
    ensureSource(sid);
    renderTracks(state);
    syncPlayback(state, true);
}

function setCompatibility(value) {
    compatible = value;
    storage.setItem('patch-cinema-webm', String(value));
    retryPlayback();
}

function streamError(message) {
    stopVideo();
    el.errorDetail.textContent = message;
    showScreen('error');
}

function describePlayError(error) {
    switch (error.name) {
        case 'NotSupportedError': return 'this format isn’t supported';
        case 'NotReadableError': return 'the stream could not be decoded';
        default: return 'the device declined to start playback';
    }
}

function offerCompatibility(reason) {
    el.buffering.hidden = true;
    el.autoplayBlock.hidden = true;
    // Some Discord builds advertise HEVC but fail at decoder initialization.
    // Ask for H.264 once, before falling back to software WebM.
    if (!compatible && state?.delivery?.copyVideo && state.delivery.videoCodec?.startsWith('hevc')) {
        if (retryCodec === activeSessionId) return;
        if (codecs.delete(state.delivery.videoCodec)) {
            retryCodec = activeSessionId;
            teardownSource();
            pollState();
            return;
        }
    }
    if (!compatible && supportsWebM()) {
        toast('Switching this device to compatibility mode.');
        setCompatibility(true);
        return;
    }
    el.compatDetail.textContent = `${reason}.`;
    el.compatBtn.textContent = 'Try again';
    el.compatBlock.hidden = false;
}

function teardownSource() {
    sourceGeneration++;
    clearCaptions();
    stopWebM?.();
    stopWebM = null;
    if (hls) { hls.destroy(); hls = null; }
    el.autoplayBlock.hidden = true;
    el.buffering.hidden = true;
    el.compatBlock.hidden = true;
    el.video.removeAttribute('src');
    el.video.load();
}

function stopVideo() {
    if (activeSessionId) for (const feature of features) feature.reset();
    if (activeSessionId) teardownSource();
    activeSessionId = null;
}

// ---------- Sync engine ----------

let appliedRevision = -1;
let userScrubbing = false;

function syncPlayback(data, firstFrame) {
    const changed = firstFrame || data.revision !== appliedRevision;
    appliedRevision = data.revision;

    if (Number.isFinite(data.duration) && data.duration > 0) {
        el.timeDuration.textContent = formatTime(data.duration);
    }

    if (shouldSync(el.video, data, changed, compatible ? WEBM_PRELOAD_S : HLS_PRELOAD_S)) {
        el.video.currentTime = data.position;
    }

    if (data.paused) {
        if (!el.video.paused) el.video.pause();
        el.autoplayBlock.hidden = true;
        updatePlayIcon(true);
    } else if (el.video.paused && el.autoplayBlock.hidden && el.compatBlock.hidden) {
        attemptPlay();
    }
}

async function attemptPlay() {
    const generation = sourceGeneration;
    try {
        await el.video.play();
        if (generation !== sourceGeneration) return;
        el.autoplayBlock.hidden = true;
        el.compatBlock.hidden = true;
        updatePlayIcon(false);
    } catch (error) {
        if (generation !== sourceGeneration) return; // a newer source/session already replaced this one
        if (error.name === 'AbortError') return; // superseded by a pause()/src change; the next sync retries
        if (error.name === 'NotAllowedError') { el.autoplayBlock.hidden = false; return; }
        offerCompatibility(`Playback failed: ${describePlayError(error)}`);
    }
}

function updatePlayIcon(paused, current = state) {
    el.playBtn.querySelector('.icon--play').toggleAttribute('hidden', !paused);
    el.playBtn.querySelector('.icon--pause').toggleAttribute('hidden', paused);
    const label = current?.host ? (paused ? 'Play' : 'Pause') : paused ? 'Play for everyone'
        : current?.guestPause === false ? 'Only the host can pause' : 'Pause for everyone';
    el.playBtn.setAttribute('aria-label', label);
    el.playBtn.title = label;
    el.playBtn.setAttribute('aria-pressed', String(!paused));
}

async function sendControl(action, position, extra) {
    if (!activeSessionId || (!state.host && action !== 'pause' && action !== 'play')) return;
    try {
        const response = await fetch('/api/control', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, position, revision: appliedRevision, playSessionId: activeSessionId, ...extra }),
        });
        if (response.status === 204) {
            joined = false;
            stopVideo();
            showScreen('no-selection');
            return;
        }
        if (response.status === 409) {
            toast('Someone else moved faster \u2014 syncing up');
            await pollState();
            return;
        }
        if (!response.ok) throw new Error(`control ${response.status}`);
        const data = await response.json();
        handleState(data);
    } catch {
        toast('Could not change playback. Try again.');
        await pollState();
    }
}

// ---------- Poll ----------

let pollSyncAt = 0;
let pollRemainingAtSync = 0;
let pollDurationMs = 0;
let pollTickTimer = null;
let pollOptionsKey = null;

async function sendPollAction(action, extra) {
    if (!activeSessionId) return;
    try {
        const response = await fetch('/api/control', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, revision: appliedRevision, playSessionId: activeSessionId, ...extra }),
        });
        if (response.status === 204) {
            joined = false;
            stopVideo();
            showScreen('no-selection');
            return;
        }
        if (response.status === 422) {
            toast('No other playable movies found.');
            await pollState();
            return;
        }
        if (response.status === 409) {
            toast('Someone else moved faster \u2014 syncing up');
            await pollState();
            return;
        }
        if (!response.ok) throw new Error(`control ${response.status}`);
        handleState(await response.json());
    } catch {
        toast('Could not update the vote. Try again.');
        await pollState();
    }
}

function startVote() {
    if (!state?.canVote || state.poll) return;
    sendPollAction('startVote', {});
}

function castVote(itemId) {
    if (!state?.poll || itemId === state.poll.mine) return;
    sendPollAction('vote', { itemId, pollId: state.poll.id });
}

function stopPollTick() {
    clearInterval(pollTickTimer);
    pollTickTimer = null;
}

function tickPollTimer() {
    const elapsed = Date.now() - pollSyncAt;
    const remainingMs = Math.max(0, pollRemainingAtSync - elapsed);
    el.pollTimeLeft.textContent = formatTime(remainingMs / 1000);
    const pct = pollDurationMs ? Math.max(0, Math.min(1, remainingMs / pollDurationMs)) : 0;
    el.pollTimerFill.style.width = `${pct * 100}%`;
}

function renderPollOptions(poll) {
    el.pollOptions.replaceChildren();
    poll.options.forEach((option, index) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'poll-option';
        btn.dataset.itemId = String(option.id);
        btn.setAttribute('aria-pressed', String(option.id === poll.mine));

        const media = document.createElement('span');
        media.className = 'poll-option__media';

        const img = document.createElement('img');
        img.className = 'poll-option__poster';
        img.alt = '';
        img.loading = 'lazy';
        img.addEventListener('error', () => { img.hidden = true; }, { once: true });
        img.src = `/api/poster?itemId=${encodeURIComponent(option.id)}`;

        const key = document.createElement('span');
        key.className = 'poll-option__key';
        key.textContent = String(index + 1);

        media.append(img, key);

        const body = document.createElement('span');
        body.className = 'poll-option__body';
        const title = document.createElement('span');
        title.className = 'poll-option__title';
        title.textContent = [option.title, option.year].filter(Boolean).join(' \u00b7 ');
        const votes = document.createElement('span');
        votes.className = 'poll-option__votes';
        votes.textContent = `${option.votes} vote${option.votes === 1 ? '' : 's'}`;
        body.append(title, votes);

        btn.append(media, body);
        btn.addEventListener('click', () => castVote(option.id));
        el.pollOptions.append(btn);
    });
}

function updatePollOptions(poll) {
    for (const btn of el.pollOptions.children) {
        const option = poll.options.find(o => String(o.id) === btn.dataset.itemId);
        if (!option) continue;
        btn.setAttribute('aria-pressed', String(option.id === poll.mine));
        btn.querySelector('.poll-option__votes').textContent = `${option.votes} vote${option.votes === 1 ? '' : 's'}`;
    }
}

function updateVoteButton(data) {
    el.voteBtn.hidden = Boolean(data.episode || data.poll);
    el.voteBtn.disabled = tracksBusy || !data.canVote;
    el.voteBtn.title = !data.canVote ? 'Voting is unavailable right now'
        : data.upNext ? 'Vote again for the next movie (V)' : 'Start a vote (V)';
    el.voteBtn.setAttribute('aria-label', el.voteBtn.title);
}

function updatePoll(data) {
    const poll = data.poll;
    if (!poll) {
        if (!el.pollOverlay.hidden) {
            el.pollOverlay.hidden = true;
            pollOptionsKey = null;
            stopPollTick();
        }
        return;
    }
    el.pollOverlay.hidden = false;
    const optionsKey = `${poll.id}|${poll.options.map(o => o.id).join(',')}`;
    if (optionsKey !== pollOptionsKey) {
        pollOptionsKey = optionsKey;
        pollDurationMs = poll.remainingMs;
        renderPollOptions(poll);
    } else {
        updatePollOptions(poll);
    }
    el.pollHeading.textContent = 'Vote for the next movie';
    el.pollHint.textContent = poll.atEnd
        ? 'Pick one \u2014 the winner plays next.'
        : 'Pick one \u2014 the winner plays after this movie. You can change your vote until the timer ends.';
    pollSyncAt = Date.now();
    pollRemainingAtSync = poll.remainingMs;
    tickPollTimer();
    if (!pollTickTimer) pollTickTimer = setInterval(tickPollTimer, 250);
}

// ---------- Up next ----------

let lastUpNextId;

function updateUpNext(data) {
    const upNext = data.upNext;
    el.upNext.hidden = !upNext;
    if (!upNext) {
        lastUpNextId = undefined;
        return;
    }
    el.upNextTitle.textContent = [upNext.title, upNext.year].filter(Boolean).join(' \u00b7 ');
    if (upNext.id === lastUpNextId) return;
    lastUpNextId = upNext.id;
    el.upNextPoster.hidden = true;
    const preload = new Image();
    const posterId = upNext.posterId ?? upNext.id;
    preload.onload = () => {
        if (lastUpNextId !== upNext.id) return;
        el.upNextPoster.src = preload.src;
        el.upNextPoster.hidden = false;
    };
    preload.src = `/api/poster?itemId=${encodeURIComponent(posterId)}`;
}

// ---------- Audio & subtitle tracks ----------

let tracks = null;
let tracksSnapshot = null;
let tracksBusy = false;
let captions = null;

function clearCaptions() {
    captions?.remove();
    captions = null;
}

function showCaptions(track) {
    const path = track && `/api/subtitles/${activeSessionId}/${track.index}.vtt`;
    if (captions?.getAttribute('src') === path) return;
    clearCaptions();
    if (!track) return;
    const node = document.createElement('track');
    captions = node;
    node.kind = 'subtitles';
    node.label = track.label;
    node.srclang = track.language || 'und';
    node.src = path;
    node.onerror = () => {
        if (captions !== node) return;
        toast('Couldn’t load these subtitles. Try another track.');
        changeTracks({ subtitleIndex: null });
    };
    el.video.append(node);
    node.track.mode = 'showing';
}

function trackKey(list) {
    return (list || []).map(t => `${t.index}:${t.label}:${t.language}`).join('|');
}

function buildOptions(name, list, offOption) {
    const items = offOption ? [offOption, ...(list || [])] : (list || []);
    return items.map(t => {
        const wrap = document.createElement('label');
        wrap.className = 'tracks-menu__option';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = name;
        input.value = t.index === null ? 'off' : String(t.index);
        input.disabled = tracksBusy;
        const span = document.createElement('span');
        span.textContent = t.label || t.language || `Track ${t.index}`;
        wrap.append(input, span);
        return wrap;
    });
}

function setChecked(container, name, index) {
    const value = index === null || index === undefined ? 'off' : String(index);
    let matched = false;
    for (const input of container.querySelectorAll(`input[name="${name}"]`)) {
        input.checked = input.value === value;
        matched ||= input.checked;
    }
    return matched;
}

function renderTracks(data) {
    const t = data.tracks;
    if (!t) {
        el.tracksBtn.hidden = true;
        closeTracksMenu(false);
        tracks = null;
        tracksSnapshot = null;
        return;
    }
    tracks = t;
    el.tracksBtn.hidden = false;
    const audioKey = trackKey(t.audio);
    const subsKey = trackKey(t.subtitles);
    if (tracksSnapshot?.audioKey !== audioKey) {
        el.tracksAudioOptions.replaceChildren(...buildOptions('track-audio', t.audio, null));
    }
    el.tracksAudioOptions.parentElement.hidden = t.audio.length < 2;
    if (tracksSnapshot?.subsKey !== subsKey) {
        if (t.subtitles.length) {
            el.tracksSubsOptions.replaceChildren(...buildOptions('track-subs', t.subtitles, { index: null, label: 'Off' }));
        } else {
            el.tracksSubsOptions.textContent = 'No subtitles for this title.';
        }
    }
    tracksSnapshot = { audioKey, subsKey, status: tracksSnapshot?.status };
    setChecked(el.tracksAudioOptions, 'track-audio', t.audioIndex);
    setChecked(el.tracksSubsOptions, 'track-subs', t.subtitleIndex);
    el.tracksBtn.classList.toggle('captioned', t.subtitleIndex != null);
    if (t.subtitleStatus === 'preparing' && tracksSnapshot.status !== 'preparing') {
        toast('Preparing subtitles. You can keep watching.');
    }
    if (t.subtitleStatus === 'failed' && tracksSnapshot.status !== 'failed') {
        toast('Jellyfin couldn’t prepare these subtitles. Try another track.');
    }
    tracksSnapshot.status = t.subtitleStatus;
    el.tracksStatus.hidden = !t.subtitleStatus || t.subtitleStatus === 'ready';
    el.tracksStatus.textContent = t.subtitleStatus === 'failed'
        ? 'Couldn’t load subtitles. Choose Off, then retry.' : 'Preparing subtitles… Video will keep playing.';
    showCaptions(t.subtitleStatus === 'ready' && t.subtitles.find(s => s.index === t.subtitleIndex));
}

function setTracksSwitching(active) {
    tracksBusy = active;
    for (const input of el.tracksMenu.querySelectorAll('input')) input.disabled = active;
    if (active) el.tracksStatus.textContent = 'Updating…';
    el.tracksStatus.hidden = !active;
    el.tracksBtn.setAttribute('aria-busy', String(active));
    if (state) {
        updateInfo(state);
        updateVoteButton(state);
    }
}

async function changeTracks(partial) {
    if (tracksBusy || !tracks || !activeSessionId) return;
    const target = { audioIndex: tracks.audioIndex, subtitleIndex: tracks.subtitleIndex, ...partial };
    setTracksSwitching(true);
    try {
        const response = await fetch('/api/tracks', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ playSessionId: activeSessionId, ...target }),
            signal: AbortSignal.timeout(8000),
        });
        if (response.status === 409) {
            toast('Tracks changed elsewhere \u2014 syncing up');
            await pollState();
        } else if (response.status === 400) {
            toast('That audio or subtitle choice isn’t available.');
            if (state) renderTracks(state);
        } else if (response.status === 404 || response.status === 405) {
            toast('This screening does not support track changes.');
        } else if (!response.ok) {
            throw new Error(`tracks ${response.status}`);
        } else {
            handleState(await response.json());
        }
    } catch {
        toast('Could not change audio or subtitles. Try again.');
        await pollState();
    } finally {
        setTracksSwitching(false);
        if (state?.authenticated) renderTracks(state);
    }
}

function closeTracksMenu(restoreFocus) {
    if (el.tracksMenu.hidden) return;
    el.tracksMenu.hidden = true;
    el.tracksBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) el.tracksBtn.focus();
}

function openTracksMenu() {
    if (!tracks) return;
    el.tracksMenu.hidden = false;
    el.tracksBtn.setAttribute('aria-expanded', 'true');
    (el.tracksMenu.querySelector('input:checked:not(:disabled)') ?? el.tracksMenu.querySelector('input:not(:disabled)'))?.focus();
}

function toggleTracksMenu() {
    if (el.tracksMenu.hidden) openTracksMenu(); else closeTracksMenu(false);
}

// ---------- State polling ----------

let state = null;
let polling = false;

function reconnect(rebuild = true) {
    if (!reconnectSince) {
        reconnectSince = Date.now();
        toast('Reconnecting to Patch. Your place is saved.');
    }
    if (Date.now() - reconnectSince > 120000) {
        reconnectSince = 0;
        streamError('Patch is still offline. Try again in a moment.');
        return;
    }
    reconnectSource ||= rebuild;
    if (!activeSessionId) showScreen('loading');
    else if (rebuild || Date.now() - reconnectSince > 4000) {
        // A prolonged outage can exhaust HLS or WebM segment retries. Reopen
        // against the restored clock once, not on every failed state poll.
        reconnectSource = true;
        el.video.pause();
        el.buffering.hidden = false;
    }
}

async function pollState() {
    if (polling) return;
    polling = true;
    const requestedState = state;
    try {
        const response = await getState();
        if (response.status === 429 || response.status >= 500) return reconnect(false);
        if (!response.ok) {
            joined = false;
            stopConnectFlow();
            stopVideo();
            el.viewers.hidden = true;
        }
        if (response.status === 401) {
            if (!inDiscord) showScreen('discord-required');
            else streamError('Patch couldn’t verify this voice session. Try again, or leave the Activity and click Watch Together in the voice chat.');
            return;
        }
        if (response.status === 404) { showScreen('no-selection'); return; }
        if (response.status === 409) {
            session.setItem('patch-cinema-instance', null);
            reconnectSince = 0;
            showScreen('activity-conflict');
            return;
        }
        if (response.status === 403) {
            streamError('Discord denied access to this Activity. Rejoin the voice channel and try again.');
            return;
        }
        if (!response.ok) {
            el.errorDetail.textContent = `Patch's server replied with an error (${response.status}).`;
            showScreen('error');
            return;
        }
        const data = await response.json();
        if (!tracksBusy && requestedState === state) handleState(data);
    } catch {
        reconnect(false);
    } finally {
        polling = false;
    }
}

function handleState(data) {
    // Keep already-authorized buffered frames during a brief participant-count
    // mismatch. The server still checks the seat before serving every segment.
    if (!data.authenticated && data.hosting && activeSessionId) {
        seatCheckSince ||= Date.now();
        if (Date.now() - seatCheckSince < 32000) return;
    }
    seatCheckSince = 0;
    if (data.reloadId && activeSessionId && data.reloadId !== state?.reloadId && data.playSessionId === activeSessionId) {
        location.reload();
        return;
    }
    reconnectSince = 0;
    if (reconnectSource) {
        reconnectSource = false;
        stopVideo();
    }
    const firstFrame = (data.playSessionId ?? null) !== activeSessionId;
    if (!firstFrame && data.authenticated && data.revision < appliedRevision) return;
    if (firstFrame || state?.title !== data.title || state?.episode !== data.episode ||
        state?.viewers !== data.viewers || state?.paused !== data.paused || state?.host !== data.host ||
        state?.linked !== data.linked || state?.hostAway !== data.hostAway ||
        state?.guestPause !== data.guestPause || state?.resumeAt !== data.resumeAt || state?.canReclaim !== data.canReclaim ||
        state?.identityVerified !== data.identityVerified || state?.curator !== data.curator) updateInfo(data);
    updateActions(data);
    if (el.pauseDialog.open && (firstFrame || data.paused || data.host || data.guestPause === false ||
        data.revision !== state?.revision)) el.pauseDialog.close('cancel');
    if (firstFrame || data.poll) userScrubbing = false;
    state = data;

    if (!data.authenticated) {
        updatePoll({ poll: null });
        stopVideo();
        showScreen('connect');
        if (data.hosting) stopConnectFlow();
        el.hostBtn.hidden = data.hosting;
        el.waitMessage.textContent = data.hosting
            ? 'Checking your place in the Activity. Stay in voice and Patch will join you automatically.'
            : data.curator ? 'You’re a Media Curator. Start whenever you’re ready, no Jellyfin account needed.'
                : 'Waiting for a host. You’ll join automatically, no Jellyfin account needed.';
        return;
    }

    stopConnectFlow();

    if (!data.playSessionId) {
        stopVideo();
        updatePoll({ poll: null });
        showScreen('no-selection');
        return;
    }

    showScreen('player');
    if (firstFrame) revealControls();
    ensureSource(data.playSessionId);
    if (firstFrame || tracks?.subtitleIndex !== data.tracks?.subtitleIndex ||
        tracks?.subtitleStatus !== data.tracks?.subtitleStatus || tracks?.audioIndex !== data.tracks?.audioIndex) {
        renderTracks(data);
    }
    updateVoteButton(data);
    updateUpNext(data);
    updatePoll(data);
    if (activeSessionId && !userScrubbing) syncPlayback(data, firstFrame);
    for (const feature of features) feature.update(data);
}

// ---------- Library browser ----------

let libraryOpen = false;
let libraryType = 'movie';
let librarySeries = null;
let libraryOffset = 0;
let libraryQuery = '';
let libraryItems = [];
let libraryMore = false;
let libraryBusy = false;
let libraryToken = 0;
let pendingSwitch = null;
let searchDebounce;

function closeLibrary() {
    libraryOpen = false;
    el.libraryPanel.hidden = true;
    el.libraryToggle.setAttribute('aria-expanded', 'false');
    el.libraryToggle.textContent = 'Browse library';
    cancelSwitch();
}

function toggleLibrary() {
    if (libraryOpen) { closeLibrary(); return; }
    libraryOpen = true;
    el.libraryPanel.hidden = false;
    el.libraryToggle.setAttribute('aria-expanded', 'true');
    el.libraryToggle.textContent = 'Hide library';
    if (!libraryItems.length) loadLibrary(true);
}

function setLibraryType(type) {
    if (libraryType === type && !librarySeries) return;
    libraryType = type;
    librarySeries = null;
    libraryQuery = '';
    el.librarySearch.value = '';
    el.libraryBack.hidden = true;
    el.libraryTabMovie.setAttribute('aria-pressed', String(type === 'movie'));
    el.libraryTabTv.setAttribute('aria-pressed', String(type === 'tv'));
    loadLibrary(true);
}

function enterSeries(item) {
    librarySeries = item;
    libraryType = 'episodes';
    el.libraryBack.hidden = false;
    loadLibrary(true);
}

function exitSeries() {
    librarySeries = null;
    libraryType = 'tv';
    el.libraryBack.hidden = true;
    loadLibrary(true);
}

async function loadLibrary(reset) {
    const token = ++libraryToken;
    if (reset) { libraryOffset = 0; libraryItems = []; }
    libraryBusy = true;
    renderLibraryList();
    try {
        const query = new URLSearchParams({ type: libraryType, offset: String(libraryOffset) });
        if (libraryQuery) query.set('q', libraryQuery);
        if (libraryType === 'episodes' && librarySeries) query.set('series', librarySeries.id);
        const response = await fetch(`/api/library?${query}`);
        if (token !== libraryToken) return;
        if (!response.ok) throw new Error(`library ${response.status}`);
        const data = await response.json();
        if (token !== libraryToken) return;
        libraryItems = reset ? data.items : libraryItems.concat(data.items);
        libraryMore = Boolean(data.more);
        libraryOffset += data.items.length;
    } catch {
        if (token !== libraryToken) return;
        toast('Could not load the library. Try again.');
    } finally {
        if (token === libraryToken) { libraryBusy = false; renderLibraryList(); }
    }
}

function renderLibraryList() {
    el.libraryList.replaceChildren();
    for (const item of libraryItems) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'library__item';
        btn.textContent = [item.title, item.year, item.episode].filter(Boolean).join(' \u00b7 ');
        btn.addEventListener('click', () => {
            if (libraryType === 'tv') enterSeries(item); else confirmSwitch(item);
        });
        li.append(btn);
        el.libraryList.append(li);
    }
    el.libraryEmpty.hidden = libraryBusy || libraryItems.length > 0;
    el.libraryMore.hidden = libraryBusy || !libraryMore;
}

function confirmSwitch(item) {
    pendingSwitch = item;
    el.libraryConfirmText.textContent = `Switch to ${[item.title, item.year].filter(Boolean).join(' ')}? This replaces the screening for everyone.`;
    el.libraryConfirm.hidden = false;
}

function cancelSwitch() {
    pendingSwitch = null;
    el.libraryConfirm.hidden = true;
}

async function commitSwitch() {
    if (!pendingSwitch || !activeSessionId) return;
    const item = pendingSwitch;
    el.libraryConfirm.hidden = true;
    pendingSwitch = null;
    try {
        const response = await fetch('/api/control', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'switch', itemId: item.id, revision: appliedRevision, playSessionId: activeSessionId }),
        });
        if (response.status === 409) {
            toast('Someone else moved faster \u2014 syncing up');
            await pollState();
            return;
        }
        if (!response.ok) throw new Error(`switch ${response.status}`);
        handleState(await response.json());
        closeLibrary();
    } catch {
        toast('Could not switch the screening. Try again.');
        await pollState();
    }
}

// ---------- Controls ----------

function updateFullscreen() {
    const expanded = document.fullscreenElement === el.videoWrap || el.videoWrap.classList.contains('expanded');
    el.fullscreenBtn.setAttribute('aria-pressed', String(expanded));
    el.fullscreenBtn.title = expanded ? 'Exit fullscreen (F)' : 'Fullscreen (F)';
    el.fullscreenBtn.setAttribute('aria-label', expanded ? 'Exit fullscreen' : 'Fullscreen');
}

async function exitPlayerFullscreen() {
    el.videoWrap.classList.remove('expanded');
    if (document.fullscreenElement === el.videoWrap) {
        try {
            await document.exitFullscreen();
        } catch {
            if (document.fullscreenElement === el.videoWrap) toast('Press Escape to exit fullscreen.');
        }
    }
    updateFullscreen();
}

async function toggleFullscreen() {
    if (document.fullscreenElement === el.videoWrap || el.videoWrap.classList.contains('expanded')) {
        return exitPlayerFullscreen();
    }
    // Discord controls the iframe's fullscreen permission. If unavailable or
    // denied, fill the Activity viewport without changing the sidebar preference.
    if (document.fullscreenEnabled && el.videoWrap.requestFullscreen) {
        try {
            await el.videoWrap.requestFullscreen();
            if (currentScreen !== 'player') await exitPlayerFullscreen();
            return;
        } catch {
            if (currentScreen !== 'player') return;
        }
    }
    toast('Discord limits fullscreen to the Activity pane here.');
    el.videoWrap.classList.add('expanded');
    updateFullscreen();
}

let controlsTimer;
function hideControls() {
    el.videoWrap.classList.add('idle');
}

function revealControls() {
    el.videoWrap.classList.remove('idle');
    clearTimeout(controlsTimer);
    controlsTimer = setTimeout(hideControls, 2500);
}

function seekTo(seconds) {
    if (!state?.host || state.poll || tracksBusy) return;
    const position = Math.max(0, Math.min(seconds, state.duration || el.video.duration || 0));
    sendControl('seek', position);
    if (el.video.readyState >= 1) el.video.currentTime = position;
}

function bindControls() {
    el.hostBtn.addEventListener('click', startConnectFlow);
    el.reclaimBtn.addEventListener('click', () => reclaimHost());
    el.seekReclaim.addEventListener('click', () => reclaimHost());
    el.seek.parentElement.addEventListener('click', event => {
        if (!el.seek.disabled || tracksBusy || event.target === el.seekReclaim) return;
        if (state?.canReclaim) reclaimHost();
        else toast('Only the host can seek.');
    });
    el.resumeBtn.addEventListener('click', () => {
        if (state?.host && state.paused && state.resumeAt) sendControl('play', state.resumeAt);
    });
    el.cancelHost.addEventListener('click', stopConnectFlow);
    el.unlinkLobbyBtn.addEventListener('click', requestUnlink);
    el.unlinkPanelBtn.addEventListener('click', requestUnlink);
    el.unlinkDialog.addEventListener('close', () => {
        if (el.unlinkDialog.returnValue === 'unlink') performUnlink();
    });
    el.previousBtn.addEventListener('click', () => sendControl('previous'));
    el.nextBtn.addEventListener('click', () => sendControl('next'));
    el.reloadBtn.addEventListener('click', () => {
        el.reloadDialog.returnValue = 'cancel';
        el.reloadDialog.showModal();
    });
    el.reloadDialog.addEventListener('close', () => {
        if (el.reloadDialog.returnValue === 'reload') sendControl('reload');
    });
    el.endBtn.addEventListener('click', () => {
        el.endDialog.returnValue = 'cancel';
        el.endDialog.showModal();
    });
    el.endDialog.addEventListener('close', () => {
        if (el.endDialog.returnValue === 'end') sendControl('end');
    });
    el.voteBtn.addEventListener('click', startVote);

    function setDetails(visible) {
        el.panel.hidden = !visible;
        el.detailsBtn.setAttribute('aria-expanded', String(visible));
        el.detailsBtn.title = visible ? 'Hide details' : 'Show details';
        el.detailsBtn.setAttribute('aria-label', el.detailsBtn.title);
    }
    const saved = storage.getItem('patch-cinema-details');
    setDetails(saved === null ? !matchMedia('(max-height: 470px)').matches : saved === 'true');
    el.detailsBtn.addEventListener('click', () => {
        setDetails(el.panel.hidden);
        storage.setItem('patch-cinema-details', String(!el.panel.hidden));
    });
    el.guestPause.addEventListener('change', async () => {
        el.guestPause.disabled = true;
        await sendControl('guestPause', undefined, { allow: el.guestPause.checked });
        el.guestPause.checked = state?.guestPause !== false;
        el.guestPause.disabled = false;
    });
    el.pauseDialog.addEventListener('close', () => {
        if (el.pauseDialog.returnValue === 'pause' && !state?.host && !state?.paused && activeSessionId) {
            sendControl('pause', undefined, { confirmed: true });
        }
    });
    el.playBtn.addEventListener('click', () => {
        if (state.poll) return;
        if (state.paused) {
            attemptPlay();
            sendControl('play', state.host ? (el.video.ended || state.position >= state.duration ? 0 : el.video.currentTime) : undefined);
        } else if (!state.host) {
            el.pauseDialog.returnValue = 'cancel';
            el.pauseDialog.showModal();
        } else {
            el.video.pause();
            updatePlayIcon(true);
            sendControl('pause', el.video.currentTime);
        }
    });

    el.autoplayBtn.addEventListener('click', attemptPlay);
    el.compatBtn.addEventListener('click', retryPlayback);

    el.video.addEventListener('loadedmetadata', () => {
        if (activeSessionId && !userScrubbing) syncPlayback(state, true);
    });
    el.video.addEventListener('error', () => {
        if (!activeSessionId || !el.video.error || reconnectSource) return;
        const error = el.video.error;
        if (error && (error.code === MediaError.MEDIA_ERR_DECODE || error.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED)) {
            offerCompatibility('This device could not play the stream');
        } else {
            reconnect();
        }
    });
    el.video.addEventListener('waiting', () => { el.buffering.hidden = false; });
    el.video.addEventListener('playing', () => { el.buffering.hidden = true; });
    el.video.addEventListener('canplay', () => { el.buffering.hidden = true; });

    el.video.addEventListener('timeupdate', () => {
        if (userScrubbing) return;
        const duration = state?.duration || el.video.duration || 0;
        if (duration > 0) {
            el.seek.value = String(Math.round((el.video.currentTime / duration) * SEEK_SCALE));
        }
        el.timeCurrent.textContent = formatTime(el.video.currentTime);
    });

    el.seek.addEventListener('input', () => {
        userScrubbing = true;
        const duration = state?.duration || el.video.duration || 0;
        const position = (Number(el.seek.value) / SEEK_SCALE) * duration;
        el.timeCurrent.textContent = formatTime(position);
    });

    function skip(seconds) {
        const current = el.video.readyState >= 1 ? el.video.currentTime : state.position;
        seekTo(current + seconds);
    }
    el.backBtn.addEventListener('click', () => skip(-10));
    el.forwardBtn.addEventListener('click', () => skip(10));
    el.seek.addEventListener('change', () => {
        userScrubbing = false;
        seekTo((Number(el.seek.value) / SEEK_SCALE) * (state.duration || el.video.duration || 0));
    });
    const cancelScrub = () => { userScrubbing = false; };
    el.seek.addEventListener('pointercancel', cancelScrub);
    el.seek.addEventListener('blur', cancelScrub);
    window.addEventListener('blur', cancelScrub);

    const savedVolume = Number(storage.getItem('patch-cinema-volume') ?? 1);
    if (Number.isFinite(savedVolume) && savedVolume >= 0 && savedVolume <= 1) {
        el.video.volume = savedVolume;
        el.volume.value = String(savedVolume);
        updateMuteIcon();
    }

    el.volume.addEventListener('input', () => {
        const value = Number(el.volume.value);
        el.video.volume = value;
        el.video.muted = value === 0;
        storage.setItem('patch-cinema-volume', String(value));
        updateMuteIcon();
    });

    el.muteBtn.addEventListener('click', () => {
        if (el.video.volume === 0) {
            el.volume.value = '1';
            el.volume.dispatchEvent(new Event('input'));
        } else el.video.muted = !el.video.muted;
        updateMuteIcon();
    });

    function updateMuteIcon() {
        const muted = el.video.muted || el.video.volume === 0;
        el.muteBtn.querySelector('.icon--vol').toggleAttribute('hidden', muted);
        el.muteBtn.querySelector('.icon--muted').toggleAttribute('hidden', !muted);
        el.muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    }

    el.tracksBtn.addEventListener('click', toggleTracksMenu);
    el.videoWrap.addEventListener('pointerenter', revealControls);
    el.videoWrap.addEventListener('pointermove', revealControls);
    el.videoWrap.addEventListener('pointerdown', revealControls);
    el.videoWrap.addEventListener('pointerleave', event => {
        // Touch also fires pointerleave on finger-up. Keep the controls tappable.
        if (event.pointerType !== 'mouse') return;
        clearTimeout(controlsTimer);
        hideControls();
    });
    el.videoWrap.addEventListener('focusin', revealControls);
    el.videoWrap.addEventListener('keydown', revealControls);
    el.tracksAudioOptions.addEventListener('change', (event) => {
        if (event.target.name !== 'track-audio') return;
        changeTracks({ audioIndex: Number(event.target.value) });
    });
    el.tracksSubsOptions.addEventListener('change', (event) => {
        if (event.target.name !== 'track-subs') return;
        const subtitleIndex = event.target.value === 'off' ? null : Number(event.target.value);
        preferences.rememberSubtitle(subtitleIndex);
        changeTracks({ subtitleIndex });
    });
    el.compatibleToggle.addEventListener('change', () => {
        setCompatibility(el.compatibleToggle.checked);
    });
    document.addEventListener('click', (event) => {
        if (el.tracksMenu.hidden) return;
        if (el.tracksMenu.contains(event.target) || el.tracksBtn.contains(event.target)) return;
        closeTracksMenu(false);
    });

    el.libraryToggle.addEventListener('click', toggleLibrary);
    el.libraryTabMovie.addEventListener('click', () => setLibraryType('movie'));
    el.libraryTabTv.addEventListener('click', () => setLibraryType('tv'));
    el.libraryBack.addEventListener('click', exitSeries);
    el.libraryMore.addEventListener('click', () => loadLibrary(false));
    el.librarySearch.addEventListener('input', () => {
        clearTimeout(searchDebounce);
        searchDebounce = setTimeout(() => {
            libraryQuery = el.librarySearch.value.trim();
            loadLibrary(true);
        }, LIBRARY_DEBOUNCE_MS);
    });
    el.libraryConfirmCancel.addEventListener('click', cancelSwitch);
    el.libraryConfirmSwitch.addEventListener('click', commitSwitch);

    el.fullscreenBtn.addEventListener('click', toggleFullscreen);
    el.video.addEventListener('dblclick', toggleFullscreen);
    document.addEventListener('fullscreenchange', updateFullscreen);
    updateFullscreen();

    document.addEventListener('keydown', (event) => {
        if (currentScreen !== 'player' || document.querySelector('dialog[open]') || event.defaultPrevented ||
            event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
        if (event.key === 'Escape' && !el.tracksMenu.hidden) {
            event.preventDefault();
            closeTracksMenu(true);
            return;
        }
        if (event.key === 'Escape' && el.videoWrap.classList.contains('expanded')) {
            event.preventDefault();
            exitPlayerFullscreen();
            return;
        }
        if (event.target.closest('input, select, textarea, [contenteditable]')) return;
        if (event.key.toLowerCase() === 'f' && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            if (!event.repeat) toggleFullscreen();
            return;
        }
        if (event.key === ' ' && event.target.closest('button, summary')) return;
        if (state?.poll && ['1', '2', '3'].includes(event.key)) {
            event.preventDefault();
            const option = state.poll.options[Number(event.key) - 1];
            if (option) castVote(option.id);
            return;
        }
        if (event.key.toLowerCase() === 'v' && !event.ctrlKey && !event.metaKey && !event.altKey) {
            if (!event.repeat && state?.canVote && !state.poll) {
                event.preventDefault();
                startVote();
            }
            return;
        }
        if (state?.poll && [' ', 'k', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        if (!state.host && ['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        switch (event.key) {
            case ' ':
            case 'k':
                event.preventDefault();
                if (!event.repeat) el.playBtn.click();
                break;
            case 'ArrowLeft':
                event.preventDefault();
                el.backBtn.click();
                break;
            case 'ArrowRight':
                event.preventDefault();
                el.forwardBtn.click();
                break;
            case 'ArrowUp':
                event.preventDefault();
                el.volume.value = String(Math.min(1, Number(el.volume.value) + 0.05));
                el.volume.dispatchEvent(new Event('input'));
                break;
            case 'ArrowDown':
                event.preventDefault();
                el.volume.value = String(Math.max(0, Number(el.volume.value) - 0.05));
                el.volume.dispatchEvent(new Event('input'));
                break;
            case 'm':
                el.muteBtn.click();
                break;
            default:
                break;
        }
    });

    el.retryBtn.addEventListener('click', () => pollState());

    // Native media events never trigger network calls on their own; only the
    // explicit handlers above do, so applying remote state can never loop back.
}

async function featureRequest(action, extra = {}) {
    if (!activeSessionId) throw new Error('Not in a screening');
    const response = await fetch('/api/feature', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...extra, action, revision: appliedRevision, playSessionId: activeSessionId }),
        signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
        if (response.status === 409) await pollState();
        throw new Error(`Room action failed (${response.status})`);
    }
    const data = await response.json();
    handleState(data);
    return data;
}

function openPanel(panel) {
    if (el.panel.hidden) el.detailsBtn.click();
    const section = panel.closest('details');
    section.open = true;
    section.querySelector('summary').focus();
    section.scrollIntoView({ block: 'nearest' });
}

function context(name) {
    return {
        el, panel: document.getElementById(`${name}-panel`), overlay: document.getElementById(`${name}-overlay`),
        storage, getState: () => state, isCompatible: () => compatible,
        acceptHost: () => reclaimHost(true), openPanel, request: featureRequest,
        sendControl, toast, seekTo, changeTracks, pollState, formatTime,
    };
}

const streaming = createStreaming(context('streaming'));
const preferences = createPreferences(context('preferences'));
const features = [streaming, preferences, createAudience(context('audience')), createParty(context('party')),
    createEpisodes(context('episodes'))];

// ---------- Boot ----------

async function main() {
    bindControls();
    showScreen('loading');
    await pollState();
    setInterval(() => {
        if (reconnectSince || ['connect', 'player', 'no-selection', 'activity-conflict'].includes(currentScreen)) pollState();
    }, STATE_POLL_MS);
}

main();
