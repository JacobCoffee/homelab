'use strict';

const { randomBytes } = require('node:crypto');

const idleMs = 10 * 60_000;
const queueLimit = 30;
const secret = () => randomBytes(16).toString('hex');
const videoId = /^[A-Za-z0-9_-]{11}$/;
const snowflake = value => typeof value === 'string' && /^\d{1,20}$/.test(value);

function videoKey(url) {
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    const { hostname, pathname, searchParams } = url;
    let key;
    if (/^(www\.)?youtu\.be$/.test(hostname)) key = pathname.slice(1);
    else if (/^((www|m|music)\.)?youtube\.com$/.test(hostname)) {
        key = pathname === '/watch' ? searchParams.get('v') : /^\/(?:shorts|embed|live)\/([^/]+)\/?$/.exec(pathname)?.[1];
    } else if (/^(www\.)?youtube-nocookie\.com$/.test(hostname)) key = /^\/embed\/([^/]+)$/.exec(pathname)?.[1];
    return videoId.test(key) ? key : null;
}

// YouTube adds a personalized Mix to watch links. For voice playback only,
// use the selected video rather than attempting to import the listener's radio.
function voiceQuery(query) {
    if (typeof query !== 'string' || !query.includes('list=RD')) return query;
    const url = URL.parse(query);
    if (!url?.searchParams.get('list')?.startsWith('RD')) return query;
    const key = videoKey(url);
    return key ? `https://www.youtube.com/watch?v=${key}` : query;
}

// Never request the submitted URL. Extract one video and an optional start time,
// then use a fixed oEmbed origin. Playlists and tracking parameters stay behind.
function parseVideo(input) {
    if (typeof input !== 'string' || input.length > 2048) return null;
    const text = input.trim();
    const url = URL.parse(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    const key = videoKey(url);
    if (!key) return null;
    const time = url.searchParams.get('t') ?? url.searchParams.get('start') ?? new URLSearchParams(url.hash.slice(1)).get('t');
    const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(time || '');
    const start = parts ? Number(parts[1] || 0) * 3600 + Number(parts[2] || 0) * 60 + Number(parts[3] || 0) : 0;
    return { videoId: key, start: start <= 86400 ? start : 0 };
}

async function resolveVideo(url) {
    const video = parseVideo(url);
    if (!video) return null;
    const query = new URLSearchParams({ url: `https://www.youtube.com/watch?v=${video.videoId}`, format: 'json' });
    const response = await fetch(`https://www.youtube.com/oembed?${query}`, {
        redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    if (!data.title || data.type !== 'video') return null;
    return { ...video, title: data.title.slice(0, 256), author: (data.author_name || 'YouTube').slice(0, 128) };
}

async function voiceMembers(guild, channel) {
    const response = await fetch(`http://127.0.0.1:8096/voice/${guild}/${channel}`, {
        redirect: 'error', signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) throw new Error('Discord roster unavailable');
    return new Set(await response.json());
}

// YouTube seats are deliberately separate from Jellyfin credentials and media
// routes. Only the bot socket can mint a one-use browser link for a voice member.
function createYouTube({ changed, roster = voiceMembers, resolve = resolveVideo, now = Date.now }) {
    const rooms = new Map();
    const tickets = new Map();
    const sessions = new Map();

    function position(room) {
        const elapsed = room.paused ? 0 : Math.max(0, now() - room.anchor) / 1000;
        return Math.min(room.duration ?? Infinity, room.position + elapsed);
    }

    function close(room) {
        rooms.delete(room.key);
        for (const [ticket, entry] of tickets) if (entry.room === room) tickets.delete(ticket);
        for (const seat of room.seats.values()) sessions.delete(seat.token);
        changed();
    }

    function advance(room) {
        if (room.queue.length) {
            room.video = room.queue.shift();
            room.generation++;
            room.position = room.video.start;
            room.duration = null;
            room.paused = false;
            room.finished = false;
        } else {
            room.position = room.duration ?? position(room);
            room.finished = room.paused = true;
        }
        room.anchor = now();
        room.revision++;
        changed();
    }

    function tick(room) {
        if (now() - room.seen >= idleMs) {
            close(room);
            return;
        }
        if (!room.paused && now() - room.seen > 30000) {
            room.position += Math.max(0, room.seen - room.anchor) / 1000;
            room.paused = true;
            room.revision++;
            changed();
        } else if (!room.paused && room.duration && position(room) >= room.duration) {
            advance(room);
        }
        return room;
    }

    function viewers(room) {
        let count = 0;
        for (const seat of room.seats.values()) if (now() - seat.seen < 15000) count++;
        return count;
    }

    function screening(room) {
        const count = viewers(room);
        const status = room.finished ? 'Finished' : !count ? 'Waiting for host' : room.paused ? 'Paused' : 'Playing';
        return { youtube: true, guild: room.guild, channel: room.channel, invite: room.invite, messages: room.messages,
            ...room.video, itemId: room.video.videoId, queued: room.queue.length, viewers: count,
            minute: Math.floor(position(room) / 60), live: count > 0 && !room.finished, status };
    }

    function screenings() {
        const result = [];
        for (const room of rooms.values()) if (tick(room)) result.push(screening(room));
        for (const [key, ticket] of tickets) if (ticket.expires <= now()) tickets.delete(key);
        return result;
    }

    function privateRequest(path, key, { guild, channel, user, video, invite, message }) {
        const current = rooms.get(key);
        const room = current && tick(current);
        if (path === '/youtube/rooms') {
            if (!snowflake(user) || !videoId.test(video?.videoId) || !video.title || !Number.isFinite(video.start)) return [400];
            if (room) {
                if (room.queue.length >= queueLimit) return [429];
                room.queue.push(video);
                changed();
                return [200, { queued: true, video }];
            }
            const created = { key, guild, channel, video, host: user, hostSeen: now(), invite: secret(), messages: [],
                generation: 1, revision: 0, paused: true, position: video.start, anchor: now(), duration: null,
                finished: false, queue: [], seats: new Map(), seen: now() };
            rooms.set(key, created);
            changed();
            return [201, screening(created)];
        }
        if (!room || room.invite !== invite) return [404];
        if (path === '/youtube/invite' && snowflake(message?.id) && typeof message.inviter === 'string') {
            room.messages.push({ id: message.id, inviter: message.inviter });
            changed();
            return [204];
        }
        if (path !== '/youtube/ticket' || !snowflake(user)) return [400];
        const ticket = secret();
        tickets.set(ticket, { user, room, expires: now() + 120000 });
        return [200, { ticket }];
    }

    async function inVoice(room, user) {
        if (!room.members || now() >= room.refreshAt) {
            room.checking ??= roster(room.guild, room.channel).then(members => {
                room.members = members;
                room.refreshAt = now() + 3000;
                for (const [key, seat] of room.seats) {
                    if (members.has(key)) continue;
                    sessions.delete(seat.token);
                    room.seats.delete(key);
                }
            }).finally(() => { room.checking = null; });
            await room.checking;
        }
        return rooms.get(room.key) === room && room.members.has(user);
    }

    function touch(room, user) {
        const seat = room.seats.get(user);
        seat.seen = room.seen = now();
        if (user === room.host || now() - room.hostSeen > 45000) {
            room.host = user;
            room.hostSeen = now();
        }
        changed();
    }

    async function exchange(ticket) {
        const entry = tickets.get(ticket);
        if (!entry || entry.expires <= now()) return [401];
        const { room, user } = entry;
        if (!tick(room) || !await inVoice(room, user) || !tickets.delete(ticket)) return [401];
        const token = secret();
        const previous = room.seats.get(user);
        if (previous) sessions.delete(previous.token);
        room.seats.set(user, { token });
        sessions.set(token, { user, room });
        touch(room, user);
        return [200, { token }];
    }

    function state(room, user) {
        const { video, queue, paused, revision, generation, duration, finished } = room;
        return [200, { video, queue, paused, revision, generation, duration, finished,
            position: position(room), host: room.host === user, viewers: viewers(room) }];
    }

    async function request(path, method, token, body) {
        if (path === '/api/youtube/session' && method === 'POST') return exchange(body.ticket);
        const entry = sessions.get(token);
        if (!entry) return [401];
        const { room, user } = entry;
        if (!tick(room)) return [404];
        if (!await inVoice(room, user) || !sessions.has(token)) return [401];
        touch(room, user);
        if (path === '/api/youtube/state' && method === 'GET') return state(room, user);
        if (path !== '/api/youtube/control' || method !== 'POST') return [404];
        const { action, generation, revision, duration } = body;
        if (action === 'enqueue') {
            if (room.queue.length >= queueLimit) return [429, { error: 'The queue is full (30 videos).' }];
            if (entry.pending) return [429, { error: 'Wait for your previous link to finish.' }];
            entry.pending = true;
            let video;
            try { video = await resolve(body.url); }
            finally { entry.pending = false; }
            if (!video) return [422, { error: 'Use a YouTube link to a public, embeddable video.' }];
            if (!await inVoice(room, user) || !sessions.has(token)) return [401];
            if (room.queue.length >= queueLimit) return [429, { error: 'The queue is full (30 videos).' }];
            room.queue.push(video);
            changed();
            return state(room, user);
        }
        if (room.generation !== generation || room.revision !== revision) return [409];
        if (['next', 'ended', 'end', 'duration'].includes(action) && room.host !== user) return [403];
        switch (action) {
        case 'end':
            close(room);
            return [204];
        case 'next':
            if (!room.queue.length) return [409];
            advance(room);
            break;
        case 'ended':
            if (room.paused) return [409];
            advance(room);
            break;
        case 'duration':
            if (!Number.isFinite(duration) || duration <= 0) return [400];
            room.duration = duration;
            if (room.position >= duration && !room.finished) {
                room.position = 0;
                room.anchor = now();
                room.revision++;
            }
            break;
        case 'play':
        case 'pause':
        case 'seek': {
            let seconds = position(room);
            if (action === 'seek') {
                if (!Number.isFinite(body.position) || body.position < 0) return [400];
                seconds = Math.min(body.position, room.duration ?? 86400);
            } else if (action === 'play' && room.finished) seconds = 0;
            room.position = seconds;
            room.anchor = now();
            if (action !== 'seek') room.paused = action === 'pause';
            room.finished = false;
            room.revision++;
            break;
        }
        default: return [400];
        }
        return state(room, user);
    }

    // Existing encrypted checkpoints keep browser sessions and queue order,
    // never one-time tickets or a cached assertion of voice membership.
    function snapshot() {
        return [...rooms.values()].map(({ seats, checking, refreshAt, members, ...room }) => ({
            ...room, position: position(room), seats: [...seats],
        }));
    }

    function restore(saved) {
        for (const entry of saved ?? []) {
            if (now() - entry.seen >= idleMs) continue;
            const room = { ...entry, anchor: now(), seats: new Map(entry.seats) };
            rooms.set(room.key, room);
            for (const [user, seat] of room.seats) sessions.set(seat.token, { room, user });
        }
    }

    return { privateRequest, request, screenings, snapshot, restore, has: key => Boolean(rooms.has(key) && tick(rooms.get(key))) };
}

module.exports = { createYouTube, resolveVideo, parseVideo, voiceQuery };
