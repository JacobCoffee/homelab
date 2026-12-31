// Mounted in Elite Music's commands/music directory so its existing command loader,
// cooldowns and guild slash-command registration also handle /watch.
const { randomBytes } = require('node:crypto');
const { request } = require('node:http');
const { setTimeout: sleep } = require('node:timers/promises');
const { SlashCommandBuilder, EmbedBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder, escapeMarkdown } = require('discord.js');
const { resolveVideo } = require('/script/youtube.cjs');

const publicServer = 'https://media.z7x.org';
const youtubePublic = 'https://cinema.z7x.org';
const rooms = '/Moonfin/WatchParty/Rooms';
const waiting = new Set();
let api;

const data = new SlashCommandBuilder().setName('watch').setDescription('Start a group watch with Patch');
for (const [name, label] of [['movie', 'movie'], ['tv', 'TV show']]) {
    data.addSubcommand(sub => {
        sub.setName(name).setDescription(`Invite this channel to watch a ${label}`)
            .addStringOption(o => o.setName('title').setDescription(`Choose a ${label} from Jellyfin`)
                .setRequired(true).setAutocomplete(true).setMinLength(1).setMaxLength(100));
        if (name === 'tv') {
            sub.addIntegerOption(o => o.setName('season').setDescription('Season number (0 for specials)').setMinValue(0).setRequired(true))
                .addIntegerOption(o => o.setName('episode').setDescription('Episode number').setMinValue(1).setRequired(true));
        }
        return sub.addStringOption(o => o.setName('player').setDescription('Everyone must use the same player')
            .addChoices({ name: 'Patch Cinema (in Discord)', value: 'cinema' },
                { name: 'Jellyfin Web (SyncPlay)', value: 'web' }, { name: 'Moonfin', value: 'moonfin' }));
    });
}
data.addSubcommand(sub => sub.setName('youtube').setDescription('Watch a YouTube video with Patch')
    .addStringOption(o => o.setName('url').setDescription('YouTube video URL').setRequired(true)));

function cinema(interaction, path, body) {
    return new Promise((resolve, reject) => {
        const req = request({ socketPath: process.env.CINEMA_SOCKET || '/run/patch/cinema.sock', path, method: 'POST',
            headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(1200) }, res => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('error', reject);
            res.on('end', () => {
                try { resolve({ ...JSON.parse(data || '{}'), httpStatus: res.statusCode }); }
                catch (error) { reject(error); }
            });
        });
        req.on('error', reject);
        req.end(JSON.stringify({ guild: interaction.guildId, channel: interaction.channelId, ...body }));
    });
}

// The dedicated button never carries a URL or token; only an opaque invite id.
async function launchYoutube(interaction) {
    const voice = interaction.guild?.voiceStates.cache.get(interaction.user.id);
    if (voice?.channelId !== interaction.channelId) {
        return interaction.reply({ content: 'Join this voice channel first, then click Watch Together.', ephemeral: true });
    }
    const invite = interaction.customId.slice('youtube:'.length);
    try {
        const result = await cinema(interaction, '/youtube/ticket', { invite, user: interaction.user.id });
        if (result.httpStatus === 404) return interaction.reply({ content: 'This invite expired or was replaced. Use the latest Watch Together button.', ephemeral: true });
        if (result.httpStatus !== 200 || !result.ticket) throw new Error('Cinema unavailable');
        const link = new ButtonBuilder().setStyle(ButtonStyle.Link)
            .setURL(`${youtubePublic}/youtube#${result.ticket}`).setLabel('Open in browser');
        await interaction.reply({ ephemeral: true, content: 'Stay in voice and open your private link within two minutes. It works once.',
            components: [new ActionRowBuilder().addComponents(link)] });
    } catch (error) {
        // Never log the ticket or the invite URL, only the failure stage.
        console.warn('YouTube launch failed:', error.code ?? error.name, error.status ?? '');
        if (interaction.replied || interaction.deferred || error.code === 10062 || error.code === 40060) return;
        await interaction.reply({ ephemeral: true, content: 'Patch is reconnecting. Try again in a few seconds.' })
            .catch(() => console.warn('YouTube launch reply failed'));
    }
}

async function launch(interaction) {
    const voice = interaction.guild?.voiceStates.cache.get(interaction.user.id);
    if (voice?.channelId !== interaction.channelId) {
        return interaction.reply({ content: 'Join this voice channel first, then click Watch Together.', ephemeral: true });
    }
    let stage = 'screening';
    try {
        const { httpStatus } = await cinema(interaction, '/launch', { invite: interaction.customId.slice('cinema:'.length) });
        if (httpStatus === 404) return interaction.reply({ content: 'This invite expired or was replaced. Use the latest Watch Together button.', ephemeral: true });
        if (httpStatus !== 200) throw new Error('Cinema unavailable');
        stage = 'activity';
        await interaction.launchActivity();
    } catch (error) {
        // Discord interaction URLs include tokens. Log only the stage and error code.
        console.warn('Cinema launch failed:', stage, error.code ?? error.name, error.status ?? '');
        if (interaction.replied || interaction.deferred || error.code === 10062 || error.code === 40060) return;
        const retry = new ButtonBuilder().setStyle(ButtonStyle.Primary)
            .setCustomId(interaction.customId).setLabel('Try Watch Together again');
        await interaction.reply({ ephemeral: true, components: [new ActionRowBuilder().addComponents(retry)],
            content: stage === 'screening' ? 'Patch is reconnecting. Try again in a few seconds with this invite.'
                : 'If Patch is already open in voice, select **Join Activity** there. Otherwise close Patch and try again here.' });
    }
}

// Use the dedicated user's session. The Discord-facing command never takes a URL or a token.
function configure(client, server, auth, userId) {
    api = async (path, { body, token, image, timeout = 8000 } = {}) => {
        const headers = { Authorization: auth };
        if (token) headers['X-Moonfin-Room-Token'] = token;
        if (body) headers['Content-Type'] = 'application/json';
        const response = await fetch(server + path, {
            method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeout), redirect: 'error',
        });
        if (!response.ok) throw new Error(`Jellyfin HTTP ${response.status}`);
        if (image) return Buffer.from(await response.arrayBuffer());
        if (response.status !== 204) return response.json();
    };
    api.userId = userId;
    const tracked = new Map();
    api.tracked = tracked;
    client.on('interactionCreate', async interaction => {
        if (interaction.isButton() && interaction.customId.startsWith('cinema:')) {
            return launch(interaction).catch(error => console.warn('Cinema launch reply failed:', error.code ?? error.name));
        }
        if (interaction.isButton() && interaction.customId.startsWith('youtube:')) {
            return launchYoutube(interaction).catch(error => console.warn('YouTube launch reply failed:', error.code ?? error.name));
        }
        if (!interaction.isAutocomplete() || interaction.commandName !== 'watch') return;
        const query = interaction.options.getFocused().trim();
        const items = query ? await search(interaction.options, query, 1800).catch(() => []) : [];
        const choices = items.map(item => ({
            name: `${item.Name}${item.ProductionYear ? ` (${item.ProductionYear})` : ''}`.slice(0, 100), value: item.Id,
        }));
        await interaction.respond(choices).catch(() => console.warn('Watch suggestions expired'));
    });
    return rooms => updateInvites(client, tracked, rooms);
}

async function search(options, query, timeout) {
    const type = options.getSubcommand() === 'movie' ? 'Movie' : 'Series';
    const filter = /^[a-f\d]{32}$|^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(query)
        ? { Ids: query } : { SearchTerm: query };
    const params = new URLSearchParams({ UserId: api.userId, IncludeItemTypes: type, Recursive: true,
        IsMissing: false, Limit: 25, Fields: timeout ? 'Genres' : 'Genres,Overview', ...filter });
    const result = await api(`/Items?${params}`, { timeout });
    return result.Items.filter(item => item.Type === type && item.LocationType !== 'Virtual');
}

async function resolve(options) {
    const query = options.getString('title').trim();
    if (!query) return;
    const items = await search(options, query);
    const matches = items.length > 1 ? items.filter(i => i.Name.toLowerCase() === query.toLowerCase()) : items;
    if (matches.length !== 1) return;
    const title = matches[0];
    if (title.Type === 'Movie') return { title, video: title };
    const season = options.getInteger('season');
    const episode = options.getInteger('episode');
    const params = new URLSearchParams({ UserId: api.userId, Season: season, IsMissing: false, Fields: 'Overview' });
    const { Items } = await api(`/Shows/${title.Id}/Episodes?${params}`);
    const video = Items.find(i => i.Type === 'Episode' && i.LocationType !== 'Virtual' &&
        i.ParentIndexNumber === season && i.IndexNumber <= episode && (i.IndexNumberEnd ?? i.IndexNumber) >= episode);
    return { title, video };
}

async function openRoom(player, id) {
    if (player === 'moonfin') {
        const { room, token } = await api(rooms, { body: { content_id: id } });
        const path = `${rooms}/${room.room_id}`;
        return {
            code: room.code, link: `${publicServer}/Moonfin/Party/${room.code}`,
            async joined() {
                // A snapshot also keeps the lobby alive until the first viewer arrives.
                const { messages } = await api(`${path}/Events?cursor=0&wait=0`, { token });
                const state = messages.find(m => m.type === 'snapshot')?.room;
                if (!state) throw new Error('Moonfin room ended');
                return state.members.some(m => !m.is_self && m.connected);
            },
            leave: () => api(`${path}/Leave`, { token, body: {} }),
        };
    }
    const code = `Patch ${randomBytes(3).toString('hex').toUpperCase()}`;
    const { GroupId } = await api('/SyncPlay/New', { body: { GroupName: code } });
    const leave = () => api('/SyncPlay/Leave', { body: {} });
    try {
        await api('/SyncPlay/SetNewQueue', { body: { PlayingQueue: [id], PlayingItemPosition: 0, StartPositionTicks: 0 } });
        await api('/SyncPlay/Pause', { body: {} });
        // Patch has no video player and will never report a buffered frame.
        await api('/SyncPlay/SetIgnoreWait', { body: { IgnoreWait: true } });
        const group = () => api(`/SyncPlay/${GroupId}`);
        if ((await group()).State === 'Idle') throw new Error('SyncPlay rejected the queue');
        return { code, link: `${publicServer}/web/`, joined: async () => (await group()).Participants.length > 1, leave };
    } catch (error) {
        await leave();
        throw error;
    }
}

function screening({ title, video }) {
    const number = n => String(n).padStart(2, '0');
    const episode = video.Type === 'Episode' ? `S${number(video.ParentIndexNumber)}E${number(video.IndexNumber)} · ${video.Name}` : null;
    return { title: title.Name, episode, year: title.ProductionYear, rating: video.OfficialRating || title.OfficialRating,
        duration: video.RunTimeTicks / 10000000, overview: video.Overview?.slice(0, 650), itemId: video.Id,
        posterId: title.Id, genre: title.Genres?.[0] };
}

function card(client, { title, year, rating, episode, duration, overview, genre }) {
    const details = [year, rating, duration && `${Math.round(duration / 60)} min`, genre].filter(Boolean).join(' · ');
    const description = [episode && escapeMarkdown(episode), details, overview && escapeMarkdown(overview)].filter(Boolean).join('\n');
    return new EmbedBuilder().setColor(client.config.embedColour)
        .setAuthor({ name: `Patch · ${episode ? 'TV' : 'Movie'} night`, iconURL: client.user.displayAvatarURL() })
        .setTitle(title.slice(0, 256)).setDescription(description || 'Group watch');
}

function cinemaCard(client, room, inviter) {
    const embed = card(client, room);
    if (room.status === 'Ended') return embed.setFooter({ text: `Screening ended · Invited by ${inviter}` });
    const lobby = room.status === 'Waiting for host' || room.status === 'Ready to resume';
    const progress = room.minute ? ` · ${room.minute} min in` : '';
    return embed.addFields({
        name: `${room.status} · ${room.viewers} watching${progress}`,
        value: lobby ? 'Join voice and press **Watch Together**. A **Media Curator** presses **Start screening**, or anyone can host with Jellyfin. Guests join without an account.'
            : 'Join voice and press **Watch Together**. No Jellyfin account needed for guests.',
    }).setFooter({ text: `Invited by ${inviter} · Anyone can pause. The host resumes.` });
}

async function posterFile({ posterId, title }) {
    if (!posterId) return;
    const attachment = await api(`/Items/${posterId}/Images/Primary?maxWidth=320&format=Jpg`, { image: true, timeout: 4000 })
        .catch(() => null);
    if (attachment) return { attachment, name: 'poster.jpg', description: `${title} poster`.slice(0, 1024) };
}

function inviteKey(room) {
    const key = `${room.itemId}:${room.status}:${room.viewers}:${room.minute}`;
    return room.youtube ? `${key}:${room.queued}` : key;
}

function youtubeCard(client, room, inviter) {
    const embed = new EmbedBuilder().setColor(client.config.embedColour)
        .setAuthor({ name: 'Patch · YouTube watch party', iconURL: client.user.displayAvatarURL() })
        .setTitle(room.title.slice(0, 256))
        .setThumbnail(`https://i.ytimg.com/vi/${room.videoId}/hqdefault.jpg`);
    if (room.author) embed.setDescription(escapeMarkdown(room.author).slice(0, 4096));
    if (room.status === 'Ended') return embed.setFooter({ text: `Screening ended · Invited by ${inviter}` });
    const lobby = room.status === 'Waiting for host';
    const progress = room.minute ? ` · ${room.minute} min in` : '';
    const queued = room.queued ? ` · ${room.queued} queued` : '';
    return embed.addFields({
        name: `${room.status} · ${room.viewers} watching${progress}${queued}`,
        value: lobby ? 'Join voice and press **Watch Together** to get your private browser link. No Jellyfin account needed.'
            : 'Join voice and press **Watch Together**. Anyone in voice can pause, seek or queue another video.',
    }).setFooter({ text: `Invited by ${inviter} · Official YouTube player` });
}

// Edit by channel/message ID, never the short-lived interaction token. Retain the
// attachment between edits and only upload a new poster when the title changes.
async function updateInvites(client, tracked, rooms) {
    const current = new Set();
    for (const room of rooms) {
        for (const message of room.messages) {
            current.add(message.id);
            let entry = tracked.get(message.id);
            if (!entry) {
                entry = { ...message };
                tracked.set(message.id, entry);
            }
            entry.room = room;
        }
    }
    for (const [id, entry] of tracked) {
        const ended = !current.has(id);
        const room = entry.room;
        const key = ended ? 'Ended' : inviteKey(room);
        const channel = client.channels.cache.get(room.channel);
        if (entry.deleted || !channel?.messages || channel.guildId !== room.guild) {
            if (ended) tracked.delete(id);
            continue;
        }
        if (entry.key === key || entry.retryAt > Date.now()) continue;
        try {
            const display = ended ? { ...room, status: 'Ended' } : room;
            const embed = room.youtube ? youtubeCard(client, display, entry.inviter) : cinemaCard(client, display, entry.inviter);
            const payload = { embeds: [embed], allowedMentions: { parse: [] } };
            let hasPoster = entry.hasPoster;
            if (!room.youtube) {
                const changed = entry.posterId !== room.posterId;
                if (changed) {
                    const file = await posterFile(room);
                    payload.attachments = [];
                    if (file) payload.files = [file];
                    hasPoster = Boolean(file);
                }
                if (hasPoster) embed.setThumbnail('attachment://poster.jpg');
            }
            if (ended) payload.components = [];
            await channel.messages.edit(id, payload);
            if (ended) tracked.delete(id);
            else Object.assign(entry, { key, posterId: room.posterId, hasPoster });
        } catch (error) {
            if (error.code === 10008 || error.code === 10003) entry.deleted = true;
            else {
                entry.retryAt = Date.now() + 60000;
                console.warn('Cinema invite update failed:', error.code ?? error.name);
            }
        }
    }
}

async function invite(interaction, player, room, selection) {
    return postInvite(interaction, player, room, selection, interaction.user.displayName, payload => interaction.editReply(payload));
}

async function postYoutubeInvite(target, room, inviter, send) {
    const embed = youtubeCard(target.client, room, inviter);
    const button = new ButtonBuilder().setStyle(ButtonStyle.Primary).setCustomId(`youtube:${room.invite}`).setLabel('Watch Together');
    const sent = await send({ embeds: [embed], components: [new ActionRowBuilder().addComponents(button)], allowedMentions: { parse: [] } });
    const message = { id: sent.id, inviter };
    const result = await cinema(target, '/youtube/invite', { invite: room.invite, message });
    if (result.httpStatus !== 204) throw new Error('Cinema invite expired');
    const initial = { ...room, guild: target.guildId, channel: target.channelId };
    api.tracked.set(sent.id, { ...message, room: initial, key: inviteKey(initial) });
    return sent.url;
}

// Only the resolved metadata goes to Cinema. YouTube serves video to each browser.
async function executeYoutube(interaction) {
    const inVoice = interaction.channelId === interaction.member.voice.channelId;
    const url = interaction.options.getString('url').trim();
    await interaction.deferReply();
    if (!inVoice) return await interaction.editReply('Join a voice channel and run /watch in its chat so everyone opens the same screening.');
    try {
        const video = await resolveVideo(url).catch(() => null);
        if (!video) return await interaction.editReply('That YouTube link is invalid or unavailable.');
        const result = await cinema(interaction, '/youtube/rooms', { video, user: interaction.user.id });
        if (result.httpStatus === 409) return await interaction.editReply('A screening is in progress. Finish it or use another voice channel.');
        if (result.httpStatus === 429) return await interaction.editReply('This room’s queue is full. Wait for a video to finish before adding more.');
        if (result.queued) return await interaction.editReply({
            content: `Queued **${escapeMarkdown(result.video.title)}**.`, allowedMentions: { parse: [] },
        });
        if (result.httpStatus !== 201 || !result.invite) throw new Error('Cinema unavailable');
        await postYoutubeInvite(interaction, result, interaction.user.displayName, payload => interaction.editReply(payload));
    } catch (error) {
        console.warn('YouTube watch party failed:', error.code ?? error.name);
        await interaction.editReply({ content: 'Could not host this screening. Check Patch Cinema or try again.', embeds: [], components: [], attachments: [] })
            .catch(() => console.warn('YouTube invite no longer available'));
    }
}

async function postInvite(target, player, room, selection, inviter, send) {
    const info = screening(selection);
    const moon = player === 'moonfin';
    const embedded = player === 'cinema';
    const embed = embedded ? cinemaCard(target.client, { ...info, ...room }, inviter)
        : card(target.client, info).addFields({ name: moon ? 'Moonfin' : 'Jellyfin Web', value: moon
            ? `Open Watch Parties and enter **${room.code}**. The first viewer gets the remote.`
            : `Open SyncPlay and choose **${room.code}**. Press play when everyone is ready.` })
        .setFooter({ text: `Invited by ${inviter} · Sign in with your own Jellyfin account` });
    const button = embedded
        ? new ButtonBuilder().setStyle(ButtonStyle.Primary).setCustomId(`cinema:${room.invite}`).setLabel('Watch Together')
        : new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(room.link).setLabel(moon ? 'Open Moonfin invite' : 'Open Jellyfin');
    const poster = selection.title.ImageTags?.Primary && await posterFile(info);
    if (poster) embed.setThumbnail('attachment://poster.jpg');
    const sent = await send({ embeds: [embed], files: poster ? [poster] : [],
        components: [new ActionRowBuilder().addComponents(button)], allowedMentions: { parse: [] } });
    if (!embedded) return;
    const message = { id: sent.id, inviter };
    const result = await cinema(target, '/invite', { invite: room.invite, message });
    if (result.httpStatus !== 204) throw new Error('Cinema invite expired');
    const initial = { ...info, ...room, guild: target.guildId, channel: target.channelId };
    api.tracked.set(sent.id, { ...message, room: initial, key: inviteKey(initial),
        posterId: info.posterId, hasPoster: Boolean(poster) });
    return sent.url;
}

async function libraryMovies(filter) {
    const params = new URLSearchParams({ UserId: api.userId, IncludeItemTypes: 'Movie', Recursive: true,
        Fields: 'ProviderIds,Genres,Overview,PlayAccess', IsMissing: false, Limit: 25, ...filter });
    const { Items } = await api(`/Items?${params}`);
    return Items.filter(item => item.Type === 'Movie' && item.PlayAccess === 'Full' && item.RunTimeTicks > 0 &&
        item.LocationType !== 'Virtual' && item.ProviderIds?.Tmdb);
}

async function suggestions() {
    return (await libraryMovies({ SortBy: 'Random' })).map(item => ({
        mediaId: Number(item.ProviderIds.Tmdb), label: item.ProductionYear ? `${item.Name} (${item.ProductionYear})` : item.Name,
    }));
}

async function findMovie({ mediaId }) {
    // This Jellyfin version ignores AnyProviderIdEquals. Check the provider ID
    // ourselves and fetch the full description only for the exact match.
    for (let start = 0; ; start += 250) {
        const params = new URLSearchParams({ UserId: api.userId, IncludeItemTypes: 'Movie', Recursive: true,
            Fields: 'ProviderIds', IsMissing: false, Limit: 250, StartIndex: start, EnableImages: false, EnableUserData: false });
        const { Items, TotalRecordCount } = await api(`/Items?${params}`);
        const match = Items.find(item => Number(item.ProviderIds?.Tmdb) === mediaId);
        if (match) return (await libraryMovies({ Ids: match.Id })).find(item => Number(item.ProviderIds.Tmdb) === mediaId);
        if (!Items.length || start + Items.length >= TotalRecordCount) return null;
    }
}

async function startMovie(client, guildId, channelId, movie, weekId) {
    const video = await findMovie(movie);
    if (!video) return null;
    const channel = await client.channels.fetch(channelId);
    if (channel.guildId !== guildId || !channel.isVoiceBased()) throw new Error('Invalid cinema channel');
    const target = { client, guildId, channelId };
    const selection = { title: video, video };
    const room = await cinema(target, '/rooms', { selection: screening(selection) });
    if (room.httpStatus === 409) return null;
    if (!room.invite) throw new Error('Cinema unavailable');
    return postInvite(target, 'cinema', room, selection, 'Patch Movie Night', payload =>
        channel.send({ ...payload, nonce: `night:${weekId}`, enforceNonce: true }));
}

async function execute(interaction) {
    if (interaction.options.getSubcommand() === 'youtube') return executeYoutube(interaction);
    const inVoice = interaction.channelId === interaction.member.voice.channelId;
    const player = interaction.options.getString('player') || (inVoice ? 'cinema' : 'web');
    await interaction.deferReply();
    let room;
    let locked = false;
    try {
        if (player === 'cinema' && !inVoice) {
            return await interaction.editReply('Join a voice channel and run /watch in its chat so everyone opens the same screening.');
        }
        const selection = await resolve(interaction.options);
        if (!selection) return await interaction.editReply('Choose a matching title from the Jellyfin suggestions.');
        if (!selection.video) return await interaction.editReply('That episode is unavailable. Check the season and episode numbers.');
        if (player === 'cinema') {
            const result = await cinema(interaction, '/rooms', { selection: screening(selection) });
            if (result.httpStatus === 409) return await interaction.editReply('A screening is in progress. Finish it or use another voice channel.');
            if (!result.invite) return await interaction.editReply('This video is unavailable in Cinema. Try Jellyfin Web.');
            return await invite(interaction, player, result, selection);
        }
        // Creating another room on this login would silently replace the pending one.
        if (waiting.has(player)) return await interaction.editReply('A lobby is waiting for its first viewer. Join it or choose the other player.');
        waiting.add(player);
        locked = true;
        room = await openRoom(player, selection.video.Id);
        await invite(interaction, player, room, selection);
        const deadline = Date.now() + 10 * 60 * 1000;
        do {
            await sleep(5000);
            if (await room.joined()) return;
        } while (Date.now() < deadline);
        await interaction.editReply({ content: 'No one joined in 10 minutes. Use /watch to start again.', embeds: [], components: [], attachments: [] });
    } catch (error) {
        console.warn('Watch party failed:', error.message);
        const service = { cinema: 'Patch Cinema', moonfin: 'Moonbase Watch Parties', web: 'SyncPlay permissions' }[player];
        await interaction.editReply({ content: `Could not host this party. Check ${service} or try another player.`,
            embeds: [], components: [], attachments: [] }).catch(() => console.warn('Watch invite no longer available'));
    } finally {
        // Both servers keep occupied rooms and remove empty ones. Moonfin promotes the first viewer.
        if (room) await room.leave().catch(() => console.warn('Could not leave watch lobby'));
        if (locked) waiting.delete(player);
    }
}

module.exports = { data, configure, execute, suggestions, findMovie, startMovie, cooldown: 10 };
