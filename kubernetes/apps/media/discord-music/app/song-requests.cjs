'use strict';

// Lidarr searches releases, not recordings. Resolve the requested song to
// MusicBrainz releases first, then send only the confirmed group to Lidarr.

const LIDARR_URL = (process.env.LIDARR_URL || 'http://lidarr.media.svc.cluster.local:8686').replace(/\/+$/, '');
const LIDARR_API_KEY = process.env.LIDARR_API_KEY;
const MB_BASE = 'https://musicbrainz.org/ws/2';
const MB_USER_AGENT = 'PatchMusicRequests/1.0 (+https://github.com/JacobCoffee/homelab)';

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// --- MusicBrainz: rate-limited (their service asks for <=1 req/sec per IP) ---

let mbQueue = Promise.resolve();
function mbSerialize(fn) {
    const run = mbQueue.then(fn);
    mbQueue = run.then(() => sleep(1100), () => sleep(1100));
    return run;
}

function escapeLucene(value) {
    return String(value).replace(/([+\-!(){}[\]^"~*?:\\/&|])/g, '\\$1');
}

function quote(value) {
    return `"${escapeLucene(value)}"`;
}

async function mbRequest(path, params) {
    const url = new URL(MB_BASE + path);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    for (let attempt = 1; attempt <= 4; attempt++) {
        const res = await mbSerialize(() => fetch(url, {
            headers: { 'User-Agent': MB_USER_AGENT, Accept: 'application/json' },
            signal: AbortSignal.timeout(8000), redirect: 'error',
        }));
        if (res.ok) return res.json();
        await res.body?.cancel();
        // 503 is MusicBrainz's standard "busy, back off and retry" response.
        if ((res.status === 503 || res.status === 429) && attempt < 4) {
            await sleep(1500 * attempt);
            continue;
        }
        throw new Error(`MusicBrainz returned ${res.status}`);
    }
    throw new Error('MusicBrainz did not respond after retries');
}

function mbSearchRecordings(title, artist, limit) {
    const parts = [`recording:${quote(title)}`, `AND artist:${quote(artist)}`,
        'AND status:official', 'AND NOT secondarytype:live', 'AND NOT secondarytype:compilation'];
    return mbRequest('/recording', { query: parts.join(' '), fmt: 'json', limit: String(limit) });
}

function mbSearchSingleReleaseGroup(title, artist) {
    const parts = [`release-group:${quote(title)}`, `AND artist:${quote(artist)}`,
        'AND primarytype:single', 'AND status:official'];
    return mbRequest('/release-group', { query: parts.join(' '), fmt: 'json', limit: '3' });
}

function mbReleaseGroupReleases(releaseGroupId) {
    return mbRequest(`/release-group/${releaseGroupId}`, { inc: 'releases', fmt: 'json' });
}

function normalize(value) {
    return String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Lower is better: official, studio, single-over-album.
function containerRank(release, releaseGroup) {
    let rank = 0;
    if (release.status !== 'Official') rank += 100;
    const secondary = releaseGroup['secondary-types'] || [];
    if (secondary.includes('Live')) rank += 50;
    if (secondary.includes('Compilation')) rank += 40;
    if (secondary.includes('Remix')) rank += 20;
    if (secondary.includes('Soundtrack')) rank += 10;
    switch (releaseGroup['primary-type']) {
        case 'Single': break;
        case 'EP': rank += 5; break;
        case 'Album': rank += 8; break;
        default: rank += 30;
    }
    return rank;
}

function pickRelease(releases) {
    // Prefer an official non-promotional release so we don't end up pinning a
    // promo-only pressing that no indexer will ever have.
    const official = releases.filter(release => release.status === 'Official');
    const pool = official.length ? official : releases;
    return pool.slice().sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999'))[0];
}

function candidateFromRecording(recording, release, releaseGroup) {
    const credit = (release['artist-credit'] || recording['artist-credit'] || [])[0];
    if (!credit) return null;
    return {
        trackTitle: recording.title,
        artistMbid: credit.artist.id,
        artistName: credit.artist.name,
        releaseGroupMbid: releaseGroup.id,
        releaseMbid: release.id,
        albumTitle: releaseGroup.title,
        albumType: releaseGroup['primary-type'] || 'Album',
        releaseDate: release.date || '',
        rank: containerRank(release, releaseGroup),
        score: recording.score || 0,
    };
}

async function findDedicatedSingle(title, artist) {
    let groups;
    try {
        groups = (await mbSearchSingleReleaseGroup(title, artist))['release-groups'] || [];
    } catch {
        return null;
    }
    const wanted = normalize(title);
    const match = groups.find(group => group.score >= 90 && normalize(group.title) === wanted);
    if (!match) return null;
    let detail;
    try {
        detail = await mbReleaseGroupReleases(match.id);
    } catch {
        return null;
    }
    const releases = detail.releases || [];
    if (!releases.length) return null;
    const release = pickRelease(releases);
    const credit = match['artist-credit'][0];
    return {
        trackTitle: title,
        artistMbid: credit.artist.id,
        artistName: credit.artist.name,
        releaseGroupMbid: match.id,
        releaseMbid: release.id,
        albumTitle: match.title,
        albumType: 'Single',
        releaseDate: match['first-release-date'] || release.date || '',
        rank: 0,
        score: 100,
    };
}

/**
 * Search for a song by title (and artist, strongly recommended via
 * options.artist) across the real MusicBrainz catalog. Returns choices that
 * each point at one specific release (single or album) containing the track.
 */
async function search(query, options = {}) {
    const title = String(query || '').trim();
    if (title.length < 1 || title.length > 200) return [];
    const artist = typeof options.artist === 'string' ? options.artist.trim() : '';
    if (!artist) return [];
    const limit = Math.min(Math.max(Number(options.limit) || 6, 1), 10);

    const [recordingData, dedicatedSingle] = await Promise.all([
        mbSearchRecordings(title, artist, 25),
        findDedicatedSingle(title, artist),
    ]);

    const byContainer = new Map();
    for (const recording of recordingData.recordings || []) {
        for (const release of recording.releases || []) {
            const releaseGroup = release['release-group'];
            if (!releaseGroup) continue;
            const candidate = candidateFromRecording(recording, release, releaseGroup);
            if (!candidate) continue;
            const existing = byContainer.get(releaseGroup.id);
            if (!existing || candidate.rank < existing.rank ||
                (candidate.rank === existing.rank && candidate.score > existing.score)) {
                byContainer.set(releaseGroup.id, candidate);
            }
        }
    }
    if (dedicatedSingle) byContainer.set(dedicatedSingle.releaseGroupMbid, dedicatedSingle);

    const candidates = [...byContainer.values()]
        .sort((a, b) => a.rank - b.rank || b.score - a.score || a.releaseDate.localeCompare(b.releaseDate))
        .slice(0, limit);

    return candidates.map(candidate => {
        const year = candidate.releaseDate ? candidate.releaseDate.slice(0, 4) : '';
        const kind = candidate.albumType === 'Single' ? 'single' : candidate.albumType === 'EP' ? 'EP' : 'album';
        return {
            id: candidate.releaseGroupMbid,
            label: `${candidate.trackTitle} — ${candidate.artistName}`,
            detail: `From the ${kind} "${candidate.albumTitle}"${year ? ` (${year})` : ''}`,
            trackTitle: candidate.trackTitle,
            artistMbid: candidate.artistMbid,
            artistName: candidate.artistName,
            releaseGroupMbid: candidate.releaseGroupMbid,
            releaseMbid: candidate.releaseMbid,
            albumTitle: candidate.albumTitle,
            albumType: candidate.albumType,
        };
    });
}

// --- Lidarr ---

async function lidarrRequest(path, init = {}) {
    if (!LIDARR_API_KEY) throw new Error('Lidarr is not configured');
    const res = await fetch(LIDARR_URL + path, {
        ...init,
        headers: { 'X-Api-Key': LIDARR_API_KEY, 'Content-Type': 'application/json', ...(init.headers || {}) },
        signal: AbortSignal.timeout(10000), redirect: 'error',
    });
    if (!res.ok) throw new Error(`Lidarr returned ${res.status} for ${path}`);
    if (res.status === 204) return null;
    return res.json();
}

function monitorAlbum(album, releaseMbid) {
    const body = { ...album, monitored: true };
    if (releaseMbid && Array.isArray(album.releases) && album.releases.some(r => r.foreignReleaseId === releaseMbid)) {
        body.anyReleaseOk = false;
        body.releases = album.releases.map(release => ({ ...release, monitored: release.foreignReleaseId === releaseMbid }));
    }
    return body;
}

function albumIsComplete(album) {
    const stats = album.statistics;
    return !!stats && stats.trackCount > 0 && stats.trackFileCount >= stats.trackCount;
}

async function submit({ releaseGroupMbid, releaseMbid }) {
    const existing = await lidarrRequest(`/api/v1/album?foreignAlbumId=${encodeURIComponent(releaseGroupMbid)}`);
    const album = existing.find(a => a.foreignAlbumId === releaseGroupMbid);
    if (album) {
        if (albumIsComplete(album)) return { status: 'available', detail: 'Already in the music library.' };
        if (album.monitored) return { status: 'duplicate', detail: 'Lidarr is already monitoring that release.' };
        await lidarrRequest(`/api/v1/album/${album.id}`, {
            method: 'PUT', body: JSON.stringify(monitorAlbum(album, releaseMbid)),
        });
        await lidarrRequest('/api/v1/command', {
            method: 'POST', body: JSON.stringify({ name: 'AlbumSearch', albumIds: [album.id] }),
        });
    } else {
        // Standard profile excludes singles and EPs during artist refresh. An explicit
        // album add is retained by Lidarr and runs its search after the metadata import.
        const lookup = await lidarrRequest(`/api/v1/album/lookup?term=${encodeURIComponent('lidarr:' + releaseGroupMbid)}`);
        const found = lookup.find(a => a.foreignAlbumId === releaseGroupMbid);
        if (!found?.artist?.foreignArtistId) return { status: 'failed', detail: 'Lidarr can’t find this release. Choose another version.' };
        const root = (await lidarrRequest('/api/v1/rootfolder')).find(folder => folder.path === '/media/library/music');
        if (!root) return { status: 'failed', detail: 'Lidarr’s music library is unavailable.' };
        const body = monitorAlbum(found, releaseMbid);
        body.artist = { ...found.artist, rootFolderPath: root.path, qualityProfileId: root.defaultQualityProfileId,
            metadataProfileId: root.defaultMetadataProfileId, monitored: true, monitorNewItems: 'none',
            addOptions: { monitor: 'none', searchForMissingAlbums: false } };
        body.addOptions = { searchForNewAlbum: true };
        await lidarrRequest('/api/v1/album', { method: 'POST', body: JSON.stringify(body) });
    }
    return { status: 'queued', detail: 'Lidarr is searching for this release. Use /jellyfin play after import.' };
}

module.exports = { search, submit };
