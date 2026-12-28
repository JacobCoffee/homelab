// Host opt-in auto-next for episodes: a countdown before the next episode starts
// (cancellable by anyone present), best-effort prebuffering of that next episode so
// the switch feels instant, and metadata (chapters, Jellyfin media segments for
// intro/credits skipping, Trickplay hover-scrub tiles) for the current title. The
// metadata applies to movies too; only the auto-next countdown/prebuffer is
// episode-only (there's no "next" to advance to for a movie).
//
// Per-episode state lives under room.autoplay, a plain JSON-serializable object
// (mirrors room.party's convention) so cinema.cjs can snapshot/restore it with a
// simple spread; it resets itself whenever room.selection.itemId changes. The two
// in-flight fetches (metadata, prebuffer warm-up) are tracked in module-local
// WeakMaps, not on room.autoplay, since Promises aren't serializable and don't need
// to survive a restart.
'use strict';

const { buildQuery, DEFAULT_QUALITY } = require('./video.cjs');

// How long before the episode's natural end to start warming the next one's
// Jellyfin transcode job. Wider than the countdown window so the job has a head
// start by the time playback actually switches.
const PREBUFFER_WINDOW_S = 45;
// How long before the natural end the "next episode in Ns" countdown is shown
// (and can be cancelled) when auto-next is on.
const ADVANCE_WINDOW_S = 12;
const SEGMENT_TYPES = ['Intro', 'Outro', 'Recap', 'Preview', 'Commercial'];
// Same manifest-line validation video.cjs applies before trusting a relative URL
// Jellyfin handed back; the prebuffer walk (master -> main -> first segment) must
// never fetch something other than the two shapes Jellyfin's dynamic HLS produces.
const MAIN_PLAYLIST = /^main\.m3u8$/;
const SEGMENT = /^hls1\/[\w-]+\/\d+\.ts$/;

// Finds the first non-comment manifest line whose path matches `allowed`, split
// into its path and (possibly empty) query string. Returns null if the manifest
// is empty or the first reference doesn't match the expected shape.
function firstTarget(text, allowed) {
    for (const raw of text.split('\n')) {
        const line = raw.replace(/\r$/, '').trim();
        if (!line || line.startsWith('#')) continue;
        const path = line.split('?', 1)[0];
        return allowed.test(path) ? { path, query: line.slice(path.length) } : null;
    }
    return null;
}

function createEpisodes({ id, position, present, recordAction, jelly, adjacent, changeEpisode, runVoteTask, mediaTracks }) {
    const pendingMeta = new WeakMap();
    const pendingWarm = new WeakMap();

    function ensure(room) {
        return room.autoplay ??= { autoNext: false, itemId: null, cancelled: false, triggered: false, meta: null, warm: null };
    }

    // Resets per-episode fields (cancellation, countdown trigger, cached metadata,
    // prebuffer) whenever the room has moved to a different episode. The host's
    // autoNext preference itself is not touched here; it carries across episodes.
    function sync(room) {
        const state = ensure(room);
        const itemId = room.selection?.itemId ?? null;
        if (state.itemId !== itemId) {
            state.itemId = itemId;
            state.cancelled = false;
            state.triggered = false;
            state.meta = null;
            state.warm = null;
            pendingMeta.delete(room);
            pendingWarm.delete(room);
        }
        return state;
    }

    function remaining(room) {
        return Math.max(0, room.selection.duration - position(room));
    }

    async function loadMeta(itemId, host) {
        const empty = { chapters: [], segments: {}, trickplay: null };
        if (!host?.auth || !host.userId) return empty;
        const params = new URLSearchParams({ userId: host.userId, ids: itemId, recursive: true,
            includeItemTypes: 'Movie,Episode', fields: 'Chapters,Trickplay,MediaSources', isMissing: false });
        const segParams = new URLSearchParams();
        for (const type of SEGMENT_TYPES) segParams.append('includeSegmentTypes', type);
        let itemsRes, segRes;
        try {
            [itemsRes, segRes] = await Promise.all([
                jelly(`/Items?${params}`, host.auth),
                jelly(`/MediaSegments/${itemId}?${segParams}`, host.auth),
            ]);
        } catch { return empty; }
        let chapters = [], trickplay = null, duration = null;
        if (itemsRes.ok) {
            const video = (await itemsRes.json().catch(() => null))?.Items?.find(item => item.Id === itemId);
            if (video) {
                duration = video.RunTimeTicks ? video.RunTimeTicks / 10000000 : null;
                const mediaSourceId = video.MediaSources?.[0]?.Id || itemId;
                chapters = (video.Chapters ?? [])
                    .map((c, index) => ({ index, start: c.StartPositionTicks / 10000000, name: c.Name || `Chapter ${index + 1}` }))
                    .filter(c => Number.isFinite(c.start) && c.start >= 0);
                const widths = Object.keys(video.Trickplay?.[mediaSourceId] ?? {}).map(Number).filter(Number.isFinite);
                if (widths.length) {
                    // Smallest available resolution: a hover preview tile is tiny on
                    // screen, and this is lightest on bandwidth.
                    const width = Math.min(...widths);
                    const info = video.Trickplay[mediaSourceId][String(width)];
                    if (info) trickplay = { width, height: info.Height, tileWidth: info.TileWidth, tileHeight: info.TileHeight,
                        interval: info.Interval, thumbnailCount: info.ThumbnailCount, mediaSourceId };
                }
            }
        }
        let segments = {};
        if (segRes.ok) {
            const items = (await segRes.json().catch(() => null))?.Items ?? [];
            for (const seg of items) {
                const start = seg.StartTicks / 10000000, end = seg.EndTicks / 10000000;
                if (!(end > start)) continue;
                const key = String(seg.Type || '').toLowerCase();
                if (!key || key === 'unknown') continue;
                if (!segments[key] || end - start > segments[key].end - segments[key].start) segments[key] = { start, end };
            }
        }
        // This deployment doesn't run Trickplay/media-segment generation for every
        // library, but chapter markers named exactly "Intro"/"Credits" are common
        // (and present here). When MediaSegments has no intro/outro, fall back to
        // the span between that chapter and the next one (or the title's end).
        if (chapters.length) {
            const bounded = chapters.map((c, i) => ({ ...c, end: i + 1 < chapters.length ? chapters[i + 1].start : duration }));
            const fallback = (pattern, key) => {
                if (segments[key]) return;
                const chapter = bounded.find(c => pattern.test(c.name.trim()));
                if (chapter && chapter.end > chapter.start) segments[key] = { start: chapter.start, end: chapter.end };
            };
            fallback(/^intro$/i, 'intro');
            fallback(/^credits?$/i, 'outro');
        }
        return { chapters, segments, trickplay };
    }

    function triggerMeta(room, state) {
        if (state.meta || pendingMeta.has(room)) return;
        const itemId = state.itemId;
        const host = room.host;
        const task = loadMeta(itemId, host).then(meta => {
            if (room.autoplay === state && state.itemId === itemId) state.meta = meta;
        }).finally(() => { if (pendingMeta.get(room) === task) pendingMeta.delete(room); });
        pendingMeta.set(room, task);
    }

    // Best-effort: fetches the next episode's metadata, then walks the exact same
    // master -> main -> first segment path real playback takes (same deviceId,
    // playSessionId and quality profile a viewer's rendition() would pick), so
    // Jellyfin's transcode job is already running by the time the switch happens.
    // A manifest/main.m3u8 request alone doesn't reliably start transcoding on every
    // Jellyfin build; requesting one small leading segment does, at the cost of
    // fetching (and discarding) that one segment's bytes.
    async function warmNext(room, state, nextId) {
        const host = room.host;
        if (!host?.auth || !host.userId) return;
        const params = new URLSearchParams({ userId: host.userId, ids: nextId, recursive: true,
            includeItemTypes: 'Episode', fields: 'PlayAccess,MediaStreams', isMissing: false });
        let result;
        try { result = await jelly(`/Items?${params}`, host.auth); } catch { return; }
        if (!result.ok || room.host !== host) return;
        const episode = (await result.json().catch(() => null))?.Items?.find(item => item.Id === nextId);
        if (!episode || episode.PlayAccess !== 'Full' || !episode.RunTimeTicks) return;
        const tracks = mediaTracks(episode);
        const deviceId = id(), playSessionId = id();
        const quality = host.quality ?? DEFAULT_QUALITY;
        const opts = { itemId: nextId, deviceId, playSessionId, audioIndex: tracks.defaultAudio ?? null, subtitleIndex: undefined, quality };
        try {
            const master = await jelly(`/Videos/${nextId}/master.m3u8?${buildQuery(opts, 'master')}`, host.auth);
            if (!master.ok) return;
            const main = firstTarget(await master.text(), MAIN_PLAYLIST);
            if (!main) return;
            const mainRes = await jelly(`/Videos/${nextId}/${main.path}?${buildQuery(opts, 'sub', main.query)}`, host.auth);
            if (!mainRes.ok) return;
            const segment = firstTarget(await mainRes.text(), SEGMENT);
            if (!segment) return;
            const segRes = await jelly(`/Videos/${nextId}/${segment.path}?${buildQuery(opts, 'sub', segment.query)}`, host.auth);
            if (segRes.ok) await segRes.arrayBuffer().catch(() => {});
        } catch { /* warm-up is best-effort; a cold switch still works */ }
        if (room.host === host && room.autoplay === state && adjacent(room, 1) === nextId) {
            state.warm = { itemId: nextId, deviceId, playSessionId, audioIndex: tracks.defaultAudio ?? null, subtitleIndex: undefined,
                quality, at: Date.now() };
        }
    }

    function triggerWarm(room, state) {
        if (state.warm || pendingWarm.has(room)) return;
        const nextId = adjacent(room, 1);
        if (!nextId) return;
        const task = warmNext(room, state, nextId).finally(() => { if (pendingWarm.get(room) === task) pendingWarm.delete(room); });
        pendingWarm.set(room, task);
    }

    // Call once per room tick (same cadence as cinema.cjs's own tick()), before its
    // generic "paused at the end" handling: loads this title's metadata (movie or
    // episode), prebuffers the next episode as it approaches, and performs the actual
    // auto-advance once the countdown reaches zero. Returns a promise (to await) only
    // while advancing. If changeEpisode ever fails, `triggered` is left set so this
    // never retries on every poll; the room falls back to cinema.cjs's own generic
    // end-of-title handling instead.
    function tick(room) {
        if (!room.host || !room.selection || room.restoring) return;
        const state = sync(room);
        triggerMeta(room, state);
        if (!room.selection.episode) return;
        const hasNext = Boolean(adjacent(room, 1));
        if (!hasNext) { state.warm = null; return; }
        const busy = room.paused || Boolean(room.poll) || Boolean(room.voteTask);
        const rem = remaining(room);
        if (!busy && rem <= PREBUFFER_WINDOW_S) triggerWarm(room, state);
        if (!state.autoNext || state.cancelled || state.triggered || busy) return;
        if (rem > 0) return;
        state.triggered = true;
        const host = room.host, revision = room.revision;
        return runVoteTask(room, changeEpisode(room, host, 1, revision));
    }

    function view(room, viewer) {
        if (!room.selection) return { active: false };
        const state = sync(room);
        const isEpisode = Boolean(room.selection.episode);
        const hasNext = isEpisode && Boolean(adjacent(room, 1));
        const rem = isEpisode ? remaining(room) : 0;
        const pending = isEpisode && state.autoNext && hasNext && !state.cancelled && !state.triggered &&
            !room.paused && !room.poll && !room.voteTask && rem <= ADVANCE_WINDOW_S;
        return {
            active: true,
            episodeMode: isEpisode,
            host: viewer === room.host,
            autoNext: isEpisode && state.autoNext,
            hasNext,
            countdown: pending ? { secondsLeft: Math.ceil(rem) } : null,
            chapters: state.meta?.chapters ?? [],
            segments: state.meta?.segments ?? {},
            trickplay: state.meta?.trickplay ?? null,
        };
    }

    function action(room, viewer, action, body = {}) {
        if (!room.selection?.episode) return undefined;
        const state = sync(room);
        if (action === 'episode:autoNext') {
            if (viewer !== room.host || !present(room, viewer)) return 403;
            if (typeof body.allow !== 'boolean') return 400;
            state.autoNext = body.allow;
            if (!state.autoNext) state.cancelled = false;
            recordAction(room, viewer, body.allow ? 'turned on auto-play' : 'turned off auto-play');
            return 200;
        }
        if (action === 'episode:cancelNext') {
            if (!present(room, viewer)) return 403;
            if (!state.autoNext || state.cancelled || state.triggered || remaining(room) > ADVANCE_WINDOW_S) return 409;
            state.cancelled = true;
            recordAction(room, viewer, 'cancelled the next episode');
            return 200;
        }
        return undefined;
    }

    // Call from releaseHost()/a full selection change: the autoNext preference and
    // any in-flight metadata/prebuffer belonged to the departing host's session.
    function reset(room) {
        room.autoplay = { autoNext: false, itemId: null, cancelled: false, triggered: false, meta: null, warm: null };
        pendingMeta.delete(room);
        pendingWarm.delete(room);
    }

    // A warmed rendition for itemId, if one is ready. Intended to be consumed once
    // from inside changeEpisode right after resetStreams(room, mediaTracks(episode)):
    // seed room.tracks.encodings with it so the viewer's first rendition() lookup
    // reuses the already-warming Jellyfin job instead of starting a cold one.
    function getWarm(room, itemId) {
        const warm = room.autoplay?.warm;
        return warm && warm.itemId === itemId ? warm : null;
    }

    function clearWarm(room) {
        if (room.autoplay) room.autoplay.warm = null;
    }

    return { view, action, tick, reset, getWarm, clearWarm };
}

module.exports = { createEpisodes };
