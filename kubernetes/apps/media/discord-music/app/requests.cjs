const { randomUUID } = require('node:crypto');
const { rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { DatabaseSync } = require('node:sqlite');

const limits = { movie: 1, tv: 2, book: 2, song: 5 };
const windowMs = 30 * 60 * 1000;
const lifetime = 5 * 60 * 1000;

function createRequests(db, providers, now = Date.now) {
    // One writer in a Recreate pod. Reserve synchronously before the first await,
    // including across simultaneous confirmations from different guilds.
    db.exec(`CREATE TABLE IF NOT EXISTS requests (
        kind TEXT NOT NULL, item TEXT NOT NULL, user TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY(kind, item))`);
    const expire = db.prepare('DELETE FROM requests WHERE at <= ?');
    const previous = db.prepare('SELECT 1 FROM requests WHERE kind = ? AND item = ?');
    const usage = db.prepare('SELECT count(*) AS used, min(at) AS first FROM requests WHERE user = ? AND kind = ? AND at > ?');
    const reserve = db.prepare('INSERT INTO requests (kind, item, user, at) VALUES (?, ?, ?, ?)');
    const release = db.prepare('DELETE FROM requests WHERE kind = ? AND item = ? AND at = ?');
    const selections = new Map();

    function quota(user, kind) {
        const { used, first } = usage.get(user, kind, now() - windowMs);
        const remaining = limits[kind] - used;
        return { remaining, limit: limits[kind], retryAt: remaining > 0 ? null : first + windowMs };
    }

    async function search({ guild, user, kind, query, season, format, artist }) {
        if (!Object.hasOwn(limits, kind) || typeof query !== 'string' || !query.trim() || query.length > 100 ||
            (kind === 'tv' && (!Number.isSafeInteger(season) || season < 1)) ||
            (kind === 'song' && (typeof artist !== 'string' || !artist.trim() || artist.length > 100)) ||
            (kind === 'book' && !['audiobook', 'ebook'].includes(format))) return { status: 'invalid' };
        const current = quota(user, kind);
        if (!current.remaining) return { status: 'limited', ...current };
        const results = await providers[kind].search(query.trim(), { kind, season, format, artist });
        const choices = [];
        const until = now() + lifetime;
        for (const choice of results.slice(0, 25)) {
            const token = randomUUID();
            selections.set(token, { user, guild, kind, choice, until });
            choices.push({ token, label: choice.label, detail: choice.detail });
        }
        return { status: 'choices', choices, ...current };
    }

    async function submit({ guild, user, token }) {
        const match = selections.get(token);
        const at = now();
        if (!match || match.user !== user || match.guild !== guild || at >= match.until) return { status: 'expired' };
        selections.delete(token);
        const { choice, kind } = match;
        const item = choice.id;
        expire.run(at - windowMs);
        if (previous.get(kind, item)) return { status: 'duplicate', detail: 'Someone already requested this. No extra slot used.' };
        const current = quota(user, kind);
        if (!current.remaining) return { status: 'limited', ...current };
        reserve.run(kind, item, user, at);
        let outcome;
        try {
            outcome = await providers[kind].submit(choice);
        } catch (error) {
            // A timeout after an upstream write is not proof that nothing was queued.
            console.warn('Unconfirmed media request:', kind, error.name);
            outcome = { status: 'unknown', detail: 'No confirmation from the downloader. This slot is held for up to 30 minutes to prevent duplicate downloads.' };
        }
        if (['duplicate', 'available', 'failed'].includes(outcome.status)) release.run(kind, item, at);
        return { status: outcome.status, detail: outcome.detail, ...quota(user, kind) };
    }

    function cleanup() {
        const time = now();
        for (const [token, entry] of selections) if (entry.until <= time) selections.delete(token);
        expire.run(time - windowMs);
    }
    return { search, submit, cleanup };
}

// Only the Discord container shares this socket. Provider keys never reach the
// command loader, Discord, or the public Cinema HTTP routes.
function start() {
    const screen = require('./screen-requests.cjs');
    const requests = createRequests(new DatabaseSync('/requests/quota.sqlite'), {
        movie: screen, tv: screen, book: require('./book-requests.cjs'), song: require('./song-requests.cjs'),
    });
    setInterval(requests.cleanup, 60000).unref();
    const socket = '/run/patch/requests.sock';
    rmSync(socket, { force: true });
    createServer(async (req, res) => {
        if (req.method !== 'POST' || !['/search', '/submit', '/weekend'].includes(req.url)) return res.writeHead(404).end();
        try {
            let body = '';
            req.setEncoding('utf8');
            for await (const chunk of req) {
                body += chunk;
                if (body.length > 2048) return res.writeHead(413).end();
            }
            const input = JSON.parse(body);
            let result;
            if (req.url === '/weekend') {
                // Private socket only. The scheduler, not a user's command, requests the poll winner.
                if (input.guild !== '1564671275316543508') return res.writeHead(403).end();
                if (typeof input.query === 'string' && input.query.trim() && input.query.length <= 100) {
                    result = (await screen.search(input.query.trim(), { kind: 'movie' })).slice(0, 25);
                } else if (Number.isSafeInteger(input.mediaId) && input.mediaId > 0) {
                    result = await screen.submit({ kind: 'movie', mediaId: input.mediaId });
                } else return res.writeHead(400).end();
            } else {
                if (![input.user, input.guild].every(s => typeof s === 'string' && /^\d{1,20}$/.test(s))) return res.writeHead(400).end();
                result = req.url === '/search' ? await requests.search(input) : await requests.submit(input);
            }
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
        } catch (error) {
            console.warn('Media service error:', error.name);
            res.writeHead(503).end();
        }
    }).listen(socket);
    require('./audiobook-library.cjs').start();
}

if (require.main === module) start();
module.exports = { createRequests };
