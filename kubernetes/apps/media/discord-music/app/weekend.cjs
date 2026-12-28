const fs = require('node:fs');
const { schedule, postPoll, result } = require('./weekend-polls.cjs');
const { ensureEvent, notifyGuests } = require('./movie-event.cjs');

const guildId = '1564671275316543508';
const forumId = '1565145620509888662';
const categoryId = '1564671276704866317';
const stamp = ms => `<t:${Math.floor(ms / 1000)}:F>`;
const hour = 3600000;

async function announce({ rest, week, save }, key, content) {
    if (week[key]) return;
    const message = await rest.post(`/channels/${week.threadId}/messages`, { body: {
        content, allowed_mentions: { parse: [] }, nonce: `${week.id}:${key}`, enforce_nonce: true,
    } });
    week[key] = message.id;
    save();
}

async function openThread({ rest, week, save, botId, calendar }) {
    const name = `Movie night · Weekend of ${week.id}`;
    // Forum creation has no nonce. Recover a thread created just before a crash.
    const { threads } = await rest.get(`/guilds/${guildId}/threads/active`);
    const existing = threads.find(t => t.parent_id === forumId && t.owner_id === botId && t.name === name);
    const thread = existing || await rest.post(`/channels/${forumId}/threads`, { body: {
        name, auto_archive_duration: 10080, message: {
            content: `**When can you watch?** Vote for every time that works for you. Times on the ballot are Central.\n\n` +
                `**Nominate one movie** by ${stamp(calendar.nominationsClose)}. Search beyond Jellyfin, too. The first ten distinct picks make the ballot.\n\n` +
                `Both polls close ${stamp(calendar.closeAt)}. Most votes wins; ties go to the first listed option. Patch requests only the winner if it’s missing.`,
            allowed_mentions: { parse: [] },
            components: [{ type: 1, components: [{ type: 2, style: 1, custom_id: `nominate:${week.id}`, label: 'Nominate a movie' }] }],
        },
    } });
    week.threadId = thread.id;
    save();
}

function ballot(nominations, suggestions) {
    const choices = [];
    const seen = new Set();
    for (const { mediaId, label } of [...nominations, ...suggestions]) {
        if (!Number.isSafeInteger(mediaId) || mediaId <= 0 || seen.has(mediaId) || !label) continue;
        seen.add(mediaId);
        let text = label.slice(0, 55);
        if (choices.some(c => c.label === text)) text = `${label.slice(0, 37)} · ${mediaId}`;
        choices.push({ mediaId, label: text });
        if (choices.length === 10 || (choices.length >= 5 && choices.length >= nominations.length)) break;
    }
    return choices;
}

async function tick(ctx) {
    const { week, rest, save, now, calendar, media } = ctx;
    const { openAt, closeAt, nominationsClose, slots } = calendar;
    if (now < openAt || week.cancelled || week.skipped || week.done) return;
    if (!week.threadId) {
        if (now >= nominationsClose) return;
        await openThread(ctx);
    }
    const times = slots.map(s => s.label);
    if (now < closeAt) {
        if (!week.timePoll) {
            week.timePoll = await postPoll(rest, week.threadId, { question: 'When can you watch? Pick all that work (Central time).',
                labels: times, multi: true, closeAt, now, nonce: `${week.id}:times` });
            save();
        }
        if (now < nominationsClose || week.moviePoll) return;
        if (!week.choices) {
            const suggestions = week.nominations.length < 5 ? await media.suggestions() : [];
            const choices = ballot(week.nominations, suggestions);
            if (choices.length < 2) return;
            week.choices = choices;
            save();
        }
        week.moviePoll = await postPoll(rest, week.threadId, { question: 'Which movie should we watch?',
            labels: week.choices.map(c => c.label), multi: false, closeAt, now, nonce: `${week.id}:movies` });
        save();
        return;
    }
    if (!week.movie) {
        const time = week.timePoll ? await result(rest, week.threadId, week.timePoll, times) : null;
        const pick = week.moviePoll ? await result(rest, week.threadId, week.moviePoll, week.choices.map(c => c.label)) : null;
        if (time === null || pick === null || now >= slots[time].startsAt + hour) {
            await announce(ctx, 'skip', 'No screening this weekend. We need a winning movie and a time with votes before showtime.');
            week.skipped = true;
            save();
            return;
        }
        week.startsAt = slots[time].startsAt;
        week.movie = week.choices[pick];
        save();
    }
    if (now > week.startsAt + hour) return;
    await announce(ctx, 'winner', `**${week.movie.label}** won! Showtime: ${stamp(week.startsAt)}.`);
    // A missing Discord permission must not delay the download, or vice versa.
    if (!week.delivery && now < week.startsAt && now >= (week.retryMedia || 0)) {
        const status = await media.prepare(week.movie).catch(() => 'failed');
        if (status === 'failed') week.retryMedia = now + 15 * 60000;
        else week.delivery = status;
        save();
    }
    if (week.delivery) {
        const message = { available: 'Already in Jellyfin.', queued: 'Download requested. Patch will check Jellyfin at showtime.',
            pending: 'Waiting for approval in Seerr.', duplicate: 'Already requested. Patch will check Jellyfin at showtime.' }[week.delivery];
        if (message) await announce(ctx, 'download', message);
    } else if (week.retryMedia) await announce(ctx, 'downloadError', 'Patch couldn’t confirm the download. Retrying every 15 minutes until showtime.');
    if (now < week.startsAt - 900000 && week.retryEvent > now) return;
    try {
        await ensureEvent(ctx);
    } catch (error) {
        if (error.code !== 50013 && error.code !== 50001) throw error;
        week.retryEvent = now + 15 * 60000;
        save();
        await announce(ctx, 'permissions', 'Patch needs **Create Events** and access to the movie voice channel to schedule the reminder.');
    }
    if (week.eventId && !week.cancelled) {
        await announce(ctx, 'rsvp', `Mark **Interested** for a reminder: https://discord.com/events/${guildId}/${week.eventId}`);
    }
    if (week.cancelled || now < week.startsAt || !week.channelId) return;
    if (!week.messageUrl) {
        week.messageUrl = await media.start(week.channelId, week.movie, week.id);
        if (!week.messageUrl) {
            await announce(ctx, 'delayed', 'The screening isn’t ready yet. Patch will check Jellyfin and the voice room for up to an hour.');
            return;
        }
        save();
    }
    if (!week.notified) await notifyGuests(ctx, { messageUrl: week.messageUrl, ready: Boolean(week.messageUrl) });
    if (week.messageUrl && week.notified) {
        week.done = true;
        save();
    }
}

function accept(week, calendar, now, user, choice) {
    if (now >= calendar.nominationsClose || week.id !== calendar.id) return 'Nominations are closed.';
    if (week.nominations.some(n => n.user === user)) return 'You already nominated a movie this week.';
    if (week.nominations.some(n => n.mediaId === choice.mediaId)) return 'Already nominated. Choose another movie.';
    if (week.nominations.length >= 10) return 'This week’s ballot is full.';
    week.nominations.push({ user, mediaId: choice.mediaId, label: choice.label });
    return null;
}

async function nominate(interaction, context, search) {
    const { week, save, calendar } = context;
    const user = interaction.user.id;
    const prompt = `movie:${interaction.id}`;
    if (interaction.channelId !== week.threadId || Date.now() >= calendar.nominationsClose) {
        return interaction.reply({ content: 'Nominations are closed for this weekend.', flags: 64 });
    }
    await interaction.showModal({ title: 'Nominate a movie', custom_id: prompt, components: [{ type: 1,
        components: [{ type: 4, style: 1, custom_id: 'title', label: 'Movie title', required: true, max_length: 100 }] }] });
    const modal = await interaction.awaitModalSubmit({ time: 120000, filter: i => i.user.id === user && i.customId === prompt }).catch(() => null);
    if (!modal) return;
    await modal.deferReply({ flags: 64 });
    const finish = content => modal.editReply({ content, components: [], allowedMentions: { parse: [] } });
    const title = modal.fields.getTextInputValue('title').trim();
    if (!title) return finish('Enter a movie title.');
    const choices = await search(title).catch(() => null);
    if (!choices) return finish('Could not reach the movie catalog. Try again shortly.');
    if (!choices.length) return finish('No matching movie. Try another title.');
    const message = await modal.editReply({ content: 'Which movie? Only the winning title will be requested.',
        components: [{ type: 1, components: [{ type: 3, custom_id: prompt, options: choices.map((c, i) => ({
            label: c.label.slice(0, 100), description: c.detail.slice(0, 100), value: String(i),
        })) }] }] });
    const click = await message.awaitMessageComponent({ time: 120000, filter: i => i.user.id === user && i.customId === prompt }).catch(() => null);
    if (!click) return finish('Selection expired. Press Nominate a movie to try again.');
    await click.deferUpdate();
    const choice = choices[Number(click.values[0])];
    const error = accept(week, calendar, Date.now(), user, choice);
    if (error) return finish(error);
    save();
    return finish(`Nominated **${choice.label}**. Voting opens ${stamp(calendar.nominationsClose)}.`);
}

function configure(client, watch, request) {
    const file = '/movie-night/week.json';
    let week = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    function save() {
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(week), { mode: 0o600, flush: true });
        fs.renameSync(`${file}.tmp`, file);
    }
    const warn = error => console.warn('Movie night:', error.code ?? error.name);
    function context() {
        const now = Date.now();
        const calendar = schedule(now);
        if (week?.id !== calendar.id) week = { id: calendar.id, nominations: [] };
        return { rest: client.rest, botId: client.user.id, guildId, categoryId, calendar, week, now, save };
    }
    client.on('interactionCreate', interaction => {
        if (interaction.guildId === guildId && interaction.isButton() && interaction.customId.startsWith('nominate:')) {
            nominate(interaction, context(), query => request.weekend(guildId, { query })).catch(warn);
        }
    });
    async function run() {
        try {
            if (client.isReady() && client.guilds.cache.has(guildId)) {
                const ctx = context();
                await tick({ ...ctx, media: {
                    suggestions: watch.suggestions,
                    prepare: async movie => await watch.findMovie(movie) ? 'available' :
                        (await request.weekend(guildId, { mediaId: movie.mediaId })).status,
                    start: (channelId, movie, id) => watch.startMovie(client, guildId, channelId, movie, id),
                } });
            }
        } catch (error) { warn(error); }
        finally { setTimeout(run, 60000).unref(); }
    }
    if (client.isReady()) run();
    else client.once('clientReady', run);
}

module.exports = { configure, tick, accept, ballot };
