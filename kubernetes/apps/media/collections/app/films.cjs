'use strict';

const MAX_EXPECTED_IDS = 300;
const MCU = { id: 'mcu', name: 'Marvel Cinematic Universe (MCU)' };
const isCollectionId = id => id === MCU.id || (Number.isSafeInteger(id) && id > 0);

async function loadCollection(seerr, id) {
    if (id !== MCU.id) return seerr(`/collection/${id}`);

    // TMDB assigns only one sequel collection per film. The MCU keyword spans
    // those series and standalone films, but also matches shorts and specials.
    const today = new Date().toISOString().slice(0, 10);
    const query = `/discover/movies?keywords=180547&sortBy=primary_release_date.asc&withRuntimeGte=90&primaryReleaseDateLte=${today}`;
    const parts = [];
    for (let page = 1; ; page++) {
        const data = await seerr(`${query}&page=${page}`);
        if (data.page !== page || !Number.isInteger(data.totalPages) || data.totalPages < page ||
            data.totalResults > MAX_EXPECTED_IDS || !data.results?.length) {
            throw new Error('Unexpected MCU discovery results');
        }
        parts.push(...data.results);
        if (page === data.totalPages) {
            if (parts.length !== data.totalResults) throw new Error('Incomplete MCU discovery results');
            break;
        }
    }
    const cover = parts.find(movie => movie.id === 299534) ?? parts[0]; // Avengers: Endgame
    return {
        ...MCU, parts, posterPath: cover.posterPath, backdropPath: cover.backdropPath,
        overview: 'Released MCU feature films in release order, including standalone movies. Excludes TV series, shorts and specials.',
    };
}

function movieStatus(mediaInfo) {
    if (!mediaInfo) return 'missing';
    const { status, status4k } = mediaInfo;
    if (status === 6 || status4k === 6) return 'blocked';
    if (status === 5 || status4k === 5) return 'available';
    if ([2, 3, 4].includes(status) || [2, 3, 4].includes(status4k)) return 'queued';
    return 'missing'; // 1 unknown, 7 deleted: eligible again
}

function describe(collection) {
    if (!collection || !isCollectionId(collection.id) || !Array.isArray(collection.parts)) return null;

    const genreIds = new Set();
    const movies = [];
    const seen = new Set();
    const counts = { available: 0, queued: 0, blocked: 0, missing: 0 };
    let popularity = 0;
    for (const part of collection.parts) {
        if (!part || part.mediaType !== 'movie' || part.adult) continue;
        if (!Number.isSafeInteger(part.id) || part.id <= 0 || !part.title || seen.has(part.id)) continue;
        seen.add(part.id);
        const status = movieStatus(part.mediaInfo);
        counts[status]++;
        if (Number.isFinite(part.popularity)) popularity = Math.max(popularity, part.popularity);
        for (const genreId of part.genreIds || []) genreIds.add(genreId);
        movies.push({
            id: part.id,
            title: part.title,
            releaseDate: part.releaseDate ?? null,
            posterPath: part.posterPath ?? null,
            status,
        });
    }
    if (movies.length === 0) return null;

    return {
        id: collection.id,
        name: collection.name ?? null,
        posterPath: collection.posterPath ?? null,
        backdropPath: collection.backdropPath ?? null,
        overview: collection.overview ?? null,
        genreIds: [...genreIds].sort((a, b) => a - b),
        popularity,
        available: counts.available,
        total: movies.length,
        missing: counts.missing,
        queued: counts.queued,
        blocked: counts.blocked,
        movies,
    };
}

function validateRequestInput(id, expectedIds) {
    const valid = value => Number.isSafeInteger(value) && value > 0;
    if (!isCollectionId(id) || !Array.isArray(expectedIds) || !expectedIds.length ||
        expectedIds.length > MAX_EXPECTED_IDS || !expectedIds.every(valid)) {
        throw Object.assign(new Error('Invalid movie selection'), { status: 400 });
    }
}

function createRequester({ seerr, remember }) {
    let active = null; // { key, promise }

    async function verifyAndRequest(movieId) {
        let info;
        try {
            info = await seerr(`/movie/${movieId}`);
        } catch {
            return 'failed';
        }
        if (info?.id !== movieId) return 'failed';
        if (info.adult || movieStatus(info.mediaInfo) !== 'missing') return 'skipped';
        try {
            const result = await seerr('/request', { mediaType: 'movie', mediaId: movieId, is4k: false });
            return [1, 2, 5].includes(result?.status) ? 'requested' : 'failed';
        } catch (error) {
            return error.status === 409 ? 'skipped' : 'failed';
        }
    }

    async function run(id, uniqueExpectedIds) {
        const initial = await loadCollection(seerr, id);
        const initialSummary = describe(initial);
        if (!initialSummary || initialSummary.id !== id) {
            const error = new Error('Collection not found or has no eligible movies');
            error.status = 404;
            throw error;
        }

        const eligible = initialSummary.movies
            .filter(movie => movie.status === 'missing' && uniqueExpectedIds.has(movie.id))
            .map(movie => movie.id);
        const eligibleSet = new Set(eligible);
        const skipped = [...uniqueExpectedIds].filter(movieId => !eligibleSet.has(movieId));

        const requested = [];
        const failed = [];
        for (const movieId of eligible) {
            const outcome = await verifyAndRequest(movieId);
            if (outcome === 'requested') requested.push(movieId);
            else if (outcome === 'failed') failed.push(movieId);
            else skipped.push(movieId);
        }

        // Seerr's collection view may lag its request responses. Do not offer
        // a second download just because that last read failed or is stale.
        const refreshed = await loadCollection(seerr, id).catch(() => null);
        const collection = refreshed?.id === id ? describe(refreshed) ?? initialSummary : initialSummary;
        const accepted = new Set(requested);
        for (const movie of collection.movies) {
            if (movie.status !== 'missing' || !accepted.has(movie.id)) continue;
            movie.status = 'queued';
            collection.missing--;
            collection.queued++;
        }
        remember(collection);

        return { collection, requested, failed, skipped };
    }

    return async function request(id, expectedIds) {
        validateRequestInput(id, expectedIds);
        const uniqueExpectedIds = new Set(expectedIds);
        const key = `${id}:${[...uniqueExpectedIds].sort((a, b) => a - b).join(',')}`;

        if (active) {
            if (active.key === key) return active.promise;
            const error = new Error('Another bulk request is already in progress');
            error.status = 409;
            throw error;
        }

        const promise = run(id, uniqueExpectedIds).finally(() => {
            if (active && active.key === key) active = null;
        });
        active = { key, promise };
        return promise;
    };
}

module.exports = { describe, createRequester, loadCollection, isCollectionId, MCU };
