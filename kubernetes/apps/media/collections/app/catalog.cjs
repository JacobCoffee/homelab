'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const zlib = require('node:zlib');
const { describe, loadCollection, isCollectionId, MCU } = require('./films.cjs');

const PAGE_SIZE = 24;

const EXPORT_HOST = 'files.tmdb.org';
const EXPORT_MAX_BYTES = 8 * 1024 * 1024; // the real export is ~170KB gz; this bounds a bad response
const EXPORT_TIMEOUT_MS = 15000;

const HYDRATE_INTERVAL_MS = 3000; // pace between background collection lookups; low-impact on Seerr
const HYDRATE_BACKOFF_BASE_MS = 60000;
const HYDRATE_BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;
const ON_DEMAND_HYDRATE_LIMIT = 12;
const ON_DEMAND_CONCURRENCY = 3;
const SAVE_DEBOUNCE_MS = 120000;
const REFRESH_MS = 24 * 60 * 60 * 1000;

// Give the first shelf a head start while indexing the full daily export.
const CURATED_IDS = [119, 1241, 10, 121938, 435259, 87359, 748, 645, 404609, 328, 295, 2344, 131292, 84, 9485];

// A handful of common shorthand/acronym queries that don't literally substring-match
// the real TMDB collection name.
const ALIASES = { lotr: 'lord of the rings' };

function normalizeName(value) {
    return String(value || '')
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function matchesQuery(name, query) {
    const normalizedQuery = normalizeName(query);
    if (!normalizedQuery) return true;
    const normalizedName = normalizeName(name);
    if (normalizedName.includes(normalizedQuery)) return true;
    const alias = Object.hasOwn(ALIASES, normalizedQuery) && ALIASES[normalizedQuery];
    return alias ? normalizedName.includes(alias) : false;
}

function matchesStatus(summary, status) {
    switch (status) {
        case 'complete': return summary.total > 0 && summary.available === summary.total;
        case 'partial': return summary.available > 0 && summary.available < summary.total;
        case 'unowned': return summary.available === 0;
        case 'missing': return summary.missing > 0;
        default: return true;
    }
}

function completionRatio(summary) {
    return summary.total > 0 ? summary.available / summary.total : 0;
}

function sortComparator(sort) {
    switch (sort) {
        case 'title': return (a, b) => a.name.localeCompare(b.name);
        case 'completion': return (a, b) => completionRatio(b) - completionRatio(a);
        case 'size': return (a, b) => b.total - a.total;
        case 'popular':
        default: return (a, b) => (b.popularity || 0) - (a.popularity || 0);
    }
}

function stripMovies(summary) {
    const { movies, ...rest } = summary;
    return rest;
}

// Parses the newline-delimited `{id,name}` records of the TMDB collection export,
// tolerating blank lines and the occasional malformed record.
function parseExportLines(text) {
    const out = [];
    for (const line of String(text).split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            const record = JSON.parse(trimmed);
            if (Number.isSafeInteger(record.id) && typeof record.name === 'string' && record.name) {
                out.push({ id: record.id, name: record.name });
            }
        } catch { /* skip malformed line */ }
    }
    return out;
}

// TMDB publishes one export per UTC day, named for the day before it's available.
function yesterdayExportDate(now) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${mm}_${dd}_${d.getUTCFullYear()}`;
}

function backoffDelay(attempts) {
    const capped = Math.min(Math.max(attempts, 1), 10);
    return Math.min(HYDRATE_BACKOFF_BASE_MS * 2 ** (capped - 1), HYDRATE_BACKOFF_CAP_MS);
}

function fetchExportText(date) {
    return new Promise((resolve, reject) => {
        const req = https.get({
            hostname: EXPORT_HOST,
            path: `/p/exports/collection_ids_${date}.json.gz`,
            headers: { 'accept-encoding': 'identity' },
            timeout: EXPORT_TIMEOUT_MS,
        }, res => {
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`export fetch failed: ${res.statusCode}`));
            }
            const gunzip = zlib.createGunzip();
            const chunks = [];
            let size = 0;
            const fail = error => { gunzip.destroy(); res.destroy(); reject(error); };
            gunzip.on('data', chunk => {
                size += chunk.length;
                if (size > EXPORT_MAX_BYTES) return fail(new Error('export too large'));
                chunks.push(chunk);
            });
            gunzip.on('error', fail);
            gunzip.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            res.on('error', fail);
            res.pipe(gunzip);
        });
        req.on('timeout', () => req.destroy(new Error('export fetch timeout')));
        req.on('error', reject);
    });
}

function createCatalog({ seerr, dir }) {
    fs.mkdirSync(dir, { recursive: true });

    const cacheFile = path.join(dir, 'cache.json');
    const entries = new Map(); // id -> { id, name, summary, attempts, nextAttempt }
    const state = { exportDate: null };
    let started = false;
    let saveTimer = null;

    function ensureEntry(id, name) {
        let entry = entries.get(id);
        if (!entry) {
            entry = { id, name, summary: null, attempts: 0, nextAttempt: 0 };
            entries.set(id, entry);
        } else if (name && !entry.summary) {
            entry.name = name;
        }
        return entry;
    }

    function loadCache() {
        let raw;
        try { raw = fs.readFileSync(cacheFile, 'utf8'); } catch { return; }
        try {
            const payload = JSON.parse(raw);
            if (typeof payload.exportDate === 'string') state.exportDate = payload.exportDate;
            for (const record of payload.entries || []) {
                if (!isCollectionId(record.id) || typeof record.name !== 'string') continue;
                entries.set(record.id, { id: record.id, name: record.name, summary: record.summary || null,
                    attempts: 0, nextAttempt: record.nextAttempt || 0 });
            }
        } catch { /* corrupt cache: start fresh */ }
    }

    function persist() {
        const payload = {
            exportDate: state.exportDate,
            entries: [...entries.values()],
        };
        const tmp = `${cacheFile}.tmp`;
        fs.writeFile(tmp, JSON.stringify(payload), err => {
            if (err) return console.error('Catalogue cache write failed', err.code);
            fs.rename(tmp, cacheFile, error => {
                if (error) console.error('Catalogue cache rename failed', error.code);
            });
        });
    }

    function scheduleSave() {
        if (saveTimer) return;
        saveTimer = setTimeout(() => { saveTimer = null; persist(); }, SAVE_DEBOUNCE_MS);
        if (saveTimer.unref) saveTimer.unref();
    }

    function isEligible(entry, now) {
        return entry.nextAttempt <= now;
    }

    async function hydrateOne(id) {
        const entry = entries.get(id);
        if (!entry || !isEligible(entry, Date.now())) return;
        entry.nextAttempt = Date.now() + 30000;
        try {
            const collection = await loadCollection(seerr, id);
            const summary = collection?.id === id && describe(collection);
            if (summary?.name) remember(summary);
            else {
                entry.summary = null;
                entry.nextAttempt = Date.now() + REFRESH_MS;
            }
        } catch (error) {
            entry.attempts++;
            entry.nextAttempt = Date.now() + (error.status === 404 ? REFRESH_MS : backoffDelay(entry.attempts));
        }
        scheduleSave();
    }

    async function hydrateMany(ids) {
        let i = 0;
        const workers = Array.from({ length: Math.min(ON_DEMAND_CONCURRENCY, ids.length) }, async () => {
            while (i < ids.length) await hydrateOne(ids[i++]);
        });
        await Promise.all(workers);
    }

    function pickNextToHydrate() {
        const now = Date.now();
        if (isEligible(entries.get(MCU.id), now)) return MCU.id;
        for (const id of CURATED_IDS) {
            const entry = entries.get(id);
            if (entry && isEligible(entry, now)) return id;
        }
        for (const entry of entries.values()) {
            if (isEligible(entry, now)) return entry.id;
        }
        return null;
    }

    function scheduleHydrateTick(delay) {
        const timer = setTimeout(hydrateTick, delay);
        if (timer.unref) timer.unref();
    }

    async function hydrateTick() {
        try {
            const id = pickNextToHydrate();
            if (id != null) await hydrateOne(id);
        } catch { /* background hydration never throws out */ }
        scheduleHydrateTick(HYDRATE_INTERVAL_MS);
    }

    async function refreshExport() {
        const targetDate = yesterdayExportDate(new Date());
        if (state.exportDate === targetDate) return;
        let text;
        try {
            text = await fetchExportText(targetDate);
        } catch (error) {
            console.error('TMDB export unavailable', error.message);
            return;
        }
        const records = parseExportLines(text);
        if (!records.length) return;
        for (const { id, name } of records) ensureEntry(id, name);
        state.exportDate = targetDate;
        scheduleSave();
    }

    loadCache();
    ensureEntry(MCU.id, MCU.name);
    for (const id of CURATED_IDS) ensureEntry(id, `Collection ${id}`);

    function indexedCount() {
        let n = 0;
        for (const entry of entries.values()) if (entry.summary) n++;
        return n;
    }

    function start() {
        if (started) return;
        started = true;
        scheduleHydrateTick(0);
        refreshExport();
        setInterval(refreshExport, 60 * 60 * 1000).unref();
    }

    async function list({ q = '', genre = 0, status = 'all', sort = 'popular', page = 1 } = {}) {
        const genreId = Number(genre) || 0;
        const safePage = Math.max(1, Number.isSafeInteger(Number(page)) ? Number(page) : 1);
        const query = String(q || '').trim();

        let candidates = [...entries.values()];
        if (query) {
            candidates = candidates.filter(e => matchesQuery(e.name, query));
            if (normalizeName(query).length >= 2) {
                const now = Date.now();
                const unhydrated = candidates.filter(e => isEligible(e, now)).slice(0, ON_DEMAND_HYDRATE_LIMIT);
                if (unhydrated.length) {
                    await hydrateMany(unhydrated.map(e => e.id));
                    candidates = candidates.map(e => entries.get(e.id));
                }
            }
        }

        let items = candidates.map(e => e.summary).filter(Boolean);
        if (genreId) items = items.filter(s => s.genreIds.includes(genreId));
        if (status !== 'all') items = items.filter(s => matchesStatus(s, status));
        items.sort(sortComparator(sort));

        const total = items.length;
        const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
        const clampedPage = Math.min(safePage, pages);
        const slice = items.slice((clampedPage - 1) * PAGE_SIZE, clampedPage * PAGE_SIZE).map(stripMovies);

        return { items: slice, total, page: clampedPage, pages, indexed: indexedCount(), known: entries.size };
    }

    function remember(summary) {
        if (!summary || !isCollectionId(summary.id)) return;
        const name = summary.name || `Collection ${summary.id}`;
        const compact = stripMovies(summary);
        compact.name = name;
        compact.posterPath ||= summary.movies?.find(movie => movie.posterPath)?.posterPath || null;
        entries.set(summary.id, { id: summary.id, name, summary: compact, attempts: 0, nextAttempt: Date.now() + REFRESH_MS });
        scheduleSave();
    }

    return { start, list, remember };
}

module.exports = {
    createCatalog,
    // Exported for deterministic unit testing only; not part of the public contract.
    _internal: { normalizeName, matchesQuery, matchesStatus, sortComparator, stripMovies, parseExportLines, yesterdayExportDate, backoffDelay },
};
