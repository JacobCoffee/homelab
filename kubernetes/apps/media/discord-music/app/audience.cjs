'use strict';

const { streamProfile } = require('./video.cjs');

const freshness = 6500;

function createAudience({ id, position, present, recordAction, report }) {
    function offer(room) {
        if (room.offer && (room.offer.until <= Date.now() || !present(room, room.offer.to))) room.offer = null;
        return room.offer;
    }

    function canAccept(room, viewer) {
        return offer(room)?.to === viewer && !room.voteTask && !room.poll && present(room, viewer);
    }

    // Keep short-lived playback samples separate from saved room state. A seek,
    // pause or stale heartbeat must never count towards a new group stall.
    function sample(room, viewer, params) {
        const raw = params.get('health');
        if (!raw || !viewer.playSessionId || !present(room, viewer)) return;
        const fields = raw.split(',');
        if (fields.length !== 6 || fields.some(s => !/^\d{1,10}(?:\.\d{1,3})?$/.test(s))) return;
        const [revision, buffering, buffer, seconds, height, dropped] = fields.map(Number);
        if (revision !== room.revision || buffering > 1 || buffer > 86400 || seconds > room.selection.duration + 5 || height > 8192) return;
        const now = Date.now();
        const last = viewer.health;
        const continuous = last?.revision === revision && last.session === viewer.playSessionId && now - last.at < freshness;
        const since = buffering && continuous && last.buffering ? last.since : now;
        const lastStall = continuous ? last.lastStall : undefined;
        const health = viewer.health = { at: now, revision, session: viewer.playSessionId, buffering: !!buffering,
            buffer, position: seconds, height, dropped, since, lastStall };

        // Only switch after a sustained stall or two separate buffer underruns.
        // Stay on the shared 720p rendition until the next title, even after recovery.
        if (buffering && !room.paused && now - room.anchor >= 8000 && height > 720 &&
            buffer < 1 && !viewer.limitVideo && streamProfile(room.tracks, viewer).copyVideo) {
            const repeated = lastStall != null && since > lastStall && now - lastStall <= 30000;
            health.lastStall = since;
            if (repeated || now - since >= 4000) {
                viewer.limitVideo = true;
                viewer.playSessionId = id();
            }
        }
        if (!room.autoPause || !buffering || room.paused || room.poll || room.voteTask ||
            now - room.anchor < 8000 || now < room.pauseCooldown || !present(room, room.host)) return;
        let stalled = 0;
        for (const member of room.viewers.values()) {
            const h = member.health;
            if (h?.buffering && h.revision === revision && now - h.at < freshness && now - h.since >= 4000 && present(room, member)) stalled++;
        }
        if (stalled < 2) return;
        room.position = position(room);
        room.paused = true;
        room.revision++;
        room.pauseCooldown = now + 30000;
        recordAction(room, null, 'paused for buffering');
        if (room.reporting) report(room, 'Progress');
    }

    function view(room, viewer) {
        const now = Date.now();
        const host = viewer === room.host;
        const roster = [];
        const current = offer(room);
        const playhead = position(room);
        for (const member of room.viewers.values()) {
            const here = present(room, member);
            if (!here && (!host || !member.health || now - member.health.at > 60000)) continue;
            member.seatId ??= id();
            const name = room.activity.members.get(member.key) || (member === room.host ? 'Host' : 'Guest');
            const entry = { id: member.seatId, name, avatar: Boolean(room.activity.avatars?.get(member.key)),
                host: member === room.host, me: member === viewer, here,
                ready: room.party?.ready ? room.party.ready.answers[member.key] ?? null : undefined };
            if (host) {
                const h = member.health;
                if (!here || now - member.seen > 10000) entry.status = 'Disconnected';
                else if (!h || now - h.at > freshness || h.revision !== room.revision) entry.status = 'Connecting';
                else {
                    const drift = playhead - h.position - (room.paused || h.buffering ? 0 : (now - h.at) / 1000);
                    entry.status = h.buffering ? 'Buffering' : drift > 3 ? `${Math.round(drift)}s behind` : room.paused ? 'Paused' : 'In sync';
                    entry.buffer = Math.floor(h.buffer);
                    entry.height = h.height;
                }
            }
            roster.push(entry);
        }
        return { roster, autoPause: Boolean(room.autoPause), offered: current?.to === viewer,
            pending: host ? current?.to.seatId : undefined };
    }

    function action(room, viewer, action, body) {
        if (action === 'audience:decline' && offer(room)?.to === viewer) {
            viewer.pending = room.offer = null;
            return 200;
        }
        if (room.host !== viewer) return 403;
        if (action === 'audience:autoPause' && typeof body.enabled === 'boolean') {
            room.autoPause = body.enabled;
            return 200;
        }
        if (action === 'audience:offer') {
            if (room.poll || room.voteTask) return 409;
            const to = [...room.viewers.values()].find(v => v.seatId && v.seatId === body.seat);
            if (body.seat !== null && (!to || viewer === to || !present(room, to))) return 409;
            if (room.offer) room.offer.to.pending = null;
            room.offer = to ? { to, until: Date.now() + 120000 } : null;
            if (to) to.pending = null;
            return 200;
        }
        return 400;
    }

    async function avatar(room, seatId, res) {
        const member = [...room.viewers.values()].find(v => v.seatId === seatId && present(room, v));
        const src = member && room.activity.avatars?.get(member.key);
        if (!src || new URL(src).origin !== 'https://cdn.discordapp.com') return res.writeHead(404).end();
        const response = await fetch(src, { redirect: 'error', signal: AbortSignal.timeout(5000) });
        const type = response.headers.get('content-type');
        if (!response.ok || !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(type)) return res.writeHead(404).end();
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=300' });
        res.end(Buffer.from(await response.arrayBuffer()));
    }

    return { sample, view, action, canAccept, avatar };
}

module.exports = { createAudience };
