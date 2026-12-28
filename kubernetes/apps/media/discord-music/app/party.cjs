// Watch party: host-controlled timed intermissions, a ready check, safe rate-limited
// live reactions, and a shared suggestion queue scoped to the host's own Jellyfin
// library. Everything here lives under room.party, a plain JSON-serializable object
// (no Map/Set) so cinema.cjs can snapshot/restore it with a simple spread.
'use strict';

const REACTION_KINDS = ['clap', 'laugh', 'gasp', 'heart', 'fire'];
const REACTION_RATE_MS = 1200;
const REACTION_WINDOW_MS = 15000;
const REACTION_WINDOW_MAX = 8;
const REACTION_TTL_MS = 6000;
const REACTION_LIST_MAX = 24;

const INTERMISSION_MIN_S = 15;
const INTERMISSION_MAX_S = 1800;

const READY_DURATION_MS = 20000;

const QUEUE_MAX = 12;
const QUEUE_MAX_PER_VIEWER = 2;
const SEARCH_LIMIT = 8;
const SEARCH_QUERY_MAX_LEN = 80;
const SEARCH_TTL_MS = 120000;

function createParty({ id, position, present, recordAction, report, jelly, runVoteTask, switchMovie, verifiedItem }) {
    function ensure(room) {
        return room.party ??= { queue: [], searches: {}, intermission: null, ready: null, reactions: [] };
    }

    function displayName(room, viewer) {
        return room.activity?.members.get(viewer.key) || (viewer === room.host ? 'Host' : 'Guest');
    }

    // ---------- Intermissions ----------

    function startIntermission(room, viewer, seconds) {
        if (viewer !== room.host || !present(room, viewer)) return 403;
        const party = ensure(room);
        if (party.intermission || room.poll || room.voteTask) return 409;
        if (!Number.isFinite(seconds)) return 400;
        seconds = Math.round(seconds);
        if (seconds < INTERMISSION_MIN_S || seconds > INTERMISSION_MAX_S) return 400;
        if (!room.paused) {
            room.position = position(room);
            room.paused = true;
            room.revision++;
            if (room.reporting) report(room, 'Progress');
        }
        const now = Date.now();
        party.intermission = { id: id(), startedAt: now, deadline: now + seconds * 1000, totalMs: seconds * 1000 };
        recordAction(room, viewer, `started a ${Math.max(1, Math.round(seconds / 60))}-minute intermission`);
        return 200;
    }

    function extendIntermission(room, viewer, seconds) {
        if (viewer !== room.host || !present(room, viewer)) return 403;
        const party = ensure(room);
        if (!party.intermission) return 404;
        if (!Number.isFinite(seconds) || seconds <= 0) return 400;
        seconds = Math.round(seconds);
        const totalMs = party.intermission.totalMs + seconds * 1000;
        if (totalMs > INTERMISSION_MAX_S * 1000) return 400;
        party.intermission.deadline += seconds * 1000;
        party.intermission.totalMs = totalMs;
        recordAction(room, viewer, `extended the intermission by ${seconds}s`);
        return 200;
    }

    // Anyone present can end an intermission early, matching the main Play control.
    // `viewer` is null for an automatic (deadline) end.
    function endIntermission(room, viewer) {
        const party = ensure(room);
        if (!party.intermission) return 404;
        if (viewer && !present(room, viewer)) return 403;
        party.intermission = null;
        if (room.paused) {
            room.paused = false;
            room.anchor = Date.now();
            room.revision++;
            if (room.reporting) report(room, 'Progress');
        }
        recordAction(room, viewer, viewer ? 'ended the intermission' : 'intermission ended');
        return 200;
    }

    // Lightweight hook for the main Play control: only clears the marker, leaving
    // the generic resume-from-room-position logic (already in cinema.cjs) to own
    // room.paused/anchor/report. Returns whether there was one to clear.
    function clearIntermission(room) {
        const party = room.party;
        if (!party?.intermission) return false;
        party.intermission = null;
        return true;
    }

    // ---------- Ready check ----------

    function startReady(room, viewer) {
        if (viewer !== room.host || !present(room, viewer)) return 403;
        const party = ensure(room);
        if (party.ready) return 409;
        party.ready = { id: id(), deadline: Date.now() + READY_DURATION_MS, answers: {} };
        recordAction(room, viewer, 'asked if everyone is ready');
        return 200;
    }

    function answerReady(room, viewer, ready) {
        if (!present(room, viewer)) return 403;
        const party = ensure(room);
        if (!party.ready) return 404;
        if (typeof ready !== 'boolean') return 400;
        party.ready.answers[viewer.key] = ready;
        return 200;
    }

    // `viewer` is null for an automatic (deadline) end.
    function endReady(room, viewer) {
        const party = ensure(room);
        if (!party.ready) return 404;
        if (viewer && (viewer !== room.host || !present(room, viewer))) return 403;
        const answers = Object.values(party.ready.answers);
        const yes = answers.filter(Boolean).length;
        party.ready = null;
        recordAction(room, viewer, `ready check ended (${yes}/${answers.length} ready)`);
        return 200;
    }

    // ---------- Queue ----------

    async function searchQueue(room, viewer, query) {
        if (!present(room, viewer)) return 403;
        if (typeof query !== 'string') return 400;
        query = query.trim();
        if (!query || query.length > SEARCH_QUERY_MAX_LEN) return 400;
        const host = room.host;
        if (!host?.auth || !host.userId) return 409;
        const party = ensure(room);
        const params = new URLSearchParams({ userId: host.userId, searchTerm: query, recursive: true,
            includeItemTypes: 'Movie', fields: 'PlayAccess', isMissing: false, limit: String(SEARCH_LIMIT) });
        let response;
        try { response = await jelly(`/Items?${params}`, host.auth); } catch { return 502; }
        if (room.host !== host) return 409;
        if (!response.ok) return 502;
        const data = await response.json();
        if (room.host !== host || !present(room, viewer)) return 409;
        const existing = new Set(party.queue.map(e => e.itemId));
        const results = data.Items
            .filter(item => item.Type === 'Movie' && item.PlayAccess === 'Full' && item.LocationType !== 'Virtual' &&
                item.RunTimeTicks > 0 && item.Id !== room.selection.itemId && !existing.has(item.Id))
            .slice(0, SEARCH_LIMIT)
            .map(item => ({ id: item.Id, title: item.Name, year: item.ProductionYear ?? null, posterId: item.Id }));
        party.searches[viewer.key] = { query, results, at: Date.now() };
        return 200;
    }

    async function addToQueue(room, viewer, itemId) {
        if (!present(room, viewer)) return 403;
        if (typeof itemId !== 'string' || !itemId) return 400;
        const party = ensure(room);
        if (party.queue.length >= QUEUE_MAX) return 409;
        if (party.queue.some(e => e.itemId === itemId)) return 409;
        if (party.queue.filter(e => e.suggestedKey === viewer.key).length >= QUEUE_MAX_PER_VIEWER) return 429;
        // Only an itemId the viewer actually saw in their own recent search result is
        // accepted: that keeps suggestions to titles the host can play, without ever
        // exposing a free-form library browse/listing endpoint.
        const cached = party.searches[viewer.key];
        const candidate = cached?.results.find(r => r.id === itemId);
        if (!candidate) return 403;
        const host = room.host;
        if (!host?.auth || !host.userId) return 409;
        const video = await verifiedItem(host.auth, host.userId, itemId);
        if (room.host !== host) return 409;
        if (!video || video.Type !== 'Movie' || !present(room, viewer)) return 403;
        if (party.queue.length >= QUEUE_MAX || party.queue.some(e => e.itemId === itemId) || room.selection.itemId === itemId) return 409;
        if (party.queue.filter(e => e.suggestedKey === viewer.key).length >= QUEUE_MAX_PER_VIEWER) return 429;
        party.queue.push({ id: id(), itemId, title: video.Name, year: video.ProductionYear ?? null, posterId: itemId,
            suggestedKey: viewer.key, suggestedBy: displayName(room, viewer), votes: [viewer.key], addedAt: Date.now() });
        recordAction(room, viewer, `suggested "${video.Name}"`);
        return 200;
    }

    function upvoteQueue(room, viewer, entryId) {
        if (!present(room, viewer)) return 403;
        const party = ensure(room);
        const entry = party.queue.find(e => e.id === entryId);
        if (!entry) return 404;
        const idx = entry.votes.indexOf(viewer.key);
        if (idx === -1) entry.votes.push(viewer.key);
        else entry.votes.splice(idx, 1);
        return 200;
    }

    function removeFromQueue(room, viewer, entryId) {
        const party = ensure(room);
        const idx = party.queue.findIndex(e => e.id === entryId);
        if (idx === -1) return 404;
        const entry = party.queue[idx];
        const isHost = viewer === room.host;
        if (!isHost && entry.suggestedKey !== viewer.key) return 403;
        if (!present(room, viewer)) return 403;
        party.queue.splice(idx, 1);
        recordAction(room, viewer, isHost && entry.suggestedKey !== viewer.key ?
            `removed "${entry.title}" from the queue` : `withdrew "${entry.title}"`);
        return 200;
    }

    // Host-only moderation: pick a queued suggestion to play right now. Serialized
    // through runVoteTask so it can never race a poll/vote transition.
    async function playFromQueue(room, viewer, entryId) {
        if (viewer !== room.host || !present(room, viewer)) return 403;
        if (room.voteTask || room.poll) return 409;
        const party = ensure(room);
        const idx = party.queue.findIndex(e => e.id === entryId);
        if (idx === -1) return 404;
        const entry = party.queue[idx];
        await runVoteTask(room, switchMovie(room, { id: entry.itemId, title: entry.title, year: entry.year, posterId: entry.posterId }));
        if (room.selection.itemId !== entry.itemId) {
            recordAction(room, viewer, `could not start "${entry.title}"`);
            return 409;
        }
        party.queue = party.queue.filter(e => e !== entry);
        return 200;
    }

    // ---------- Reactions ----------

    function react(room, viewer, kind) {
        if (!present(room, viewer)) return 403;
        if (!REACTION_KINDS.includes(kind)) return 400;
        const party = ensure(room);
        const now = Date.now();
        const times = (viewer.partyReactionTimes ?? []).filter(t => now - t < REACTION_WINDOW_MS);
        if (times.length && now - times[times.length - 1] < REACTION_RATE_MS) return 429;
        if (times.length >= REACTION_WINDOW_MAX) return 429;
        times.push(now);
        viewer.partyReactionTimes = times;
        party.reactions.push({ id: id(), kind, by: displayName(room, viewer), at: now });
        if (party.reactions.length > REACTION_LIST_MAX) party.reactions.splice(0, party.reactions.length - REACTION_LIST_MAX);
        return 200;
    }

    // ---------- Lifecycle ----------

    // Call once per room tick (same cadence as cinema.cjs's own tick()): expires a
    // due intermission or ready check, and prunes stale reactions/search caches.
    function tick(room) {
        const party = room.party;
        if (!party) return;
        const now = Date.now();
        if (party.intermission && now >= party.intermission.deadline) endIntermission(room, null);
        if (party.ready && now >= party.ready.deadline) endReady(room, null);
        if (party.reactions.length) {
            const cutoff = now - REACTION_TTL_MS;
            const kept = party.reactions.filter(r => r.at > cutoff);
            if (kept.length !== party.reactions.length) party.reactions = kept;
        }
        for (const key of Object.keys(party.searches)) {
            if (now - party.searches[key].at > SEARCH_TTL_MS) delete party.searches[key];
        }
    }

    // Call from a full releaseHost()/selection-ending path: the queue and searches
    // were authorized against the departing host's library and session.
    function reset(room) {
        room.party = { queue: [], searches: {}, intermission: null, ready: null, reactions: [] };
    }

    // Call from a light host swap that keeps the same selection playing: only the
    // per-viewer search cache is scoped to the old host's library. Queue entries are
    // left in place; they're re-verified against the new host at queue:play time.
    function onHostChanged(room) {
        if (room.party) room.party.searches = {};
    }

    function view(room, viewer) {
        const party = ensure(room);
        const now = Date.now();
        const queue = [...party.queue]
            .sort((a, b) => b.votes.length - a.votes.length || a.addedAt - b.addedAt)
            .map(e => ({ id: e.id, itemId: e.itemId, title: e.title, year: e.year, posterId: e.posterId,
                votes: e.votes.length, mine: e.votes.includes(viewer.key), suggestedBy: e.suggestedBy,
                mineSuggested: e.suggestedKey === viewer.key }));
        const search = party.searches[viewer.key];
        const ready = party.ready && { id: party.ready.id, remainingMs: Math.max(0, party.ready.deadline - now),
            answered: Object.keys(party.ready.answers).length, ready: Object.values(party.ready.answers).filter(Boolean).length,
            mine: party.ready.answers[viewer.key] ?? null };
        const intermission = party.intermission && { id: party.intermission.id,
            remainingMs: Math.max(0, party.intermission.deadline - now), totalMs: party.intermission.totalMs };
        return {
            isHost: viewer === room.host,
            queue, queueFull: party.queue.length >= QUEUE_MAX,
            mySuggestions: party.queue.filter(e => e.suggestedKey === viewer.key).length, maxSuggestions: QUEUE_MAX_PER_VIEWER,
            search: search ? { query: search.query, results: search.results } : null,
            intermission, ready,
            reactionKinds: REACTION_KINDS,
            reactions: party.reactions.map(r => ({ id: r.id, kind: r.kind, by: r.by, at: r.at })),
        };
    }

    async function action(room, viewer, action, body = {}) {
        ensure(room);
        switch (action) {
            case 'party:intermission:start': return startIntermission(room, viewer, body.seconds);
            case 'party:intermission:extend': return extendIntermission(room, viewer, body.seconds);
            case 'party:intermission:resume': return endIntermission(room, viewer);
            case 'party:ready:start': return startReady(room, viewer);
            case 'party:ready:answer': return answerReady(room, viewer, body.ready);
            case 'party:ready:end': return endReady(room, viewer);
            case 'party:queue:search': return searchQueue(room, viewer, body.query);
            case 'party:queue:add': return addToQueue(room, viewer, body.itemId);
            case 'party:queue:upvote': return upvoteQueue(room, viewer, body.id);
            case 'party:queue:remove': return removeFromQueue(room, viewer, body.id);
            case 'party:queue:play': return playFromQueue(room, viewer, body.id);
            case 'party:react': return react(room, viewer, body.kind);
            default: return undefined;
        }
    }

    return { view, action, tick, reset, onHostChanged, clearIntermission, REACTION_KINDS };
}

module.exports = { createParty, REACTION_KINDS };
