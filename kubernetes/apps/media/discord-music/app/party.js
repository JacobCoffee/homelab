// Watch party sidebar panel: timed intermissions, a ready check, a shared title
// queue (search → suggest → upvote → host plays next), and a floating reaction
// burst in the video overlay. No emoji: reactions render as small SVG glyphs.
const REACTION_ICONS = {
    clap: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 2a1.5 1.5 0 0 1 1.5 1.5V11h1V4a1.5 1.5 0 0 1 3 0v7h1V6a1.5 1.5 0 0 1 3 0v8a6 6 0 0 1-6 6H10a6 6 0 0 1-5.2-3l-2.1-3.6a1.4 1.4 0 0 1 2.3-1.6L7 14V3.5A1.5 1.5 0 0 1 8.5 2Z"/></svg>',
    laugh: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 13c.6 2 2 3.2 4 3.2s3.4-1.2 4-3.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="9" cy="9.5" r="1.2"/><circle cx="15" cy="9.5" r="1.2"/></svg>',
    gasp: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="14.5" r="2.4"/><circle cx="8.5" cy="9.5" r="1.2"/><circle cx="15.5" cy="9.5" r="1.2"/></svg>',
    heart: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5 4.9 13.7a5 5 0 0 1 7.1-7l0 0a5 5 0 0 1 7.1 7Z"/></svg>',
    fire: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2c1 3-2 4-2 7a3 3 0 0 0 6 0c0-1-.4-1.8-.4-1.8C18 9 19 11 19 13a7 7 0 1 1-14 0c0-4 3-6 4-9 .3 1.5 1 2.3 1 2.3S11 4 12 2Z"/></svg>',
};
const REACTION_LABELS = { clap: 'Clap', laugh: 'Laugh', gasp: 'Gasp', heart: 'Heart', fire: 'Fire' };

function formatClock(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
}

export function createParty({ panel, overlay, request, toast }) {
    const notice = document.createElement('div');
    notice.className = 'party-notice';
    notice.hidden = true;
    notice.innerHTML = `<span></span><button type="button" class="text-btn">Ready</button>
        <button type="button" class="text-btn">Not yet</button>`;
    const [status, yes, no] = notice.children;
    yes.onclick = () => send('ready:answer', { ready: true });
    no.onclick = () => send('ready:answer', { ready: false });
    overlay.append(notice);
    panel.innerHTML = `
        <section class="party-section party-intermission" hidden>
            <p class="party-intermission__label"></p>
            <div class="party-intermission__row">
                <span class="party-intermission__time" aria-live="polite">0:00</span>
                <button type="button" class="text-btn" data-extend hidden>+5 min</button>
                <button type="button" class="text-btn" data-resume>Resume now</button>
            </div>
        </section>
        <section class="party-section party-host-tools" hidden>
            <p class="party-host-tools__label">Intermission</p>
            <div class="party-host-tools__row">
                <button type="button" class="text-btn" data-break="300">5 min</button>
                <button type="button" class="text-btn" data-break="600">10 min</button>
                <button type="button" class="text-btn" data-break="900">15 min</button>
            </div>
        </section>
        <section class="party-section party-ready" hidden>
            <p class="party-ready__status" aria-live="polite"></p>
            <div class="party-ready__row">
                <button type="button" class="btn btn--accent" data-ready="true" hidden>I&rsquo;m ready</button>
                <button type="button" class="text-btn" data-ready="false" hidden>Not yet</button>
                <button type="button" class="text-btn" data-ready-ask hidden>Ask if everyone&rsquo;s ready</button>
                <button type="button" class="text-btn" data-ready-end hidden>End check</button>
            </div>
        </section>
        <section class="party-section party-reactions">
            <p class="party-reactions__label">Reactions</p>
            <div class="party-reactions__row" role="group" aria-label="Send a reaction"></div>
        </section>
        <section class="party-section party-queue">
            <p class="party-queue__label">Up next</p>
            <form class="party-queue__search">
                <input type="search" placeholder="Movies or shows" maxlength="80" aria-label="Search for a movie or show to suggest" />
                <button type="submit" class="text-btn">Search</button>
            </form>
            <div class="party-queue__show" hidden>
                <button type="button" class="text-btn">Back to results</button>
                <strong></strong>
                <select aria-label="Season"></select>
            </div>
            <p class="party-queue__status" role="status" hidden></p>
            <ul class="party-queue__results" aria-label="Search results" hidden></ul>
            <ol class="party-queue__list" aria-label="Suggested movies and episodes"></ol>
            <p class="party-queue__empty">No suggestions yet.</p>
        </section>
    `;
    const intermissionSection = panel.querySelector('.party-intermission');
    const intermissionLabel = panel.querySelector('.party-intermission__label');
    const intermissionTime = panel.querySelector('.party-intermission__time');
    const extendBtn = panel.querySelector('[data-extend]');
    const resumeBtn = panel.querySelector('[data-resume]');
    const hostToolsSection = panel.querySelector('.party-host-tools');
    const readySection = panel.querySelector('.party-ready');
    const readyStatus = panel.querySelector('.party-ready__status');
    const readyYesBtn = panel.querySelector('[data-ready="true"]');
    const readyNoBtn = panel.querySelector('[data-ready="false"]');
    const readyAskBtn = panel.querySelector('[data-ready-ask]');
    const readyEndBtn = panel.querySelector('[data-ready-end]');
    const reactionsRow = panel.querySelector('.party-reactions__row');
    const searchForm = panel.querySelector('.party-queue__search');
    const searchInput = searchForm.querySelector('input');
    const showPanel = panel.querySelector('.party-queue__show');
    const season = showPanel.querySelector('select');
    const searchStatus = panel.querySelector('.party-queue__status');
    const resultsList = panel.querySelector('.party-queue__results');
    const queueList = panel.querySelector('.party-queue__list');
    const queueEmpty = panel.querySelector('.party-queue__empty');

    for (const kind of Object.keys(REACTION_ICONS)) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'party-reaction-btn';
        button.dataset.kind = kind;
        button.setAttribute('aria-label', REACTION_LABELS[kind]);
        button.innerHTML = REACTION_ICONS[kind];
        button.addEventListener('click', () => send('react', { kind }));
        reactionsRow.append(button);
    }

    const send = (action, payload) => request(`party:${action}`, payload).catch(() => toast('Party action failed. Try again.'));

    hostToolsSection.querySelectorAll('[data-break]').forEach(button => {
        button.addEventListener('click', () => send('intermission:start', { seconds: Number(button.dataset.break) }));
    });
    extendBtn.addEventListener('click', () => send('intermission:extend', { seconds: 300 }));
    resumeBtn.addEventListener('click', () => send('intermission:resume'));
    readyAskBtn.addEventListener('click', () => send('ready:start'));
    readyEndBtn.addEventListener('click', () => send('ready:end'));
    readyYesBtn.addEventListener('click', () => send('ready:answer', { ready: true }));
    readyNoBtn.addEventListener('click', () => send('ready:answer', { ready: false }));

    let currentSearch;
    let searching = false;
    async function searchFor(action, body) {
        if (searching) return;
        searching = true;
        searchStatus.textContent = 'Searching…';
        searchStatus.hidden = false;
        season.disabled = true;
        resultsList.hidden = true;
        try {
            await request(`party:queue:${action}`, body);
        } catch {
            toast('Search failed. Try searching for the title again.');
        } finally {
            searching = false;
            season.disabled = false;
            renderSearch(currentSearch, true);
        }
    }

    searchForm.addEventListener('submit', event => {
        event.preventDefault();
        const query = searchInput.value.trim();
        if (query) searchFor('search', { query });
    });
    showPanel.querySelector('button').addEventListener('click', () => searchFor('search', { query: currentSearch.query }));
    season.addEventListener('change', () => searchFor('episodes', { seriesId: currentSearch.show.id, season: Number(season.value) }));

    const seenReactions = new Set();
    let lastQueueIds = '';

    function renderSearch(search, force = false) {
        // Heartbeats must not replace the focused season picker or reset list scroll.
        const previous = currentSearch;
        currentSearch = search;
        if (searching || (!force && previous?.query === search?.query && previous?.show?.id === search?.show?.id &&
            previous?.show?.season === search?.show?.season)) return;
        const show = search?.show;
        showPanel.hidden = !show;
        if (show) {
            showPanel.querySelector('strong').textContent = show.title;
            season.hidden = !show.seasons.length;
            season.replaceChildren(...show.seasons.map(n => new Option(n ? `Season ${n}` : 'Specials', n)));
            season.value = show.season;
        }
        resultsList.replaceChildren();
        resultsList.scrollTop = 0;
        resultsList.hidden = !search?.results.length;
        searchStatus.hidden = !search || !resultsList.hidden;
        searchStatus.textContent = show ? 'No other playable episodes.' : 'No movies or shows found.';
        if (!search) return;
        for (const result of search.results) {
            const row = document.createElement('li');
            const label = document.createElement('span');
            label.textContent = result.year ? `${result.title} (${result.year})` : result.title;
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'text-btn';
            button.dataset.itemId = result.id;
            button.textContent = result.series ? 'Episodes' : 'Suggest';
            button.addEventListener('click', () => result.series
                ? searchFor('episodes', { seriesId: result.id })
                : send('queue:add', { itemId: result.id }));
            row.append(label, button);
            resultsList.append(row);
        }
    }

    function renderQueue(data) {
        const ids = `${data.isHost}:${data.queue.map(e => e.id).join(',')}`;
        if (ids === lastQueueIds) {
            for (const entry of data.queue) {
                const row = queueList.querySelector(`[data-id="${entry.id}"]`);
                if (!row) continue;
                row.querySelector('.party-queue__votes').textContent = entry.votes;
                row.querySelector('.party-queue__upvote').classList.toggle('is-active', entry.mine);
            }
            return;
        }
        lastQueueIds = ids;
        queueList.replaceChildren();
        queueEmpty.hidden = data.queue.length > 0;
        for (const entry of data.queue) {
            const row = document.createElement('li');
            row.dataset.id = entry.id;
            const title = document.createElement('span');
            title.className = 'party-queue__title';
            title.textContent = (entry.year ? `${entry.title} (${entry.year})` : entry.title) + ` · ${entry.suggestedBy}`;
            const upvote = document.createElement('button');
            upvote.type = 'button';
            upvote.className = 'text-btn party-queue__upvote';
            upvote.classList.toggle('is-active', entry.mine);
            upvote.setAttribute('aria-label', `Upvote ${entry.title}`);
            const votes = document.createElement('span');
            votes.className = 'party-queue__votes';
            votes.textContent = entry.votes;
            upvote.append('\u25B2 ', votes);
            upvote.addEventListener('click', () => send('queue:upvote', { id: entry.id }));
            row.append(title, upvote);
            if (data.isHost || entry.mineSuggested) {
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'text-btn';
                remove.textContent = data.isHost && !entry.mineSuggested ? 'Remove' : 'Withdraw';
                remove.addEventListener('click', () => send('queue:remove', { id: entry.id }));
                row.append(remove);
            }
            if (data.isHost) {
                const play = document.createElement('button');
                play.type = 'button';
                play.className = 'btn btn--accent party-queue__play';
                play.textContent = 'Play now';
                play.addEventListener('click', () => send('queue:play', { id: entry.id }));
                row.append(play);
            }
            queueList.append(row);
        }
    }

    function renderReactions(reactions) {
        for (const reaction of reactions) {
            if (seenReactions.has(reaction.id)) continue;
            seenReactions.add(reaction.id);
            const badge = document.createElement('div');
            badge.className = `party-burst party-burst--${reaction.kind}`;
            badge.style.left = `${8 + Math.random() * 84}%`;
            badge.innerHTML = REACTION_ICONS[reaction.kind] ?? '';
            const label = document.createElement('span');
            label.className = 'party-burst__by';
            label.textContent = reaction.by;
            badge.append(label);
            overlay.append(badge);
            badge.addEventListener('animationend', () => badge.remove());
            setTimeout(() => badge.remove(), 4000);
        }
        if (seenReactions.size > 200) {
            const ids = new Set(reactions.map(r => r.id));
            for (const id of seenReactions) if (!ids.has(id)) seenReactions.delete(id);
        }
    }

    function update(data) {
        const party = data.party;
        if (!party) {
            reset();
            return;
        }
        const ask = party.ready && party.ready.mine === null;
        yes.hidden = no.hidden = !ask;
        notice.hidden = !!data.poll || (!ask && !party.intermission);
        status.textContent = ask ? `Ready? ${formatClock(party.ready.remainingMs)}` :
            party.intermission ? `Intermission · ${formatClock(party.intermission.remainingMs)}` : '';
        if (party.intermission) {
            intermissionSection.hidden = false;
            intermissionLabel.textContent = 'Intermission';
            intermissionTime.textContent = formatClock(party.intermission.remainingMs);
            extendBtn.hidden = !party.isHost;
            resumeBtn.textContent = party.isHost ? 'Resume now' : 'Resume for everyone';
        } else {
            intermissionSection.hidden = true;
        }
        hostToolsSection.hidden = !party.isHost || Boolean(party.intermission);
        if (party.ready) {
            readySection.hidden = false;
            const names = data.audience.roster.filter(m => m.here && m.ready).map(m => m.name);
            readyStatus.textContent = `${names.length} of ${data.viewers} ready${names.length ? `: ${names.join(', ')}` : ''}`;
            readyYesBtn.hidden = party.ready.mine === true;
            readyNoBtn.hidden = party.ready.mine === false;
            readyAskBtn.hidden = true;
            readyEndBtn.hidden = !party.isHost;
        } else {
            readySection.hidden = !party.isHost;
            readyStatus.textContent = '';
            readyYesBtn.hidden = readyNoBtn.hidden = true;
            readyAskBtn.hidden = !party.isHost;
            readyEndBtn.hidden = true;
        }
        renderSearch(party.search);
        renderQueue(party);
        for (const button of resultsList.querySelectorAll('button[data-item-id]')) {
            const queued = party.queue.some(entry => entry.itemId === button.dataset.itemId);
            if (queued !== button.disabled) {
                button.disabled = queued;
                button.textContent = queued ? 'Queued' : 'Suggest';
            }
        }
        renderReactions(party.reactions);
    }

    function reset() {
        notice.hidden = true;
        intermissionSection.hidden = true;
        hostToolsSection.hidden = true;
        readySection.hidden = true;
        renderSearch(null, true);
        queueList.replaceChildren();
        queueEmpty.hidden = false;
        lastQueueIds = '';
        searchInput.value = '';
        seenReactions.clear();
        overlay.querySelectorAll('.party-burst').forEach(el => el.remove());
    }

    return { update, reset };
}
