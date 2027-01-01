const { createPublicKey, randomBytes, verify } = require('node:crypto');
const { createServer } = require('node:http');
const { pipeline } = require('node:stream/promises');
const { rmSync } = require('node:fs');
const { stream, streamProfile } = require('./video.cjs');
const { createAudience } = require('./audience.cjs');
const { createParty, episodeLabel } = require('./party.cjs');
const { createEpisodes } = require('./episodes.cjs');
const { createMetrics } = require('./metrics.cjs');
const { preflight } = require('./preflight.cjs');
const recovery = require('./recovery.cjs');
const { createYouTube } = require('./youtube.cjs');
const vote = require('./vote.cjs');

const server = process.env.JELLYFIN_URL || 'http://jellyfin.media.svc.cluster.local:8096';
const socket = process.env.CINEMA_SOCKET || '/run/patch/cinema.sock';
const stateDir = process.env.CINEMA_STATE_DIR;
const stateKey = recovery.loadKey();
if (!stateKey || !stateDir) throw new Error('Missing Cinema checkpoint configuration');
const publicKey = createPublicKey({ format: 'jwk', key: {
    kty: 'OKP', crv: 'Ed25519', x: Buffer.from(process.env.DISCORD_PUBLIC_KEY, 'hex').toString('base64url'),
} });
const rooms = new Map();
const youtube = createYouTube({ changed: scheduleSave });
const id = () => randomBytes(16).toString('hex');
const snowflake = value => typeof value === 'string' && /^\d{1,20}$/.test(value);
const clientId = '1585017970571354174';
const clientSecret = process.env.DISCORD_CLIENT_SECRET;
// Patch's restricted Jellyfin user (never an admin or API key) hosts for Media Curators.
const patchLogin = { Username: process.env.JELLYFIN_USER, Pw: process.env.JELLYFIN_PASSWORD };
delete process.env.JELLYFIN_PASSWORD;
if (!patchLogin.Username || !patchLogin.Pw) throw new Error('Missing Cinema Jellyfin login');
// Change this when a deployed Activity can no longer use the media routes.
// An already open iframe must reload once, not keep retrying obsolete URLs.
const playbackProtocol = 'single-playlist';
const emptyGrace = 30000;
const resumeWindow = 6 * 60 * 60 * 1000;
const active = viewer => viewer.playSessionId && Date.now() - viewer.seen < emptyGrace;
function present(room, viewer) {
    if (room.restoring || !active(viewer)) return false;
    if (snowflake(viewer.key)) return room.activity.members.has(viewer.key);
    // A departed anonymous host must free their seat before the 12s roster
    // reconciliation can displace a guest. The room itself keeps its 30s grace.
    return viewer !== room.host || Date.now() - viewer.seen < 10000;
}

const audience = createAudience({ id, position, present, recordAction, report });
const party = createParty({ id, position, present, recordAction, report, jelly, runVoteTask, switchTitle, verifiedItem });
const metrics = createMetrics({ present, position, getRooms: () => rooms });
const playback = createEpisodes({ id, position, present, recordAction, jelly, adjacent, changeEpisode, runVoteTask, mediaTracks });

// Discord signs the decoded proxy payload, not the query parameters or the request body.
function identity(headers) {
    const payload = Buffer.from(headers['x-discord-proxy-payload'] || '', 'base64');
    const signature = Buffer.from(headers['x-signature-ed25519'] || '', 'base64');
    if (signature.length !== 64 || !verify(null, payload, publicKey, signature)) return;
    const data = JSON.parse(payload);
    const now = Date.now() / 1000;
    if (data.application_id !== clientId || !snowflake(data.user_id) ||
        !snowflake(data.guild_id) || !snowflake(data.channel_id) || !Number.isInteger(data.created_at) ||
        String(data.created_at) !== headers['x-signature-timestamp'] || data.created_at > now + 30 ||
        !Number.isInteger(data.expires_at) || data.expires_at <= now) return;
    return data;
}

// The roster proves membership, not which request belongs to which person.
async function verifyActivity(room, instanceId) {
    // Discord may issue a new instance ID while the old Activity is still in
    // its empty-room grace period. Never transfer its host or seats to the new one.
    if (room.host && room.host.instanceId !== instanceId) {
        if (expireScreening(room)) return 404;
        if (room.host) return 409;
    }
    const now = Date.now();
    if (room.activity?.id === instanceId && room.activity.until > now) return room.activity.status;
    if (room.checking) return room.checking.id === instanceId ? room.checking.result : 429;
    if (room.nextCheck > now) return 429;
    room.nextCheck = now + 2000;
    const result = fetch(`http://127.0.0.1:8096/activity/${instanceId}`, {
        signal: AbortSignal.timeout(5000), redirect: 'error',
    }).then(async response => {
        if (response.status === 200) {
            const roster = await response.json();
            const members = new Map(roster);
            if (!members.size) return 401;
            const avatars = new Map(roster.map(([key, , src]) => [key, src]));
            const curators = new Set(roster.filter(entry => entry[3]).map(([key]) => key));
            const activity = { id: instanceId, until: Date.now() + 5000, status: 204, members, avatars, curators };
            const previous = room.activity;
            room.activity = activity;
            if (room.host?.instanceId === instanceId) {
                // Discord's count can shrink before a departing tab stops polling. Never
                // evict by insertion order or give a new arrival an occupied seat.
                const seats = members.size - Number(Boolean(present(room, room.host)));
                const guests = [...room.viewers.values()].filter(v =>
                    v !== room.host && v.instanceId === instanceId && present(room, v));
                if (guests.length > seats) {
                    activity.shrunkAt = previous?.shrunkAt ?? Date.now();
                    if (Date.now() - activity.shrunkAt >= 12000) {
                        guests.sort((a, b) => Number(snowflake(b.key)) - Number(snowflake(a.key)) || b.seen - a.seen);
                        for (const stale of guests.slice(seats)) stale.playSessionId = null;
                    }
                }
            }
            return 204;
        }
        return response.status === 404 ? 401 : 503;
    }).finally(() => { room.checking = null; });
    room.checking = { id: instanceId, result };
    return result;
}

function browserSession(req) {
    const cookie = req.headers.cookie?.match(/(?:^|;\s*)__Secure-patch=(\d{1,20}):(\d{1,20}):([a-f0-9]{32})(?:;|$)/);
    if (!cookie) return;
    const [, guild_id, channel_id, ticket] = cookie;
    const room = rooms.get(`${guild_id}:${channel_id}`);
    if (!room) return;
    for (const viewer of room.viewers.values()) {
        if (viewer.ticket === ticket) return { guild_id, channel_id, user_id: viewer.key, instanceId: viewer.instanceId };
    }
}

// The embedded SDK returns a single-use code. Exchange it server-side and discard
// the access token immediately; the only identity we retain is the Discord ID.
async function identify(code) {
    const token = await fetch('https://discord.com/api/v10/oauth2/token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret,
            grant_type: 'authorization_code', code }),
    });
    if (!token.ok) return;
    const { access_token } = await token.json();
    if (!access_token) return;
    const user = await fetch('https://discord.com/api/v10/users/@me', {
        headers: { Authorization: `Bearer ${access_token}` }, redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!user.ok) return;
    const { id } = await user.json();
    if (snowflake(id)) return id;
}

async function joinActivity(req, res, signed) {
    const { instanceId, code } = await json(req);
    const match = typeof instanceId === 'string' && /^i-\d{1,20}-gc-(\d{1,20})-(\d{1,20})$/.exec(instanceId);
    if (!match) return reply(res, 401);
    const [, guild, channel] = match;
    if (signed && (signed.guild_id !== guild || signed.channel_id !== channel)) return reply(res, 401);
    const room = rooms.get(`${guild}:${channel}`);
    if (!room) return reply(res, 404);
    const status = await verifyActivity(room, instanceId);
    if (status !== 204) return reply(res, status);
    let key = signed?.user_id;
    if (!key && clientSecret) {
        if (code === undefined) return reply(res, 200, { identify: true });
        if (typeof code === 'string' && code) {
            key = await identify(code);
            if (!key) return reply(res, 401);
        }
    }
    // Discord identification can outlive a switch to a different Activity.
    if (room.activity?.id !== instanceId || (room.host && room.host.instanceId !== instanceId)) return reply(res, 409);
    // Discord can lag the phone's launch by a few seconds. A missing account
    // cannot take a seat until the roster actually includes it.
    if (key && !room.activity.members.has(key)) return reply(res, 429);
    if (rooms.get(`${guild}:${channel}`) !== room || expireScreening(room)) return reply(res, 404);
    if (!key) {
        const previous = browserSession(req);
        key = previous?.instanceId === instanceId && !snowflake(previous.user_id) ? previous.user_id : id();
    }
    let viewer = room.viewers.get(key);
    if (viewer?.instanceId !== instanceId) {
        viewer = { key, instanceId, deviceId: id(), seen: Date.now() };
        room.viewers.set(key, viewer);
    }
    if (!signed) {
        viewer.ticket ??= id();
        res.setHeader('Set-Cookie', `__Secure-patch=${guild}:${channel}:${viewer.ticket}; Path=/api; HttpOnly; Secure; SameSite=None; Partitioned`);
    }
    reply(res, 204);
}

function reply(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
}

async function json(req) {
    if (req.headers['content-type'] !== 'application/json') return {};
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 8192) return {};
    }
    try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function listen(handler, address) {
    createServer((req, res) => {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        handler(req, res).catch(error => {
            if (res.destroyed) return;
            console.warn('Cinema request failed:', error.name, error.status || '');
            if (res.headersSent) res.destroy();
            else reply(res, 502);
        }).finally(() => {
            if (req.url.startsWith('/api/state') || req.url === '/api/control' || req.url === '/api/connect' || req.url === '/api/reclaim' ||
                req.url === '/api/session' || req.url === '/api/feature' || req.url === '/api/transfer' || req.url === '/rooms') scheduleSave();
        });
    }).listen(address);
}

function jelly(path, auth, method = 'GET', body) {
    return metrics.timeRequest('jellyfin-api', () => fetch(server + path, {
        method, headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(8000),
    }));
}

// Jellyfin's dashboard reads NowPlayingItem, not transcode jobs. The audience
// shares one host session: report one screening, not one watch per guest.
function report(room, event) {
    const host = room.host;
    const seconds = position(room);
    if (!host || room.restoring || !host.playSessionId) return;
    if (event === 'Stopped' && !room.reporting) return;
    const suffix = event ? `/${event}` : '';
    const profile = room.tracks && streamProfile(room.tracks, host);
    const body = { ItemId: room.selection.itemId, MediaSourceId: room.selection.itemId,
        PlaySessionId: host.playSessionId, PositionTicks: Math.round(seconds * 10000000),
        IsPaused: room.paused, CanSeek: true, PlayMethod: profile?.copyVideo && profile.copyAudio ? 'DirectStream' : 'Transcode' };
    const auth = host.auth;
    room.reporting = event !== 'Stopped';
    room.reportAt = Date.now();
    host.reports = (host.reports ?? Promise.resolve()).then(async () => {
        const response = await jelly(`/Sessions/Playing${suffix}`, auth, 'POST', body);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
    }).catch(error => {
        if (room.host === host && host.playSessionId === body.PlaySessionId && !event) room.reporting = false;
        console.warn('Cinema playback report failed:', error.name, error.message);
    });
}

function logout(viewer) {
    const auth = viewer.auth;
    if (auth) Promise.resolve(viewer.reports).then(() => jelly('/Sessions/Logout', auth, 'POST'))
        .catch(() => console.warn('Cinema logout failed'));
    viewer.auth = null;
}

// Keep paths and the host's language preferences out of room state.
function mediaTracks(item) {
    const audio = [], subtitles = [], audioCodecs = new Map();
    for (const s of item.MediaStreams ?? []) {
        if (!Number.isInteger(s.Index) || s.Index < 0) continue;
        const track = { index: s.Index, language: s.Language, label: s.DisplayTitle || s.Language || `Track ${s.Index}` };
        if (s.Type === 'Audio') {
            audio.push(track);
            audioCodecs.set(s.Index, s.Codec?.toLowerCase());
        }
        if (s.Type === 'Subtitle') subtitles.push({ ...track, text: !!s.IsTextSubtitleStream, external: !!s.IsExternal });
    }
    const preferred = item.MediaStreams?.find(s => s.Type === 'Audio' && s.IsDefault);
    const video = item.MediaStreams?.find(s => s.Type === 'Video' && !s.IsAttachedPic);
    const codec = video?.Codec?.toLowerCase();
    const tenBit = video?.BitDepth > 8 || /10/.test(video?.Profile);
    const videoCodec = tenBit && (codec === 'hevc' || codec === 'h264') ? `${codec}10` : codec;
    return { audio, subtitles, videoCodec, audioCodecs, defaultAudio: preferred?.Index ?? audio[0]?.index ?? null,
        extraction: new Map(), encodings: new Map() };
}

function encodingKey({ audioIndex, subtitleIndex, copyVideo, copyAudio }) {
    return `${audioIndex}:${subtitleIndex}:${copyVideo}:${copyAudio}`;
}

// One Jellyfin HLS job per rendition, not per Discord seat. Use separate upstream
// IDs: knowing a shared manifest must never grant another viewer's browser session.
function rendition(room, viewer) {
    const { encodings } = room.tracks;
    const profile = streamProfile(room.tracks, viewer);
    const key = encodingKey(profile);
    if (!encodings.has(key)) encodings.set(key, { ...profile, deviceId: id(), playSessionId: id() });
    return encodings.get(key);
}

function subtitlePath(itemId, index) {
    return `/Videos/${itemId}/${itemId}/Subtitles/${index}/Stream.vtt`;
}

// Jellyfin scans the entire file before it can serve embedded text, even for
// burn-in. Warm its extraction cache outside the video path, once per track.
// The map belongs to this selection; late completions can't touch a new title.
function subtitleStatus(room, viewer) {
    const { subtitles, extraction } = room.tracks;
    const track = subtitles.find(t => t.index === viewer.subtitleIndex);
    if (!track?.text) return null;
    if (track.external) return 'ready';
    const { index } = track;
    if (!extraction.has(index)) {
        extraction.set(index, 'preparing');
        fetch(server + subtitlePath(room.selection.itemId, index), {
            headers: { Authorization: room.host.auth }, redirect: 'error', signal: AbortSignal.timeout(15 * 60000),
        }).then(async response => {
            await response.body?.cancel();
            extraction.set(index, response.ok ? 'ready' : 'failed');
        }).catch(() => extraction.set(index, 'failed'));
    }
    return extraction.get(index);
}

function resetStreams(room, tracks = null) {
    party.clearIntermission(room);
    room.tracks = tracks;
    room.offer = null;
    room.resumeAt = null;
    room.reloadUntil = null;
    for (const viewer of room.viewers.values()) {
        viewer.audioIndex = viewer.subtitleIndex = null;
        viewer.health = null;
        viewer.limitVideo = false;
        viewer.playSessionId = null;
        viewer.pending = null;
    }
    room.revision++;
}

function releaseHost(room) {
    party.reset(room);
    playback.reset(room);
    report(room, 'Stopped');
    room.position = position(room);
    room.restoring = false;
    room.paused = true;
    logout(room.host);
    room.host = null;
    room.episodes = null;
    room.poll = null;
    room.upNext = null;
    room.voteTask = null;
    room.voted = false;
    resetStreams(room);
}

// Entitlement can change while the server is down (policy edit, library removal);
// a restored host's Jellyfin token is never enough on its own after a restart.
async function verifiedItem(auth, userId, itemId) {
    if (!auth || !userId || !itemId) return null;
    const params = new URLSearchParams({ userId, ids: itemId, recursive: true,
        includeItemTypes: 'Movie,Episode', fields: 'PlayAccess,MediaStreams,Overview', isMissing: false });
    const [user, items] = await Promise.all([jelly('/Users/Me', auth), jelly(`/Items?${params}`, auth)]);
    if ([user, items].some(r => [401, 403, 404].includes(r.status))) return null;
    if (!user.ok || !items.ok) throw new Error('Jellyfin unavailable during recovery');
    const profile = await user.json();
    const video = (await items.json()).Items.find(item => item.Id === itemId);
    return profile.Id === userId && profile.Policy?.EnableMediaPlayback && video?.PlayAccess === 'Full' ? video : null;
}

// An existing guest can wake a room after a restart, but only the original
// host's still-valid Jellyfin permission can authorize the selected item.
async function resumeScreening(room, viewer) {
    const host = room.host;
    if (viewer !== host && !viewer.playSessionId) return false;
    room.validation ??= verifiedItem(host.auth, host.userId, room.selection.itemId)
        .then(video => {
            if (room.host !== host) return false;
            if (!video) releaseHost(room);
            else {
                room.tracks = mediaTracks(video);
                for (const member of room.viewers.values()) {
                    if (!room.tracks.audio.some(t => t.index === member.audioIndex)) member.audioIndex = null;
                    if (!room.tracks.subtitles.some(t => t.index === member.subtitleIndex)) member.subtitleIndex = null;
                }
                room.anchor = Date.now();
                room.occupiedAt = room.anchor;
                room.restoring = false;
            }
            return true;
        }).finally(() => { room.validation = null; });
    return room.validation;
}

// What survives a crash or redeploy: cookie seats, the host's live auth, selections,
// playback position/pause/anchor, revision, episodes/invite, and the reload token.
// Quick Connect secrets and Discord activity caches never do (see restoreRooms).
function snapshot() {
    const list = [];
    for (const room of rooms.values()) {
        const viewers = [];
        let hostKey = null;
        for (const viewer of room.viewers.values()) {
            if (room.host === viewer) hostKey = viewer.key;
            viewers.push({ key: viewer.key, ticket: viewer.ticket, instanceId: viewer.instanceId, deviceId: viewer.deviceId,
                seen: viewer.seen, userId: viewer.userId ?? null, auth: viewer.auth ?? null,
                audioIndex: viewer.audioIndex, subtitleIndex: viewer.subtitleIndex, codecs: viewer.codecs,
                limitVideo: viewer.limitVideo,
                playSessionId: viewer.playSessionId ?? null });
        }
        list.push({ guild: room.guild, channel: room.channel, selection: room.selection, invite: room.invite, messages: room.messages,
            seen: room.seen, occupiedAt: room.occupiedAt, paused: room.paused, position: position(room), revision: room.revision,
            actions: room.actions, guestPause: room.guestPause, autoPause: room.autoPause,
            party: room.party && { ...room.party, searches: {}, reactions: [] },
            autoNext: room.autoNext,
            autoplay: room.autoplay && { itemId: room.autoplay.itemId, cancelled: room.autoplay.cancelled },
            resumeUntil: room.resumeUntil, resumeAt: room.resumeAt, reloadUntil: room.reloadUntil,
            poll: room.poll && { ...room.poll, votes: [...room.poll.votes] }, upNext: room.upNext, voted: room.voted,
            episodes: room.episodes ?? null, reloadId: room.reloadId ?? null, reporting: room.reporting, hostKey, viewers });
    }
    return { version: 1, playbackProtocol, savedAt: Date.now(), rooms: list, youtube: youtube.snapshot() };
}

// Rebuilds the room map from the last snapshot. The anchor is reset to "now" so a
// playing room resumes near the saved position on the next poll instead of jumping
// forward by however long the server was down.
function restoreRooms() {
    const saved = recovery.loadSnapshot(stateDir, stateKey);
    if (saved?.version !== 1) return;
    youtube.restore(saved.youtube);
    const now = Date.now();
    for (const entry of saved.rooms) {
        if (entry.resumeUntil ? now >= entry.resumeUntil : now - entry.seen >= 600000) continue;
        const room = {
            guild: entry.guild, channel: entry.channel, selection: entry.selection, invite: entry.invite,
            messages: entry.messages ?? [],
            viewers: new Map(), seen: Number.isFinite(entry.seen) ? entry.seen : now,
            paused: entry.paused ?? true, position: Number.isFinite(entry.position) ? entry.position : 0,
            revision: entry.revision ?? 0, anchor: now, host: null,
            actions: entry.actions ?? [], guestPause: entry.guestPause ?? true, autoPause: entry.autoPause,
            party: entry.party,
            autoNext: entry.autoNext ?? true, autoplay: entry.autoplay,
            resumeUntil: entry.resumeUntil, resumeAt: entry.resumeAt, reloadUntil: entry.reloadUntil,
            episodes: Array.isArray(entry.episodes) ? entry.episodes : null,
            reloadId: typeof entry.reloadId === 'string' ? entry.reloadId : null,
            reporting: entry.reporting, reportAt: now, occupiedAt: entry.occupiedAt,
            activity: null, checking: null, nextCheck: 0,
            poll: entry.poll && { ...entry.poll, votes: new Map(entry.poll.votes) },
            upNext: entry.upNext, voted: entry.voted,
        };
        if (entry.hostKey && saved.playbackProtocol !== playbackProtocol) {
            room.reloadId = id();
            room.reloadUntil = now + 120000;
        }
        for (const saved of entry.viewers ?? []) {
            if (typeof saved.key !== 'string' || typeof saved.instanceId !== 'string' || typeof saved.deviceId !== 'string') continue;
            const viewer = { key: saved.key, ticket: saved.ticket, instanceId: saved.instanceId, deviceId: saved.deviceId,
                seen: Number.isFinite(saved.seen) ? saved.seen : now, auth: saved.auth ?? null,
                userId: saved.userId ?? null, playSessionId: saved.playSessionId ?? null,
                audioIndex: saved.audioIndex, subtitleIndex: saved.subtitleIndex, codecs: saved.codecs,
                limitVideo: saved.limitVideo,
                pending: null, connecting: false };
            room.viewers.set(viewer.key, viewer);
            if (entry.hostKey && viewer.key === entry.hostKey) room.host = viewer;
        }
        rooms.set(`${room.guild}:${room.channel}`, room);
        if (room.host) {
            room.restoring = true;
            expireScreening(room);
        }
    }
}

let saveTimer = null;
function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        try { recovery.saveSnapshotSync(stateDir, stateKey, snapshot()); }
        catch (error) { console.warn('Cinema checkpoint failed:', error.message); }
    }, 3000).unref();
}

function endScreening(room) {
    if (rooms.get(`${room.guild}:${room.channel}`) !== room) return;
    if (room.host) releaseHost(room);
    room.viewers.clear();
    rooms.delete(`${room.guild}:${room.channel}`);
    scheduleSave();
}

// An interrupted screening keeps its invite and position, never its old seats
// or Jellyfin credentials. Explicitly ending a screening still deletes it.
function expireScreening(room) {
    const now = Date.now();
    if (!room.host) {
        if (!room.resumeUntil || now < room.resumeUntil) return false;
        endScreening(room);
        return true;
    }
    if (now < room.reloadUntil || now - room.occupiedAt < (room.restoring ? 120000 : emptyGrace)) return false;
    const last = room.paused || room.restoring ? room.position
        : room.position + Math.max(0, room.occupiedAt - room.anchor) / 1000;
    if (last >= room.selection.duration) {
        endScreening(room);
        return true;
    }
    room.position = last;
    room.paused = true;
    releaseHost(room);
    room.viewers.clear();
    room.actions = [];
    room.guestPause = true;
    room.reloadId = null;
    room.resumeUntil = now + resumeWindow;
    scheduleSave();
    return false;
}

restoreRooms();
metrics.sample();
metrics.start();
for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
        try { recovery.saveSnapshotSync(stateDir, stateKey, snapshot()); }
        catch (error) { console.warn('Cinema shutdown checkpoint failed:', error.message); }
        process.exit(0);
    });
}

// The host owns the screening, not a permanent slot in the live audience.
// The host credential is never copied to a guest, the browser or a media URL.
function seat(room, viewer) {
    if (!room.host || room.host.instanceId !== viewer.instanceId) return false;
    if (snowflake(viewer.key)) return room.activity.members.has(viewer.key);
    if (active(viewer) || viewer === room.host) return true;
    let seats = room.activity.members.size;
    for (const other of room.viewers.values()) {
        if (other.instanceId === viewer.instanceId && present(room, other)) seats--;
    }
    return seats > 0;
}

// Only the bot container mounts the other end of this socket. The web server
// exposes no room management route.
rmSync(socket, { force: true });
listen(async (req, res) => {
    if (req.method !== 'POST') return reply(res, 405);
    // Idle checks only need active titles. The bot also needs lobbies and
    // resumable rooms so it doesn't retire a still-valid Watch Together button.
    if (req.url === '/active' || req.url === '/screenings') {
        const screening = [];
        for (const room of rooms.values()) {
            if (expireScreening(room)) continue;
            const info = screeningStatus(room);
            if (req.url === '/screenings') {
                screening.push({ ...room.selection, guild: room.guild, channel: room.channel, messages: room.messages, ...info });
            } else if (info.live) {
                screening.push({ guild: room.guild, channel: room.channel, title: room.selection.title, episode: room.selection.episode ?? null });
            }
        }
        for (const entry of youtube.screenings()) {
            if (req.url === '/screenings') screening.push(entry);
            else if (entry.live) screening.push({ guild: entry.guild, channel: entry.channel, title: entry.title, episode: null });
        }
        return reply(res, 200, screening);
    }
    const body = await json(req);
    const { guild, channel, selection, invite, message } = body;
    if (!snowflake(guild) || !snowflake(channel)) return reply(res, 400);
    const key = `${guild}:${channel}`;
    let current = rooms.get(key);
    if (current && expireScreening(current)) current = null;
    if (req.url.startsWith('/youtube/')) {
        if (current && req.url === '/youtube/rooms') return reply(res, 409);
        return reply(res, ...youtube.privateRequest(req.url, key, body));
    }
    if (req.url === '/rooms' && youtube.has(key)) return reply(res, 409);
    if (req.url === '/launch') return reply(res, current && current.invite === invite ? 200 : 404);
    if (req.url === '/invite') {
        if (!current || current.invite !== invite) return reply(res, 404);
        if (!snowflake(message?.id) || typeof message.inviter !== 'string') return reply(res, 400);
        current.messages.push({ id: message.id, inviter: message.inviter });
        scheduleSave();
        return reply(res, 204);
    }
    if (req.url !== '/rooms' || !/^[a-f0-9]{32}$/i.test(selection?.itemId) || !(selection.duration > 0)) return reply(res, 400);
    if (current?.selection.itemId === selection.itemId) {
        current.seen = Date.now();
        return reply(res, 200, { invite: current.invite, ...screeningStatus(current) });
    }
    if (current) {
        if (current.host && position(current) < current.selection.duration) return reply(res, 409);
        if (current.host) releaseHost(current);
        current.viewers.clear();
    }
    const room = { guild, channel, selection, invite: id(), messages: [], viewers: new Map(), seen: Date.now(), paused: true,
        position: 0, revision: 0, anchor: Date.now(), host: null, episodes: null, reloadId: null,
        actions: [], guestPause: true,
        activity: null, checking: null, nextCheck: 0 };
    rooms.set(key, room);
    reply(res, 201, { invite: room.invite, ...screeningStatus(room) });
}, socket);

setInterval(() => {
    const cutoff = Date.now() - 10 * 60000;
    for (const [key, room] of rooms) {
        if (expireScreening(room)) continue;
        for (const [user, viewer] of room.viewers) {
            if (viewer === room.host || viewer.seen >= cutoff) continue;
            room.viewers.delete(user);
            scheduleSave();
        }
        if (!room.host && !room.resumeUntil && room.seen < cutoff) {
            rooms.delete(key);
            scheduleSave();
        }
    }
}, 5000).unref();

// Anonymous seats never match: the roster only lists verified Discord IDs.
function isCurator(room, viewer) {
    return room.activity.curators.has(viewer.key);
}

function canReclaim(room, viewer) {
    return Boolean(room.host && (!snowflake(room.host.key) || isCurator(room, viewer)) && !active(room.host) &&
        viewer !== room.host && present(room, viewer));
}

async function connect(room, viewer, method, path) {
    const { selection, host, offer } = room;
    const curator = isCurator(room, viewer);
    const reclaim = path === '/api/reclaim';
    // A curator hosts through Patch, so taking over from an absent host is a
    // transfer to a new session rather than proof of owning the old one.
    const transfer = path === '/api/transfer' || (reclaim && curator);
    const canTransfer = () => reclaim ? canReclaim(room, viewer) && !room.poll && !room.voteTask
        : audience.canAccept(room, viewer);
    if (transfer ? !canTransfer() : reclaim ? !canReclaim(room, viewer) : host && host !== viewer) return [409];
    const auth = `MediaBrowser Client="Patch Cinema", Device="Discord", DeviceId="${viewer.deviceId}", Version="1.0"`;
    if (viewer.auth) return [200, { authenticated: true }];
    let response;
    if (curator) {
        // A separate session per host: ending one screening must not log out another.
        viewer.pending = null;
        response = await jelly('/Users/AuthenticateByName', auth, 'POST', patchLogin);
        if (!response.ok) return [502];
    } else if (method === 'POST') {
        if (!viewer.pending) {
            const code = await jelly('/QuickConnect/Initiate', auth, 'POST');
            if (!code.ok) return [502];
            viewer.pending = await code.json();
        }
        return [200, { code: viewer.pending.Code }];
    } else {
        if (!viewer.pending) return [410];
        const { Secret } = viewer.pending;
        const check = await jelly(`/QuickConnect/Connect?secret=${encodeURIComponent(Secret)}`, auth);
        if (check.status === 404) { viewer.pending = null; return [410]; }
        if (!check.ok) return [502];
        if (!(await check.json()).Authenticated) return [200, { authenticated: false }];
        response = await jelly('/Users/AuthenticateWithQuickConnect', auth, 'POST', { Secret });
        viewer.pending = null;
        if (!response.ok) return [410];
    }
    const { User, AccessToken } = await response.json();
    const userAuth = `${auth}, Token="${AccessToken}"`;
    if (reclaim && !transfer) {
        // A browser-only host cannot be recognized by Discord on another
        // device. Only a fresh approval by the same Jellyfin account can move it.
        logout({ auth: userAuth });
        if (User.Id !== host.userId || !User.Policy.EnableMediaPlayback) return [403];
        if (room.host !== host || !canReclaim(room, viewer) || room.viewers.get(viewer.key) !== viewer) return [409];
        if (room.poll?.votes.has(host.key)) {
            if (!room.poll.votes.has(viewer.key)) room.poll.votes.set(viewer.key, room.poll.votes.get(host.key));
            room.poll.votes.delete(host.key);
        }
        room.viewers.delete(host.key);
        host.key = viewer.key;
        host.ticket = viewer.ticket;
        host.seen = room.occupiedAt = Date.now();
        room.viewers.set(host.key, host);
        recordAction(room, host, 'resumed hosting');
        return [200, { authenticated: true }];
    }
    // Query the viewer's library, not the bot's. A known item ID alone is not entitlement.
    const params = new URLSearchParams({ userId: User.Id, ids: selection.itemId, recursive: true,
        includeItemTypes: 'Movie,Episode', fields: 'PlayAccess,MediaStreams', enableUserData: true, isMissing: false });
    try {
        const items = await jelly(`/Items?${params}`, userAuth);
        if (!items.ok) return [502];
        const video = (await items.json()).Items.find(item => item.Id === selection.itemId);
        if (!video || !User.Policy.EnableMediaPlayback || video.PlayAccess !== 'Full') {
            return [403];
        }
        let episodes;
        if (video.Type === 'Episode' && video.SeriesId === selection.posterId) {
            episodes = await episodeOrder({ userId: User.Id, auth: userAuth }, video);
            if (!episodes) return [502];
        }
        if (transfer) {
            // Never transfer a token: the recipient must independently authorize
            // this title. Keep seats, viewer preferences and the room clock intact.
            if (room.host !== host || room.selection !== selection || room.offer !== offer ||
                !canTransfer() || room.viewers.get(viewer.key) !== viewer) return [409];
            report(room, 'Stopped');
            logout(host);
            host.userId = null;
            viewer.auth = userAuth;
            viewer.userId = User.Id;
            room.host = viewer;
            room.offer = room.upNext = null;
            party.onHostChanged(room);
            playback.reset(room);
            room.episodes = episodes;
            room.tracks = mediaTracks(video);
            room.revision++;
            recordAction(room, viewer, 'took over hosting');
            return [200, { authenticated: true }];
        }
        // Multiple viewers can offer to host before anyone has approved a code.
        if (room.host || room.selection !== selection || room.viewers.get(viewer.key) !== viewer) return [409];
        resetStreams(room, mediaTracks(video));
        const resumeAt = room.position || (video.UserData?.PlaybackPositionTicks ?? 0) / 10000000;
        room.resumeAt = resumeAt > 0 && resumeAt < selection.duration ? resumeAt : null;
        room.resumeUntil = null;
        viewer.auth = userAuth;
        viewer.userId = User.Id;
        viewer.playSessionId = id();
        room.host = viewer;
        room.occupiedAt = viewer.seen = Date.now();
        room.episodes = episodes;
        recordAction(room, viewer, 'started the screening');
        return [200, { authenticated: true }];
    } finally {
        if (!viewer.auth) logout({ auth: userAuth });
    }
}

async function episodeOrder(host, video) {
    const episodes = await party.listEpisodes(host, video.SeriesId);
    return episodes?.filter(item => (item.ParentIndexNumber === 0) === (video.ParentIndexNumber === 0))
        .map(item => item.Id);
}

function adjacent(room, direction) {
    const index = room.episodes?.indexOf(room.selection.itemId) ?? -1;
    if (index < 0) return;
    return room.episodes[index + direction];
}

async function changeEpisode(room, viewer, direction, revision) {
    const itemId = adjacent(room, direction);
    if (!itemId) return 409;
    const query = new URLSearchParams({ userId: viewer.userId, ids: itemId, recursive: true,
        includeItemTypes: 'Episode', fields: 'PlayAccess,Overview,MediaStreams', isMissing: false });
    const result = await jelly(`/Items?${query}`, viewer.auth);
    if (!result.ok) return 502;
    const episode = (await result.json()).Items.find(item => item.Id === itemId);
    if (room.host !== viewer || revision !== room.revision) return 409;
    if (!episode || episode.SeriesId !== room.selection.posterId || episode.PlayAccess !== 'Full' || !episode.RunTimeTicks) return 403;
    report(room, 'Stopped');
    room.selection = { ...room.selection, itemId,
        episode: episodeLabel(episode),
        overview: episode.Overview?.slice(0, 650), rating: episode.OfficialRating, year: episode.ProductionYear,
        duration: episode.RunTimeTicks / 10000000 };
    resetStreams(room, mediaTracks(episode));
    const warm = playback.getWarm(room, itemId);
    if (warm) room.tracks.encodings.set(encodingKey(warm), warm);
    playback.clearWarm(room);
    room.position = 0;
    room.paused = false;
    room.anchor = Date.now();
    recordAction(room, viewer, `switched to ${room.selection.episode.split(' · ')[0]}`);
    return 200;
}

// Host-authorized library recommendations: only movies the host's own Jellyfin
// account can actually play, never the currently screening title.
async function recommend(room) {
    const host = room.host;
    const params = new URLSearchParams({ userId: host.userId, recursive: true, includeItemTypes: 'Movie',
        fields: 'PlayAccess', isMissing: false, limit: 24, sortBy: 'Random',
        excludeItemIds: room.selection.itemId });
    const response = await jelly(`/Items?${params}`, host.auth);
    if (!response.ok) return [];
    return (await response.json()).Items
        .filter(item => item.Type === 'Movie' && item.PlayAccess === 'Full' && item.Id !== room.selection.itemId &&
            item.LocationType !== 'Virtual' && item.RunTimeTicks > 0)
        .map(item => ({ id: item.Id, title: item.Name, year: item.ProductionYear, posterId: item.Id }));
}

function canStartVote(room) {
    // A previous vote suppresses the automatic end-of-movie prompt only.
    return room.host && !room.restoring && !room.selection.episode && !room.episodes &&
        !room.voteTask && !room.poll && !room.party?.intermission && position(room) < room.selection.duration;
}

// The room clock freezes before the catalogue lookup. A failed lookup must not
// strand the audience on a paused frame or rewind a host's existing pause.
async function startPoll(room, viewer) {
    const manual = Boolean(viewer);
    const host = room.host;
    const resume = manual && !room.paused;
    room.position = position(room);
    room.paused = true;
    room.revision++;
    if (resume && room.reporting) report(room, 'Progress');
    try {
        const options = vote.buildOptions(await recommend(room));
        if (!options.length || room.host !== host || (!manual && !present(room, host))) return false;
        room.poll = { ...vote.createPoll({ id: id(), manual, options }), resume };
        room.voted = true;
        recordAction(room, viewer, 'started a movie vote');
        return true;
    } finally {
        if (resume && !room.poll && room.host === host) {
            room.anchor = Date.now();
            room.paused = false;
            room.revision++;
        }
    }
}

// Verify the queue entry or poll winner before disturbing the current screening.
async function switchTitle(room, option) {
    const host = room.host;
    if (!host?.auth || !host.userId || !present(room, host)) return;
    const video = await verifiedItem(host.auth, host.userId, option.id);
    if (room.host !== host || !present(room, host)) return;
    if (!video || video.LocationType === 'Virtual' || !(video.RunTimeTicks > 0)) return;
    let episodes = null;
    let plan;
    if (video.Type === 'Episode') {
        if (!video.SeriesId || option.posterId !== video.SeriesId || !video.SeriesName) return;
        episodes = await episodeOrder(host, video);
        if (room.host !== host || !present(room, host) || !episodes?.includes(option.id)) return;
        plan = { title: video.SeriesName, episode: episodeLabel(video), itemId: option.id, posterId: video.SeriesId,
            overview: video.Overview?.slice(0, 650), rating: video.OfficialRating, year: video.ProductionYear,
            duration: video.RunTimeTicks / 10000000 };
    } else {
        if (video.Type !== 'Movie' || option.posterId !== option.id) return;
        plan = vote.planTransition(option, { entitled: true, movie: { title: video.Name, overview: video.Overview?.slice(0, 650),
            rating: video.OfficialRating, year: video.ProductionYear, durationSeconds: video.RunTimeTicks / 10000000,
            playAccess: video.PlayAccess } });
        if (!plan) return;
    }
    report(room, 'Stopped');
    resetStreams(room, mediaTracks(video));
    room.selection = plan;
    room.upNext = null;
    room.voted = false;
    room.episodes = episodes;
    room.position = 0;
    room.paused = false;
    room.anchor = Date.now();
    recordAction(room, null, `started ${plan.title}`);
}

// Only one request owns a catalogue lookup or transition. Other viewers wait
// for the same result rather than seeing an intermediate, stopped screening.
function runVoteTask(room, task) {
    const pending = task.finally(() => {
        if (room.voteTask === pending) room.voteTask = null;
    });
    room.voteTask = pending;
    return pending;
}

function tick(room) {
    if (room.voteTask) return room.voteTask;
    party.tick(room);
    const advance = playback.tick(room);
    if (advance) return advance;
    if (room.poll) {
        if (!vote.isDue(room.poll)) return;
        const { manual, resume } = room.poll;
        room.upNext = vote.pickWinner(room.poll) ?? room.upNext;
        room.poll = null;
        room.revision++;
        if (manual) {
            room.paused = !resume;
            room.anchor = Date.now();
            recordAction(room, null, resume ? 'resumed after the vote' : 'ended the vote');
            if (resume && room.reporting) report(room, 'Progress');
            return;
        }
    } else if (room.paused || position(room) < room.selection.duration) {
        return;
    }
    report(room, 'Stopped');
    room.paused = true;
    room.position = room.selection.duration;
    room.revision++;
    if (!room.host || room.selection.episode || room.episodes) return;
    if (room.upNext) {
        const winner = room.upNext;
        room.upNext = null;
        return runVoteTask(room, switchTitle(room, winner));
    }
    if (!room.voted && present(room, room.host)) return runVoteTask(room, startPoll(room));
}

function position(room) {
    const elapsed = room.paused || room.restoring ? 0 : (Date.now() - room.anchor) / 1000;
    return Math.min(room.selection.duration, room.position + elapsed);
}

// Names come only from the bot's Discord roster, never a browser-supplied label.
function recordAction(room, viewer, action) {
    const actor = viewer ? room.activity.members.get(viewer.key) || (viewer === room.host ? 'Host' : 'Guest') : 'Patch';
    room.actions.unshift({ actor, action, at: Date.now(), position: Math.floor(position(room)) });
    room.actions.length = Math.min(room.actions.length, 8);
}

function screeningStatus(room) {
    const seconds = position(room);
    const live = Boolean(room.host && !room.restoring && seconds < room.selection.duration);
    let status;
    if (room.restoring) status = 'Reconnecting';
    else if (!room.host) status = room.resumeUntil ? 'Ready to resume' : 'Waiting for host';
    else if (room.poll) status = 'Voting';
    else if (!live) status = 'Finished';
    else status = room.paused ? 'Paused' : 'Playing';
    return { live, status, viewers: viewerCount(room), minute: Math.floor(seconds / 60) };
}

function viewerCount(room) {
    if (!room.host || room.restoring || !room.activity) return 0;
    let count = 0;
    for (const member of room.viewers.values()) if (present(room, member)) count++;
    return Math.min(count, room.activity.members.size);
}

function state(room, viewer) {
    const host = viewer === room.host;
    if (seat(room, viewer)) viewer.playSessionId ??= id();
    else viewer.playSessionId = null;
    const { title, episode, duration, rating, year, overview } = room.selection;
    const seconds = position(room);
    return { title, episode, duration, rating, year, overview, viewers: viewerCount(room), position: seconds, posterId: room.selection.posterId,
        paused: room.paused, revision: room.revision, reloadId: room.reloadId ?? null,
        actions: viewer.playSessionId ? room.actions : undefined, guestPause: room.guestPause,
        resumeAt: host ? room.resumeAt : null,
        host, hosting: Boolean(room.host), hostAway: Boolean(room.host && !present(room, room.host)),
        identityVerified: snowflake(viewer.key), curator: isCurator(room, viewer), canReclaim: canReclaim(room, viewer),
        authenticated: Boolean(viewer.playSessionId), playSessionId: viewer.playSessionId,
        audience: viewer.playSessionId ? audience.view(room, viewer) : undefined,
        party: viewer.playSessionId ? party.view(room, viewer) : undefined,
        episodes: viewer.playSessionId ? playback.view(room, viewer) : undefined,
        checks: host && viewer.playSessionId ? preflight(room, server, subtitlePath) : undefined,
        delivery: viewer.playSessionId && room.tracks ? streamProfile(room.tracks, viewer) : undefined,
        tracks: viewer.playSessionId && room.tracks ? { audio: room.tracks.audio, subtitles: room.tracks.subtitles,
            subtitleStatus: subtitleStatus(room, viewer),
            audioIndex: viewer.audioIndex ?? room.tracks.defaultAudio, subtitleIndex: viewer.subtitleIndex ?? null } : null,
        previous: host && Boolean(adjacent(room, -1)), next: host && Boolean(adjacent(room, 1)),
        canVote: Boolean(viewer.playSessionId && canStartVote(room)),
        poll: viewer.playSessionId && room.poll ? vote.pollView(room.poll, viewer.key) : null,
        upNext: viewer.playSessionId ? room.upNext ?? null : null };
}

listen(async (req, res) => {
    const path = req.url.split('?', 1)[0];
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (get && path === '/healthz') return reply(res, 200);
    if (path.startsWith('/api/youtube/')) {
        // Never use an Activity cookie or forward these browser tokens to Jellyfin.
        const token = /^Bearer ([a-f0-9]{32})$/.exec(req.headers.authorization)?.[1];
        const body = req.method === 'POST' ? await json(req) : {};
        return reply(res, ...await youtube.request(path, req.method, token, body));
    }
    const signed = identity(req.headers);
    if (!signed && req.headers['x-discord-proxy-payload']) return reply(res, 401);
    if (path === '/api/session' && req.method === 'POST') {
        return joinActivity(req, res, signed);
    }
    const user = signed || browserSession(req);
    if (!user) return reply(res, 401);
    const room = rooms.get(`${user.guild_id}:${user.channel_id}`);
    if (!room) return reply(res, 404);
    const { viewers } = room;
    const viewer = viewers.get(user.user_id);
    if (!viewer) return reply(res, 401);
    const status = await verifyActivity(room, viewer.instanceId);
    if (status !== 204) return reply(res, status);
    if (snowflake(viewer.key) && !room.activity.members.has(viewer.key)) return reply(res, 429);
    if (expireScreening(room)) return reply(res, 404);
    if (room.viewers.get(viewer.key) !== viewer) return reply(res, 401);
    if (room.restoring && !await resumeScreening(room, viewer)) return reply(res, 503);
    if (viewer !== room.host && !active(viewer)) viewer.playSessionId = null;
    room.seen = viewer.seen = Date.now();
    if (path === '/api/state' || path === '/api/control' || path === '/api/feature') await tick(room);
    const { selection } = room;
    if (path === '/api/state' && get) {
        const params = new URL(req.url, server).searchParams;
        const codecs = params.get('codecs') ?? '';
        if (codecs !== (viewer.codecs ?? []).join(',')) {
            const before = viewer.playSessionId && room.tracks && encodingKey(streamProfile(room.tracks, viewer));
            viewer.codecs = codecs.split(',').filter(c => ['hevc', 'hevc10', 'ac3', 'eac3'].includes(c));
            if (before && before !== encodingKey(streamProfile(room.tracks, viewer))) viewer.playSessionId = id();
        }
        if (room.host && room.tracks && seat(room, viewer)) audience.sample(room, viewer, params);
        const data = state(room, viewer);
        if (data.authenticated) room.occupiedAt = viewer.seen;
        if (data.authenticated && data.position < data.duration &&
            params.get('playing') === '1' &&
            (!room.reporting || Date.now() - room.reportAt >= 10000)) {
            report(room, room.reporting ? 'Progress' : '');
        }
        return reply(res, 200, data);
    }
    if ((path === '/api/connect' || path === '/api/reclaim' || path === '/api/transfer') && ['GET', 'POST'].includes(req.method)) {
        if (viewer.connecting) return reply(res, 409);
        viewer.connecting = true;
        try { return reply(res, ...await connect(room, viewer, req.method, path)); }
        finally { viewer.connecting = false; }
    }
    if (!viewer.playSessionId || !seat(room, viewer)) return reply(res, 403);
    const { auth } = room.host;
    if (get && path.startsWith('/api/avatar/')) return audience.avatar(room, path.slice('/api/avatar/'.length), res);
    if (path === '/api/feature' && req.method === 'POST') {
        const body = await json(req);
        const { action, playSessionId, revision } = body;
        if (typeof action !== 'string') return reply(res, 400);
        if (!playSessionId || playSessionId !== viewer.playSessionId || revision !== room.revision ||
            viewers.get(viewer.key) !== viewer || !seat(room, viewer)) return reply(res, 409);
        let status;
        if (action.startsWith('audience:')) status = audience.action(room, viewer, action, body);
        if (action.startsWith('party:')) status = await party.action(room, viewer, action, body);
        if (action.startsWith('episode:')) status = playback.action(room, viewer, action, body);
        if (status !== 200) return reply(res, status ?? 400);
        return reply(res, 200, state(room, viewer));
    }
    if (path === '/api/tracks' && req.method === 'POST') {
        const { playSessionId, audioIndex, subtitleIndex } = await json(req);
        if (!playSessionId || playSessionId !== viewer.playSessionId || room.selection !== selection ||
            viewers.get(viewer.key) !== viewer || !seat(room, viewer)) return reply(res, 409);
        const { audio, subtitles } = room.tracks;
        if ((audioIndex !== null && !audio.some(t => t.index === audioIndex)) ||
            (subtitleIndex !== null && !subtitles.some(t => t.index === subtitleIndex))) return reply(res, 400);
        // Text subtitles are a sidecar. Only restart this viewer's stream if
        // the selected audio or burned-in subtitle actually changed.
        const before = encodingKey(streamProfile(room.tracks, viewer));
        if (subtitleIndex !== viewer.subtitleIndex && room.tracks.extraction.get(subtitleIndex) === 'failed') {
            room.tracks.extraction.delete(subtitleIndex);
        }
        viewer.audioIndex = audioIndex;
        viewer.subtitleIndex = subtitleIndex;
        if (before !== encodingKey(streamProfile(room.tracks, viewer))) viewer.playSessionId = id();
        scheduleSave();
        return reply(res, 200, state(room, viewer));
    }
    if (get && path === `/api/subtitles/${viewer.playSessionId}/${viewer.subtitleIndex}.vtt`) {
        const { subtitleIndex: index, playSessionId } = viewer;
        if (subtitleStatus(room, viewer) !== 'ready') return reply(res, 404);
        const response = await jelly(subtitlePath(selection.itemId, index), auth);
        if (!response.ok || !response.body || viewer.playSessionId !== playSessionId || viewer.subtitleIndex !== index) {
            await response.body?.cancel();
            return reply(res, 502);
        }
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
        return pipeline(response.body, res);
    }
    if (path === '/api/control' && req.method === 'POST') {
        const { action, position: seconds, revision, playSessionId, itemId, pollId, allow, confirmed } = await json(req);
        const guest = room.host !== viewer;
        if (guest && !['play', 'pause', 'vote', 'startVote'].includes(action)) return reply(res, 403);
        if (!playSessionId || revision !== room.revision || playSessionId !== viewer.playSessionId ||
            viewers.get(viewer.key) !== viewer || !seat(room, viewer)) return reply(res, 409);
        if (action === 'guestPause') {
            if (typeof allow !== 'boolean') return reply(res, 400);
            if (room.guestPause !== allow) {
                room.guestPause = allow;
                recordAction(room, viewer, allow ? 'allowed guest pauses' : 'limited pauses to the host');
            }
            return reply(res, 200, state(room, viewer));
        }
        if (action === 'vote') {
            if (!room.poll || pollId !== room.poll.id || vote.isDue(room.poll)) return reply(res, 409);
            if (!vote.castVote(room.poll, viewer.key, itemId)) return reply(res, 400);
            return reply(res, 200, state(room, viewer));
        }
        if (action === 'startVote') {
            if (!canStartVote(room)) return reply(res, 409);
            if (!await runVoteTask(room, startPoll(room, viewer))) return reply(res, 422);
            return reply(res, 200, state(room, viewer));
        }
        if ((room.poll || room.voteTask) && action !== 'end' && action !== 'reload') return reply(res, 409);
        if (guest) {
            // Guests can start or stop the clock but cannot supply a timestamp.
            if (action === 'play') {
                if (room.paused && room.position < room.selection.duration) {
                    party.clearIntermission(room);
                    room.anchor = Date.now();
                    room.paused = false;
                    room.resumeAt = null;
                    room.revision++;
                    recordAction(room, viewer, 'resumed');
                    if (room.reporting) report(room, 'Progress');
                }
                return reply(res, 200, state(room, viewer));
            }
            if (!room.guestPause || confirmed !== true) return reply(res, 403);
            if (!room.paused) {
                room.position = position(room);
                room.paused = true;
                room.revision++;
                recordAction(room, viewer, 'paused');
                if (room.reporting) report(room, 'Progress');
            }
            return reply(res, 200, state(room, viewer));
        }
        if (action === 'reload') {
            // Connected players reload on a change, never on the initial state.
            room.reloadId = id();
            room.reloadUntil = Date.now() + 120000;
            room.revision++;
            recordAction(room, viewer, 'reloaded the players');
            return reply(res, 200, state(room, viewer));
        }
        if (action === 'previous' || action === 'next') {
            const result = await changeEpisode(room, viewer, action === 'next' ? 1 : -1, revision);
            return reply(res, result, result === 200 ? state(room, viewer) : undefined);
        }
        if (action === 'end') {
            endScreening(room);
            return reply(res, 204);
        }
        if (!['play', 'pause', 'seek'].includes(action) || !Number.isFinite(seconds)) return reply(res, 400);
        if (action === 'play') party.clearIntermission(room);
        room.resumeAt = null;
        room.reloadUntil = null;
        room.position = Math.max(0, Math.min(seconds, selection.duration));
        if (action !== 'seek') room.paused = action === 'pause';
        room.anchor = Date.now();
        room.revision++;
        recordAction(room, viewer, action === 'pause' ? 'paused' : action === 'seek' ? 'jumped to' : 'played');
        if (room.position >= selection.duration) {
            room.paused = false;
            await tick(room);
        } else if (room.reporting) report(room, 'Progress');
        return reply(res, 200, state(room, viewer));
    }
    if (get && path === '/api/episode/trickplay') {
        const tiles = room.autoplay?.itemId === selection.itemId && room.autoplay.meta?.trickplay;
        const params = new URL(req.url, server).searchParams;
        const index = params.get('index');
        if (!tiles || params.get('width') !== String(tiles.width) || !/^\d{1,6}$/.test(index) ||
            !(Number(index) * tiles.tileWidth * tiles.tileHeight < tiles.thumbnailCount)) return reply(res, 404);
        const url = `/Videos/${selection.itemId}/Trickplay/${tiles.width}/${index}.jpg`;
        const image = await jelly(`${url}?mediaSourceId=${encodeURIComponent(tiles.mediaSourceId)}`, auth);
        if (!image.ok || !image.body || selection !== room.selection || room.host?.auth !== auth) {
            await image.body?.cancel();
            return reply(res, 404);
        }
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        return pipeline(image.body, res);
    }
    if (get && path === '/api/poster') {
        const itemId = new URLSearchParams(req.url.split('?')[1] ?? '').get('itemId');
        let target = selection.posterId;
        if (itemId !== null) {
            // Suggested posters are host-authorized recommendations, never an arbitrary library item.
            if (!present(room, room.host)) return reply(res, 403);
            if (room.upNext?.id !== itemId && !room.poll?.options.some(o => o.id === itemId)) return reply(res, 404);
            target = itemId;
        }
        const image = await jelly(`/Items/${target}/Images/Primary?maxWidth=320&format=Jpg`, auth);
        if (!image.ok) return reply(res, 404);
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        return res.end(Buffer.from(await image.arrayBuffer()));
    }
    if (get && path.startsWith(`/api/video/${viewer.playSessionId}/`)) {
        room.occupiedAt = viewer.seen;
        const started = performance.now();
        res.once('close', () => metrics.recordRequest({
            target: path.endsWith('.ts') ? 'segment' : 'manifest',
            outcome: !res.writableFinished ? 'aborted' : res.statusCode >= 400 ? 'error' : 'ok',
            durationMs: performance.now() - started,
            bytes: res.writableFinished ? Number(res.getHeader('content-length')) : 0,
        }));
        if (req.method === 'GET' && path.endsWith('.ts')) {
            const checks = preflight(room, server, subtitlePath);
            if (checks.transcode !== 'Ready') res.once('finish', () => {
                if (res.statusCode === 200) checks.transcode = 'Ready';
                else if (checks.transcode !== 'Ready') checks.transcode = 'Failed';
            });
        }
        return stream(req, res, { server, auth, itemId: selection.itemId,
            viewerSession: viewer.playSessionId, ...rendition(room, viewer) });
    }
    reply(res, 404);
}, 8100);
