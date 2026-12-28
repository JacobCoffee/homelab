const base = 'http://seerr.media.svc.cluster.local:5055/api/v1';

async function seerr(path, body) {
    return fetch(base + path, {
        method: body ? 'POST' : 'GET', headers: { 'X-Api-Key': process.env.SEERR_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(12000), redirect: 'error',
    });
}

async function search(query, { kind, season }) {
    const response = await seerr(`/search?query=${encodeURIComponent(query)}&page=1`);
    if (!response.ok) throw new Error('Seerr search failed');
    const { results } = await response.json();
    const choices = [];
    for (const item of results) {
        if (item.mediaType !== kind || !Number.isSafeInteger(item.id) || item.mediaInfo?.status === 6) continue;
        const title = kind === 'tv' ? item.name : item.title;
        if (!title) continue;
        const year = (item.firstAirDate || item.releaseDate)?.slice(0, 4);
        const label = year ? `${title} (${year})` : title;
        choices.push({ kind, mediaId: item.id, season, label,
            id: kind === 'tv' ? `${item.id}:${season}` : String(item.id),
            detail: kind === 'tv' ? `Season ${season} only · ${item.overview || 'TV series'}` : item.overview || 'Movie' });
    }
    return choices;
}

async function submit({ kind, mediaId, season }) {
    const info = await seerr(`/${kind}/${mediaId}`);
    if (!info.ok) return { status: 'failed', detail: 'Could not verify the title in Seerr.' };
    const { mediaInfo, seasons } = await info.json();
    if (mediaInfo?.status === 6) return { status: 'failed', detail: 'This title is blocked in Seerr.' };
    const body = { mediaType: kind, mediaId, is4k: false };
    let status = mediaInfo?.status;
    if (kind === 'tv') {
        if (!seasons?.some(s => s.seasonNumber === season && s.episodeCount > 0)) {
            return { status: 'failed', detail: `No episodes found for season ${season}. Try another season.` };
        }
        body.seasons = [season];
        status = mediaInfo?.seasons?.find(s => s.seasonNumber === season)?.status;
    }
    if (status === 5) return { status: 'available', detail: 'Already in Jellyfin. Use /watch to start a screening.' };
    if ([2, 3, 4].includes(status)) return { status: 'duplicate', detail: 'Already requested or partially available in Jellyfin.' };

    const response = await seerr('/request', body);
    if (response.status === 201) {
        const request = await response.json();
        if (request.status === 1) return { status: 'pending', detail: 'Waiting for approval in Seerr.' };
        if (request.status === 2) return { status: 'queued', detail: 'Seerr accepted your request. Use /watch after the download reaches Jellyfin.' };
        if (request.status === 5) return { status: 'available', detail: 'Already available. Start it with /watch.' };
    } else {
        await response.body?.cancel();
        if ([202, 409].includes(response.status)) return { status: 'duplicate', detail: 'Seerr already has this request.' };
    }
    return { status: 'failed', detail: 'Seerr could not queue this title.' };
}

module.exports = { search, submit };
