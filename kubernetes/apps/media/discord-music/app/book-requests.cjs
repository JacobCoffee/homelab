const base = (process.env.BINDERY_URL || 'http://bindery.media.svc.cluster.local:8787') + '/api/v1';

async function call(path, body) {
    const response = await fetch(base + path, {
        method: body ? 'POST' : 'GET', headers: { 'X-Api-Key': process.env.BINDERY_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(20000), redirect: 'error',
    });
    return { status: response.status, body: await response.json() };
}

async function search(query, { format = 'audiobook' } = {}) {
    if (!query.trim()) return [];
    const { status, body } = await call(`/search/book?term=${encodeURIComponent(query.trim())}`);
    if (status !== 200) throw new Error(body.error || `Book search failed (status ${status}).`);
    const choices = [];
    for (const book of body) {
        if (!book?.foreignBookId || !book.title) continue;
        const author = book.author?.authorName?.trim();
        const year = book.releaseDate?.slice(0, 4);
        const narrator = format === 'audiobook' && book.narrator ? `narrated by ${book.narrator}` : null;
        choices.push({ id: `${format}:${book.foreignBookId}`, foreignBookId: book.foreignBookId, mediaType: format,
            label: author ? `${book.title} — ${author}` : book.title,
            detail: [author, year, narrator].filter(Boolean).join(' · ') || format });
        if (choices.length === 25) break;
    }
    return choices;
}

async function submit({ foreignBookId: foreignId, mediaType }) {
    if (!foreignId || !['ebook', 'audiobook'].includes(mediaType)) throw new Error('Expected a book returned by search().');
    const { status, body } = await call('/requests', { kind: 'book', foreignId, mediaType });
    if (status === 201) {
        // API-key requests normally wait for admin approval. Only approve the exact
        // newly created row, never an existing user's request or a whole author.
        if (body.kind !== 'book' || body.foreignId !== foreignId || body.mediaType !== mediaType || !Number.isSafeInteger(body.id)) {
            throw new Error('Bindery returned an unexpected request');
        }
        let approved = body.status === 'approved';
        if (body.status === 'pending') {
            const result = await call(`/requests/${body.id}/approve`, { mediaType, searchOnAdd: true });
            approved = result.status === 200 && result.body.status === 'approved';
        }
        if (!approved) return { status: 'pending', detail: 'Saved in Bindery. An admin needs to review the request.' };
        return { status: 'queued', detail: mediaType === 'audiobook'
            ? 'Bindery accepted the audiobook. Use /audiobook after it imports.' : 'Bindery accepted the ebook. Read it in Audiobookshelf after import.' };
    }
    if (status === 409) {
        if (/already in the library/i.test(body.error)) return { status: 'available', detail: 'Already in the library or monitored by Bindery.' };
        return { status: 'duplicate', detail: 'Bindery already has a request for this book.' };
    }
    if (status === 429) return { status: 'failed', detail: 'Bindery has too many pending requests. Try again later.' };
    if (status < 500 || status === 502) return { status: 'failed', detail: 'Bindery could not add this book. Try another edition.' };
    throw new Error(`Book request failed (status ${status}).`);
}

module.exports = { search, submit };
