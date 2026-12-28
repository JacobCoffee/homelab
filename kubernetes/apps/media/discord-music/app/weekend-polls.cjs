// Movie-night weekend polling: pure scheduling/ballot math (schedule, pickWinnerIndex)
// plus thin Discord REST calls for native polls (postPoll, result). No bot client,
// no clock reads beyond injectable `now`, so the scheduling and tallying rules here
// are deterministic and unit-testable without a live gateway connection.
'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

const TZ = 'America/Chicago';
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// First poll opens Wednesday. Allow nominations that evening and vote through Thursday.
const FIRST_WEEKEND_ID = '2026-12-25';

const DISCORD_LIMITS = {
    maxAnswers: 10,
    maxQuestionChars: 300,
    maxAnswerChars: 55,
    maxNonceChars: 25,
    minDurationHours: 1,
    maxDurationHours: 32 * 24, // Discord caps native poll duration at 32 days.
};

// ---- timezone-aware calendar math -----------------------------------------------

const localClock = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function parts(ts) {
    return Object.fromEntries(localClock.formatToParts(ts).map(({ type, value }) => [type, value]));
}

function tzOffsetMinutes(ts) {
    const p = parts(ts);
    const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    return Math.round((asUTC - ts) / 60000);
}

// Epoch ms for a civil date/time (year, 1-based month, day, hour, minute) read as a
// wall clock in `tz`. Converges in two passes: the offset only takes CT's two DST
// values, and none of our slot/deadline hours (09:00, 18:00, 20:00, 22:00) fall in
// the spring-forward gap or fall-back overlap, so the result is unambiguous.
function zonedEpoch(year, month, day, hour, minute) {
    let guess = Date.UTC(year, month - 1, day, hour, minute, 0);
    for (let i = 0; i < 2; i++) {
        const offsetMin = tzOffsetMinutes(guess);
        guess = Date.UTC(year, month - 1, day, hour, minute, 0) - offsetMin * 60000;
    }
    return guess;
}

function ctCalendarParts(ts) {
    const p = parts(ts);
    const isoWeekday = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
    return { year: +p.year, month: +p.month, day: +p.day, isoWeekday };
}

// Pure civil-calendar day arithmetic (no timezone involved: a "day" is a day).
function addDays(year, month, day, delta) {
    const ts = Date.UTC(year, month - 1, day) + delta * DAY_MS;
    const d = new Date(ts);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

function dateId({ year, month, day }) {
    return `${year}-${pad2(month)}-${pad2(day)}`;
}

function slotLabel(dayOffsetFromFriday, hour) {
    const dayName = ['Friday', 'Saturday', 'Sunday'][dayOffsetFromFriday];
    const h12 = ((hour + 11) % 12) + 1;
    const ampm = hour >= 12 ? 'PM' : 'AM';
    return `${dayName} ${h12}:00 ${ampm}`;
}

// ---- schedule ---------------------------------------------------------------------

// Pure function of `nowMs`: resolves the Fri/Sat/Sun weekend for the Mon-Sun CT week
// containing `nowMs`, with the usual Mon-open / Tue-nominations-close / Wed-close
// cadence, shifted by the one-time launch exception above.
function schedule(nowMs = Date.now()) {
    const now = ctCalendarParts(nowMs);
    const monday = addDays(now.year, now.month, now.day, 1 - now.isoWeekday);
    const friday = addDays(monday.year, monday.month, monday.day, 4);
    const id = dateId(friday);
    const shift = id === FIRST_WEEKEND_ID ? 1 : 0;

    const openAt = zonedEpoch(monday.year, monday.month, monday.day, 9, 0);
    const nomDay = addDays(monday.year, monday.month, monday.day, 1 + shift);
    const nominationsClose = zonedEpoch(nomDay.year, nomDay.month, nomDay.day, 18, 0);
    const closeDay = addDays(monday.year, monday.month, monday.day, 2 + shift);
    const closeAt = zonedEpoch(closeDay.year, closeDay.month, closeDay.day, 18, 0);

    const slots = [];
    for (let dayOffset = 0; dayOffset < 3; dayOffset++) {
        const d = addDays(friday.year, friday.month, friday.day, dayOffset);
        for (const hour of [18, 20, 22]) {
            slots.push({ label: slotLabel(dayOffset, hour), startsAt: zonedEpoch(d.year, d.month, d.day, hour, 0) });
        }
    }

    return { id, openAt, nominationsClose, closeAt, slots };
}

// ---- ballot tallying (pure) ---------------------------------------------------------

// Highest answer_counts entry in `labels` order; ties resolve to the first (lowest
// index) label reaching that count. Returns null when every count is zero.
function pickWinnerIndex(countsByLabelIndex) {
    let best = 0;
    let winner = null;
    for (let i = 0; i < countsByLabelIndex.length; i++) {
        const count = countsByLabelIndex[i] ?? 0;
        if (count > best) {
            best = count;
            winner = i;
        }
    }
    return winner;
}

// ---- Discord REST: native polls -----------------------------------------------------

function assertNonEmptyString(value, what) {
    if (typeof value !== 'string' || value.length === 0) throw new Error(`${what} must be a non-empty string`);
}

// Posts a native Discord poll (not a reaction/button poll) into `threadId`. `labels`
// become the up-to-10 answers, in order; `closeAt` is the epoch ms the poll must not
// resolve before (Discord only accepts whole-hour durations, so the real end time is
// rounded up to the next hour at or after `closeAt`). `nonce` + `enforce_nonce: true`
// make retried posts idempotent: resubmitting the same nonce returns the original
// message instead of a duplicate poll. The poll never pings anyone (`allowed_mentions`
// is empty) and carries no reply/ping content.
//
// Returns the created message's ID (string).
async function postPoll(rest, threadId, { question, labels, multi = false, closeAt, now = Date.now(), nonce }) {
    assertNonEmptyString(threadId, 'threadId');
    assertNonEmptyString(question, 'question');
    assertNonEmptyString(nonce, 'nonce');
    if (nonce.length > DISCORD_LIMITS.maxNonceChars) throw new Error('postPoll: nonce exceeds Discord\'s 25-character limit');
    if (question.length > DISCORD_LIMITS.maxQuestionChars) throw new Error('postPoll: question exceeds Discord\'s 300-character limit');
    if (!Array.isArray(labels) || labels.length === 0) throw new Error('postPoll: at least one label is required');
    if (labels.length > DISCORD_LIMITS.maxAnswers) throw new Error(`postPoll: Discord allows at most ${DISCORD_LIMITS.maxAnswers} answers`);
    for (const label of labels) {
        assertNonEmptyString(label, 'postPoll: each label');
        if (label.length > DISCORD_LIMITS.maxAnswerChars) throw new Error('postPoll: a label exceeds Discord\'s 55-character answer limit');
    }
    if (!Number.isFinite(closeAt) || closeAt <= now) throw new Error('postPoll: closeAt must be a future timestamp');

    const durationHours = Math.ceil((closeAt - now) / HOUR_MS);
    if (durationHours > DISCORD_LIMITS.maxDurationHours) {
        throw new Error(`postPoll: closeAt is more than ${DISCORD_LIMITS.maxDurationHours} hours out, past Discord's poll duration cap`);
    }

    const body = {
        allowed_mentions: { parse: [] },
        nonce,
        enforce_nonce: true,
        poll: {
            question: { text: question },
            answers: labels.map(text => ({ poll_media: { text } })),
            duration: Math.max(DISCORD_LIMITS.minDurationHours, durationHours),
            allow_multiselect: !!multi,
            layout_type: 1,
        },
    };

    const response = await rest.post(`/channels/${threadId}/messages`, { body });
    if (!response || typeof response.id !== 'string') throw new Error('postPoll: unexpected response posting the poll message');
    return response.id;
}

async function fetchPollMessage(rest, threadId, messageId, context) {
    let message;
    try {
        message = await rest.get(`/channels/${threadId}/messages/${messageId}`);
    } catch (err) {
        throw new Error(`${context}: failed to fetch poll message (deleted or inaccessible): ${err.message}`);
    }
    if (!message || !message.poll) throw new Error(`${context}: message has no poll (deleted, malformed, or not a poll message)`);
    return message;
}

// Maps each entry of `labels` (in order) to the Discord answer_id it corresponds to,
// by matching answer text. Throws if the poll's answers don't exactly match `labels`,
// so a stale/mismatched label set never silently reports a wrong winner.
function mapAnswerIds(poll, labels, context) {
    const answers = poll.answers ?? [];
    if (answers.length !== labels.length) {
        throw new Error(`${context}: poll has ${answers.length} answers but ${labels.length} labels were given`);
    }
    const byText = new Map(answers.map(a => [a.poll_media?.text, a.answer_id]));
    return labels.map(label => {
        const answerId = byText.get(label);
        if (answerId === undefined) throw new Error(`${context}: no poll answer matches label "${label}"`);
        return answerId;
    });
}

function countsFromResults(poll, answerIds) {
    const byId = new Map((poll.results?.answer_counts ?? []).map(c => [c.id, c.count]));
    return answerIds.map(id => byId.get(id) ?? 0);
}

const FINALIZE_ATTEMPTS = 4;
const FINALIZE_RETRY_MS = 250;

// Reads the final results of a poll posted by postPoll. MUST be called at or after
// the poll's `closeAt` (the caller owns that timing; calling early would read partial,
// still-open vote counts as if final). `labels` must be the exact same list, in the
// same order, passed to postPoll - this both maps Discord's answer IDs back to 0-based
// indices and detects a mismatched/garbled label set.
//
// Discord finalizes native-poll results asynchronously after the poll's end time (a
// short "finalization race"): a GET right at expiry can still show `is_finalized:
// false` with partial counts. To get a trustworthy result, this calls the explicit
// expire endpoint exactly once (a no-op if Discord already finalized or expired it
// natively - never a second, redundant expire/poll) and then re-fetches with a few
// short retries. If results still aren't finalized after that, it throws rather than
// guessing a winner from unfinalized counts.
//
// Returns the 0-based winning index into `labels`, or null if nobody voted. Throws on
// a deleted message, a malformed/non-poll message, a label set that doesn't match the
// poll's answers, or results that never finalize.
async function result(rest, threadId, messageId, labels) {
    assertNonEmptyString(threadId, 'threadId');
    assertNonEmptyString(messageId, 'messageId');
    if (!Array.isArray(labels) || labels.length === 0) throw new Error('result: at least one label is required');

    let message = await fetchPollMessage(rest, threadId, messageId, 'result');
    let answerIds = mapAnswerIds(message.poll, labels, 'result');

    if (!message.poll.results?.is_finalized) {
        try {
            await rest.post(`/channels/${threadId}/polls/${messageId}/expire`);
        } catch (error) {
            if (error.status !== 400) throw error;
        }
        for (let attempt = 0; attempt < FINALIZE_ATTEMPTS; attempt++) {
            message = await fetchPollMessage(rest, threadId, messageId, 'result');
            answerIds = mapAnswerIds(message.poll, labels, 'result');
            if (message.poll.results?.is_finalized) break;
            if (attempt < FINALIZE_ATTEMPTS - 1) await sleep(FINALIZE_RETRY_MS);
        }
        if (!message.poll.results?.is_finalized) throw new Error('result: poll results never finalized');
    }

    return pickWinnerIndex(countsFromResults(message.poll, answerIds));
}

module.exports = {
    DISCORD_LIMITS, FIRST_WEEKEND_ID,
    zonedEpoch, ctCalendarParts, schedule, pickWinnerIndex, postPoll, result,
};
