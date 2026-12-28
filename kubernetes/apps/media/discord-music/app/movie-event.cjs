const VOICE_CHANNEL_NAME = 'Patch Cinema';

const CHANNEL_TYPE_VOICE = 2;
const ENTITY_TYPE_VOICE = 2;
const ENTITY_TYPE_EXTERNAL = 3;
const PRIVACY_LEVEL_GUILD_ONLY = 2;
const EVENT_STATUS_SCHEDULED = 1;
const EVENT_STATUS_ACTIVE = 2;
const EVENT_STATUS_COMPLETED = 3;
const EVENT_STATUS_CANCELED = 4;

const SWITCH_TO_VOICE_LEAD_MS = 15 * 60 * 1000;
const DEFAULT_RUNTIME_MIN = 150;
// Leave room for a long title, the link and full 20-digit snowflakes.
const MAX_MENTIONS_PER_MESSAGE = 70;

function isNotFound(err) {
    return err?.status === 404 || err?.code === 404 || err?.rawError?.code === 10070;
}

function eventName(week) {
    return `Movie Night: ${week.movie.label}`.slice(0, 100);
}

function buildDescription(ctx) {
    const { guildId, week } = ctx;
    const lines = [`This week's pick: ${week.movie.label}.`];
    if (week.threadId) lines.push(`Details and discussion: https://discord.com/channels/${guildId}/${week.threadId}`);
    return lines.join('\n').slice(0, 1000);
}

function runtimeMs(week) {
    return (week.movie.runtime ?? DEFAULT_RUNTIME_MIN) * 60000;
}

async function channelExists(ctx, channelId) {
    try {
        await ctx.rest.get(`/channels/${channelId}`);
        return true;
    } catch (err) {
        if (isNotFound(err)) return false;
        throw err;
    }
}

// Reuses the one "Patch Cinema" voice channel under the SideQuest category week
// over week instead of spawning a new one, and re-finds it by name if a crash
// lost the cached id before `save()`. Never deletes or touches any other channel.
async function ensureVoiceChannel(ctx) {
    const { rest, guildId, categoryId, week, save } = ctx;
    if (week.channelId && (await channelExists(ctx, week.channelId))) return;

    const channels = await rest.get(`/guilds/${guildId}/channels`);
    const existing = channels.find(c => c.type === CHANNEL_TYPE_VOICE && c.parent_id === categoryId && c.name === VOICE_CHANNEL_NAME);
    if (existing) {
        week.channelId = existing.id;
    } else {
        const created = await rest.post(`/guilds/${guildId}/channels`, {
            body: { name: VOICE_CHANNEL_NAME, type: CHANNEL_TYPE_VOICE, parent_id: categoryId },
        });
        week.channelId = created.id;
    }
    save();
}

// Crash recovery for the window between creating the event and persisting its id:
// look for an event already scheduled to start at this exact time before making
// another one. A canceled match there means a human already killed it; respect that.
async function findExistingEventAtStart(ctx) {
    const { rest, guildId, week } = ctx;
    const events = await rest.get(`/guilds/${guildId}/scheduled-events`);
    return events.find(e => e.creator_id === ctx.botId && e.name === eventName(week) &&
        Date.parse(e.scheduled_start_time) === week.startsAt);
}

async function createScheduledEvent(ctx) {
    const { rest, guildId, week, save } = ctx;
    const existing = await findExistingEventAtStart(ctx);
    if (existing) {
        if (existing.status === EVENT_STATUS_CANCELED) {
            week.cancelled = true;
        } else {
            week.eventId = existing.id;
        }
        save();
        return;
    }

    if (ctx.now >= week.startsAt) return;
    const created = await rest.post(`/guilds/${guildId}/scheduled-events`, {
        body: {
            name: eventName(week),
            privacy_level: PRIVACY_LEVEL_GUILD_ONLY,
            scheduled_start_time: new Date(week.startsAt).toISOString(),
            scheduled_end_time: new Date(week.startsAt + runtimeMs(week)).toISOString(),
            entity_type: ENTITY_TYPE_EXTERNAL,
            entity_metadata: { location: VOICE_CHANNEL_NAME },
            description: buildDescription(ctx),
        },
    });
    week.eventId = created.id;
    save();
}

async function fetchEvent(ctx) {
    const { rest, guildId, week } = ctx;
    try {
        return await rest.get(`/guilds/${guildId}/scheduled-events/${week.eventId}`);
    } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
    }
}

async function switchToVoice(ctx) {
    const { rest, guildId, week, save } = ctx;
    await rest.patch(`/guilds/${guildId}/scheduled-events/${week.eventId}`, {
        body: { entity_type: ENTITY_TYPE_VOICE, channel_id: week.channelId, entity_metadata: null },
    });
    week.switchedToVoice = true;
    save();
}

// Discord clears the subscriber list once an event goes active, so this is the
// last chance to learn who RSVP'd. Cache it for notifyGuests before activating.
async function fetchAllSubscribers(ctx) {
    const { rest, guildId, week } = ctx;
    const ids = [];
    let after;
    for (;;) {
        const query = new URLSearchParams({ limit: '100' });
        if (after) query.set('after', after);
        const page = await rest.get(`/guilds/${guildId}/scheduled-events/${week.eventId}/users`, { query });
        for (const entry of page) {
            const id = entry.user_id ?? entry.user?.id;
            if (id && !entry.user?.bot) ids.push(id);
        }
        if (page.length < 100) break;
        after = page[page.length - 1].user_id ?? page[page.length - 1].user?.id;
    }
    return [...new Set(ids)].filter(id => id !== ctx.botId);
}

async function activateEvent(ctx) {
    const { rest, guildId, week, save } = ctx;
    try {
        await rest.patch(`/guilds/${guildId}/scheduled-events/${week.eventId}`, { body: { status: EVENT_STATUS_ACTIVE } });
    } catch (err) {
        if (err.status !== 400 || (await fetchEvent(ctx))?.status !== EVENT_STATUS_ACTIVE) throw err;
    }
    week.activated = true;
    save();
}

// Call after a winning movie is queued, and again every few minutes until the
// event starts. No-ops once the week is cancelled or has no movie yet, so a
// human deleting the Discord event (or no poll winner existing) stays final.
async function ensureEvent(ctx) {
    const { week, save, now } = ctx;
    if (week.cancelled || !week.movie) return;

    const opening = now >= week.startsAt - SWITCH_TO_VOICE_LEAD_MS;
    if (!week.eventId) {
        if (opening) await ensureVoiceChannel(ctx);
        await createScheduledEvent(ctx);
        if (!week.eventId || !opening) return;
    }
    if (!opening) return;

    const event = await fetchEvent(ctx);
    if (!event || [EVENT_STATUS_CANCELED, EVENT_STATUS_COMPLETED].includes(event.status)) {
        week.cancelled = true;
        save();
        return;
    }
    await ensureVoiceChannel(ctx);
    if (event.entity_type === ENTITY_TYPE_EXTERNAL && event.status === EVENT_STATUS_SCHEDULED) {
        await switchToVoice(ctx);
    }
    if (now < week.startsAt) return;
    if (!week.subscribers) {
        week.subscribers = await fetchAllSubscribers(ctx);
        save();
    }
    if (event.status === EVENT_STATUS_SCHEDULED) await activateEvent(ctx);
}

function chunkArray(items, size) {
    const out = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

function dedupeSubscribers(ids, botId) {
    return [...new Set((ids ?? []).filter(id => id && id !== botId))];
}

// RSVP-only ping at showtime, posted in the forum thread so it reaches people
// already following the week's discussion. `ready` must be true and carry a
// real messageUrl (the prepared Watch Together launch button) or nothing is
// sent and nothing claims readiness; `week.notified` makes the whole thing a
// one-shot per week, and `week.notifiedChunks` resumes mid-send after a crash
// instead of re-pinging guests who already got a message this week.
async function notifyGuests(ctx, { messageUrl, ready }) {
    const { rest, week, save, botId } = ctx;
    if (week.notified) return { sent: false, reason: 'already-notified' };
    if (!ready || !messageUrl) return { sent: false, reason: 'not-ready' };
    if (!week.threadId) return { sent: false, reason: 'no-thread' };

    const subscribers = dedupeSubscribers(week.subscribers, botId);
    const chunks = subscribers.length ? chunkArray(subscribers, MAX_MENTIONS_PER_MESSAGE) : [[]];
    const alreadySent = week.notifiedChunks ?? 0;

    for (let i = alreadySent; i < chunks.length; i++) {
        const mentions = chunks[i];
        const header = `**${week.movie.label}** · Join <#${week.channelId}> and press [Watch Together](${messageUrl}). One viewer hosts with Jellyfin.`;
        const content = mentions.length ? `${header}\n${mentions.map(id => `<@${id}>`).join(' ')}` : header;
        await rest.post(`/channels/${week.threadId}/messages`, {
            body: { content, allowed_mentions: { parse: [], users: mentions },
                nonce: `${week.id}:ping:${i}`, enforce_nonce: true },
        });
        week.notifiedChunks = i + 1;
        save();
    }

    week.notified = true;
    save();
    return { sent: true, recipients: subscribers.length, messages: chunks.length };
}

module.exports = {
    ensureEvent,
    notifyGuests,
    buildDescription,
    chunkArray,
    dedupeSubscribers,
    VOICE_CHANNEL_NAME,
    CHANNEL_TYPE_VOICE,
    ENTITY_TYPE_VOICE,
    ENTITY_TYPE_EXTERNAL,
    EVENT_STATUS_SCHEDULED,
    EVENT_STATUS_ACTIVE,
    EVENT_STATUS_COMPLETED,
    EVENT_STATUS_CANCELED,
    SWITCH_TO_VOICE_LEAD_MS,
    MAX_MENTIONS_PER_MESSAGE,
};
