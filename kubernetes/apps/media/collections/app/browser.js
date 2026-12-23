'use strict';

const byId = id => document.getElementById(id);
const shelf = byId('shelf');
const dialog = byId('detail');
const query = byId('q');
const genre = byId('genre');
const sort = byId('sort');
const statuses = [...document.querySelectorAll('[data-state]')];
const saved = new URLSearchParams(location.search);
let page = Math.max(1, parseInt(saved.get('page'), 10) || 1);
let status = statuses.find(b => b.dataset.state === saved.get('status'))?.dataset.state || 'all';
let listing, opening, selected, busy, searchTimer, retryTimer, toastTimer;

function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    return element;
}

async function api(path, options) {
    const response = await fetch('/api/' + path, options);
    if (response.status === 401) throw new Error('Your session expired. Reload this page to sign in again.');
    if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('Collections is unavailable. Try again shortly.');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
}

function art(path, width, eager = false) {
    if (!path) return null;
    const image = new Image();
    image.alt = '';
    image.loading = eager ? 'eager' : 'lazy';
    image.addEventListener('error', () => image.remove(), { once: true });
    image.src = `https://image.tmdb.org/t/p/w${width}${path}`;
    return image;
}

const title = item => (item.name || 'Untitled collection').replace(/ Collection$/i, '');
const percent = item => `${Math.round(item.available * 100 / item.total)}%`;
const count = n => `${n} movie${n === 1 ? '' : 's'}`;

function updateProgress(tile, item) {
    const summary = tile.querySelector('.summary');
    summary.replaceChildren(node('span', `${item.available} of ${item.total} in library`), node('b', percent(item)));
    summary.classList.toggle('complete', item.total === item.available);
    const progress = tile.querySelector('progress');
    progress.max = item.total;
    progress.value = item.available;
}

function tile(item, index) {
    const button = node('button', '', 'tile');
    button.id = `item-${item.id}`;
    button.setAttribute('aria-haspopup', 'dialog');
    const cover = node('span', '', 'poster');
    cover.setAttribute('aria-hidden', 'true');
    cover.append(node('span', title(item)));
    const image = art(item.posterPath, 342, index < 6);
    if (image) cover.append(image);
    const progress = node('progress');
    progress.setAttribute('aria-hidden', 'true');
    button.append(cover, node('strong', title(item)), node('span', '', 'summary'), progress);
    updateProgress(button, item);
    button.addEventListener('click', () => openCollection(item));
    return button;
}

function notice(message, retry) {
    byId('notice').hidden = false;
    byId('message').textContent = message;
    byId('retry').hidden = !retry;
}

async function browse(nextPage = 1) {
    clearTimeout(searchTimer);
    clearTimeout(retryTimer);
    listing?.abort();
    listing = new AbortController();
    const { signal } = listing;
    page = nextPage;
    for (const button of statuses) button.setAttribute('aria-pressed', String(button.dataset.state === status));
    const params = new URLSearchParams();
    if (query.value.trim()) params.set('q', query.value.trim());
    if (status !== 'all') params.set('status', status);
    if (genre.value !== '0') params.set('genre', genre.value);
    if (sort.value !== 'popular') params.set('sort', sort.value);
    byId('clear').hidden = params.size === 0;
    if (page !== 1) params.set('page', page);
    history.replaceState(null, '', params.size ? `/?${params}` : '/');
    shelf.setAttribute('aria-busy', 'true');
    byId('result').textContent = 'Loading collections…';
    byId('notice').hidden = byId('pages').hidden = true;
    try {
        const data = await api(`collections?${params}`, { signal });
        if (signal.aborted) return;
        page = data.page;
        shelf.replaceChildren(...data.items.map(tile));
        const { total, indexed, known, pages } = data;
        byId('result').textContent = `${total.toLocaleString()} collection${total === 1 ? '' : 's'}`;
        byId('index').textContent = `${indexed.toLocaleString()} collections indexed` +
            (known > indexed ? ` · ${known.toLocaleString()} titles searchable` : '');
        if (!indexed) {
            notice('Building the first shelf. This page will refresh automatically.', false);
            retryTimer = setTimeout(() => browse(page), 4000);
        } else if (!total) {
            notice('No matching collections. Try a shorter title or clear the filters.', false);
        } else if (indexed < 24 && params.size === 0) {
            retryTimer = setTimeout(() => { if (!dialog.open) browse(); }, 5000);
        }
        byId('pages').hidden = pages < 2;
        byId('page').textContent = `Page ${page} of ${pages}`;
        byId('back').disabled = page <= 1;
        byId('next').disabled = page >= pages;
    } catch (error) {
        if (signal.aborted) return;
        shelf.replaceChildren();
        byId('result').textContent = 'Couldn’t load collections';
        notice(error.message, true);
    } finally {
        if (!signal.aborted) shelf.setAttribute('aria-busy', 'false');
    }
}

function movieRow(movie, failed) {
    const row = node('li');
    const thumb = node('span', '', 'mini');
    const image = art(movie.posterPath, 92);
    if (image) thumb.append(image);
    const name = node('a', movie.title);
    name.href = `https://requests.z7x.org/movie/${movie.id}`;
    name.target = '_blank';
    name.rel = 'noopener';
    name.append(node('small', movie.releaseDate?.slice(0, 4) || 'Release date unknown'));
    const labels = { missing: 'Missing', available: 'In library', queued: 'Requested', blocked: 'Blocked' };
    row.append(thumb, name, node('span', failed ? 'Not confirmed' : labels[movie.status], `status ${failed ? 'blocked' : movie.status}`));
    return row;
}

function render(item, failed = []) {
    selected = item;
    const current = byId(`item-${item.id}`);
    if (current) updateProgress(current, item);
    byId('meta').textContent = `${item.available} of ${item.total} in library · ${percent(item)} complete` +
        (item.queued ? ` · ${item.queued} requested` : '') + (item.blocked ? ` · ${item.blocked} blocked` : '');
    byId('overview').textContent = item.overview || '';
    const request = byId('request');
    request.hidden = !item.missing;
    request.disabled = Boolean(busy);
    request.textContent = busy ? 'Request in progress…' : `Request ${item.missing} missing movie${item.missing === 1 ? '' : 's'}`;
    byId('movies').replaceChildren(...item.movies.map(movie => movieRow(movie, failed.includes(movie.id))));
}

async function openCollection(item) {
    selected = null;
    opening = new AbortController();
    const { signal } = opening;
    byId('name').textContent = title(item);
    byId('meta').textContent = 'Checking your library…';
    byId('overview').textContent = byId('feedback').textContent = '';
    byId('feedback').classList.remove('warning');
    byId('movies').replaceChildren();
    byId('request').hidden = true;
    // Only native TMDB collections have a Seerr collection page.
    byId('seerr').hidden = !Number.isInteger(item.id);
    if (!byId('seerr').hidden) byId('seerr').href = `https://requests.z7x.org/collection/${item.id}`;
    const banner = art(item.backdropPath, 780, true);
    byId('art').replaceChildren(...(banner ? [banner] : []));
    dialog.showModal();
    dialog.scrollTop = 0;
    try {
        const details = await api(`collections/${item.id}`, { signal });
        if (!signal.aborted) render(details);
    } catch (error) {
        if (!signal.aborted) byId('meta').textContent = error.message;
    }
}

async function requestMissing() {
    if (busy || !selected?.missing) return;
    const { id, movies } = selected;
    const ids = movies.filter(movie => movie.status === 'missing').map(movie => movie.id);
    busy = true;
    byId('request').disabled = true;
    byId('request').textContent = 'Requesting…';
    byId('feedback').textContent = 'Checking each movie with Seerr. You can keep browsing.';
    let message, outcome;
    try {
        outcome = await api(`collections/${id}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
        });
        message = `Requested ${count(outcome.requested.length)}.`;
        if (outcome.skipped.length) message += ` Skipped ${outcome.skipped.length} already handled or unavailable.`;
        if (outcome.failed.length) message += ` Could not confirm ${outcome.failed.length}. Check Seerr before retrying.`;
    } catch (error) {
        message = error.message;
    } finally {
        busy = false;
    }
    if (selected?.id === id && dialog.open) {
        byId('feedback').classList.toggle('warning', !outcome || outcome.failed.length > 0);
        byId('feedback').textContent = message;
        if (outcome) render(outcome.collection, outcome.failed);
        else byId('request').hidden = true;
    } else {
        if (selected) render(selected);
        const toast = byId('toast');
        toast.textContent = message;
        toast.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toast.hidden = true; }, 7000);
    }
}

byId('close').onclick = () => dialog.close();
dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
});
dialog.addEventListener('close', () => { opening?.abort(); selected = null; });
byId('request').onclick = requestMissing;
byId('retry').onclick = () => browse(page);
byId('search').onsubmit = event => { event.preventDefault(); browse(); };
query.oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => browse(), 350); };
for (const select of [genre, sort]) select.onchange = () => browse();
for (const button of statuses) button.onclick = () => { status = button.dataset.state; browse(); };
byId('clear').onclick = () => {
    status = 'all';
    genre.value = '0';
    sort.value = 'popular';
    query.value = '';
    browse();
};
for (const [id, offset] of [['back', -1], ['next', 1]]) {
    byId(id).onclick = async () => {
        await browse(page + offset);
        window.scrollTo(0, 0);
        shelf.firstElementChild?.focus({ preventScroll: true });
    };
}
query.value = (saved.get('q') || '').slice(0, 100);
if (saved.has('sort') && [...sort.options].some(opt => opt.value === saved.get('sort'))) sort.value = saved.get('sort');
async function loadGenres() {
    try {
        const genres = await api('genres');
        for (const { id, name } of genres) genre.add(new Option(name, String(id)));
        if (genres.some(g => String(g.id) === saved.get('genre'))) genre.value = saved.get('genre');
    } catch {
        genre.options[0].text = 'Genres unavailable';
        genre.disabled = true;
    }
}
const genresLoaded = loadGenres();
if (saved.has('genre')) genresLoaded.then(() => browse(page));
else browse(page);
