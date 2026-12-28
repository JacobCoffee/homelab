// Pure poll bookkeeping shared by cinema.cjs. No Jellyfin calls, no clock reads
// beyond an injectable `now`, so every rule here is deterministic and unit-testable.
'use strict';

const VOTE_DURATION_MS = 30000;

// Three suggested movies per round, deduped by item id, kept in recommendation
// order. That order is the only tiebreaker, so it must never get reshuffled later.
function buildOptions(items, limit = 3) {
    const seen = new Set();
    const options = [];
    for (const item of items) {
        if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
        seen.add(item.id);
        options.push({ id: item.id, title: item.title, year: item.year ?? null, posterId: item.posterId ?? item.id });
        if (options.length >= limit) break;
    }
    return options;
}

function createPoll({ id, manual, options, now = Date.now(), durationMs = VOTE_DURATION_MS }) {
    return { id, manual, options, votes: new Map(), deadline: now + durationMs };
}

function tally(poll) {
    const counts = new Map();
    for (const choice of poll.votes.values()) counts.set(choice, (counts.get(choice) ?? 0) + 1);
    return counts;
}

// Ties resolve by suggestion order: the first option (by array position) holding
// the highest vote count wins. Nobody voting at all means no winner.
function pickWinner(poll) {
    const counts = tally(poll);
    let winner = null;
    let best = 0;
    for (const option of poll.options) {
        const votes = counts.get(option.id) ?? 0;
        if (votes > best) {
            best = votes;
            winner = option;
        }
    }
    return winner;
}

// One editable ballot per viewer: casting again just overwrites the previous choice.
function castVote(poll, voterKey, itemId) {
    if (!poll.options.some(option => option.id === itemId)) return false;
    poll.votes.set(voterKey, itemId);
    return true;
}

// Even the last voter can change their mind until the shared deadline.
function isDue(poll, now = Date.now()) {
    return now >= poll.deadline;
}

function pollView(poll, viewerKey, now = Date.now()) {
    const counts = tally(poll);
    return {
        id: poll.id,
        remainingMs: Math.max(0, poll.deadline - now),
        atEnd: !poll.manual,
        options: poll.options.map(option => ({ ...option, votes: counts.get(option.id) ?? 0 })),
        mine: poll.votes.get(viewerKey) ?? null,
    };
}

// Pure safety gate for a movie transition: the caller has already (asynchronously)
// checked entitlement and fetched the candidate item; this just decides, from that
// evidence alone, whether switching is safe and what the new selection looks like.
// Any missing or inconsistent evidence means no transition - never guess.
function planTransition(option, { entitled, movie }) {
    if (!entitled || !movie || movie.playAccess !== 'Full' || !(movie.durationSeconds > 0)) return null;
    return {
        title: movie.title, episode: null, overview: movie.overview, rating: movie.rating,
        year: movie.year, duration: movie.durationSeconds, itemId: option.id, posterId: option.id,
    };
}

module.exports = {
    VOTE_DURATION_MS, buildOptions, createPoll, tally, pickWinner, castVote, isDue, pollView, planTransition,
};
