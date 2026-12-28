// Private sidecar: indexes Patch's read-only audiobook library and serves search
// plus byte-range audio streaming over a Unix socket. Every response is keyed by an
// opaque id derived from the author/title directory; no real filesystem path, and no
// client-supplied path fragment, ever reaches a command or crosses the socket. Symlinks
// are never followed, so a link planted inside the read-only mount can't walk us outside
// the library root. Stdlib only: this module is loaded directly by the sidecar, with no
// package.json/node_modules of its own.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const CONTENT_TYPES = {
    '.m4b': 'audio/mp4', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.flac': 'audio/flac',
    '.ogg': 'audio/ogg', '.opus': 'audio/opus', '.wav': 'audio/wav', '.aac': 'audio/aac',
};

function idFor(relativeDir) {
    return crypto.createHash('sha1').update(relativeDir).digest('hex').slice(0, 16);
}

// Author and title directories only: readdirSync with withFileTypes never resolves
// through a symlink to report isDirectory(), so a linked directory is excluded here
// exactly like a linked file is excluded in listAudioFiles.
function listDirs(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return []; }
    return entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink());
}

function listAudioFiles(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return []; }
    return entries
        .filter(entry => entry.isFile() && !entry.isSymbolicLink())
        .map(entry => entry.name)
        .filter(name => Object.hasOwn(CONTENT_TYPES, path.extname(name).toLowerCase()))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

// Two levels deep: <library>/<author>/<title (year)>/<files>, matching the live
// audiobookshelf hierarchy. A title directory with no recognized audio file is skipped
// rather than exposed as an empty, unplayable result.
function buildIndex(libraryDir) {
    const books = new Map();
    for (const authorEntry of listDirs(libraryDir)) {
        const author = authorEntry.name;
        const authorDir = path.join(libraryDir, author);
        for (const titleEntry of listDirs(authorDir)) {
            const title = titleEntry.name;
            const titleDir = path.join(authorDir, title);
            const names = listAudioFiles(titleDir);
            if (!names.length) continue;
            const relative = path.join(author, title);
            const id = idFor(relative);
            books.set(id, {
                id, author, title,
                label: `${title} — ${author}`.slice(0, 100),
                files: names.map(name => ({ name, path: path.join(titleDir, name) })),
            });
        }
    }
    return books;
}

function search(index, query, limit = 25) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return [];
    const matches = [];
    for (const book of index.values()) {
        if (`${book.title} ${book.author}`.toLowerCase().includes(needle)) matches.push(book);
    }
    matches.sort((a, b) => a.title.localeCompare(b.title));
    return matches.slice(0, limit).map(book => ({
        id: book.id,
        label: book.label,
        detail: book.files.length > 1 ? `${book.files.length} parts · ${book.author}` : book.author,
    }));
}

function bookSummary(book) {
    return {
        id: book.id,
        title: book.title,
        author: book.author,
        files: book.files.map((_, index) => ({ index })),
    };
}

function parseRange(rangeHeader, size) {
    if (!rangeHeader) return { start: 0, end: size - 1, partial: false };
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match || (!match[1] && !match[2])) return null;
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[2] && match[1] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end >= size || start > end) return null;
    return { start, end, partial: true };
}

function streamFile(res, book, fileIndex, rangeHeader) {
    const file = book.files[fileIndex];
    if (!file) return res.writeHead(404).end();

    let fd, stat;
    try {
        fd = fs.openSync(file.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        stat = fs.fstatSync(fd);
        // Check the actual opened descriptor, including replaced parent directories.
        if (!stat.isFile() || !stat.size || fs.realpathSync(`/proc/self/fd/${fd}`) !== file.path) {
            fs.closeSync(fd);
            return res.writeHead(404).end();
        }
    } catch {
        if (fd !== undefined) fs.closeSync(fd);
        return res.writeHead(404).end();
    }

    const range = parseRange(rangeHeader, stat.size);
    if (range === null) {
        fs.closeSync(fd);
        return res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
    }

    const contentType = CONTENT_TYPES[path.extname(file.name).toLowerCase()] || 'application/octet-stream';
    const headers = {
        'Content-Type': contentType,
        'Content-Length': range.end - range.start + 1,
        'Accept-Ranges': 'bytes',
    };
    if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
    res.writeHead(range.partial ? 206 : 200, headers);

    const stream = fs.createReadStream(file.path, { fd, start: range.start, end: range.end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
}

function createServer(getIndex) {
    return http.createServer((req, res) => {
        let url;
        try { url = new URL(req.url, 'http://library'); }
        catch { return res.writeHead(400).end(); }

        try {
            if (req.method !== 'GET') return res.writeHead(405).end();

            if (url.pathname === '/health') return res.writeHead(200).end('ok');

            if (url.pathname === '/search') {
                const results = search(getIndex(), url.searchParams.get('q'));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(results));
            }

            const bookMatch = /^\/book\/([0-9a-f]{16})$/.exec(url.pathname);
            if (bookMatch) {
                const book = getIndex().get(bookMatch[1]);
                if (!book) return res.writeHead(404).end();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(bookSummary(book)));
            }

            const streamMatch = /^\/stream\/([0-9a-f]{16})\/(\d{1,6})$/.exec(url.pathname);
            if (streamMatch) {
                const book = getIndex().get(streamMatch[1]);
                if (!book) return res.writeHead(404).end();
                return streamFile(res, book, Number(streamMatch[2]), req.headers.range);
            }

            return res.writeHead(404).end();
        } catch {
            if (!res.headersSent) res.writeHead(500);
            res.end();
        }
    });
}

function start({
    libraryDir = process.env.AUDIOBOOK_LIBRARY_DIR || '/audiobooks',
    socketPath = process.env.LIBRARY_SOCKET || '/run/patch/library.sock',
    refreshMs = 10 * 60 * 1000,
} = {}) {
    const state = { index: buildIndex(libraryDir) };
    const refresh = setInterval(() => {
        try { state.index = buildIndex(libraryDir); }
        catch (error) { console.warn('Audiobook library refresh failed:', error.code ?? error.message); }
    }, refreshMs).unref();

    const server = createServer(() => state.index);

    try { fs.unlinkSync(socketPath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }

    server.listen(socketPath, () => {
        try { fs.chmodSync(socketPath, 0o660); } catch { /* best effort */ }
    });

    return {
        server,
        close() {
            clearInterval(refresh);
            server.close();
            try { fs.unlinkSync(socketPath); } catch { /* already gone */ }
        },
    };
}

module.exports = { start };
