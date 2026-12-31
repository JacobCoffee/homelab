// Elite Music v1.10.2 expects /Users, the pre-12 user-item route and an API key in
// every stream/cover URL. Keep those URLs credential-free and use Patch's restricted login.
const { readFileSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { pipeline } = require('node:stream');
const { format } = require('node:util');
const { allowed } = require('./access.cjs');

const jellyfin = 'http://jellyfin.media.svc.cluster.local:8096';
const device = 'MediaBrowser Client="Elite Music", Device="Discord", DeviceId="discord-music", Version="1.10.2"';

async function login() {
    const body = JSON.stringify({ Username: process.env.JELLYFIN_USER, Pw: process.env.JELLYFIN_PASSWORD });
    delete process.env.JELLYFIN_PASSWORD;
    const response = await fetch(`${jellyfin}/Users/AuthenticateByName`, {
        method: 'POST', headers: { Authorization: device, 'Content-Type': 'application/json' },
        body, redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Jellyfin login: HTTP ${response.status}`);
    return response.json();
}

function serve({ User, AccessToken }) {
    const auth = `${device}, Token="${AccessToken}"`;
    return http.createServer((req, res) => {
        if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end();
        const url = new URL(req.url, jellyfin);
        if (url.pathname === '/ready') {
            const client = global.client;
            return res.writeHead(client?.isReady() && client.config?.jellyfinUserId ? 200 : 503).end();
        }
        // Loopback only. Cinema checks verified accounts against the live roster;
        // neither the roster nor the bot token goes to the browser.
        const voice = url.pathname.match(/^\/voice\/(\d{1,20})\/(\d{1,20})$/);
        if (voice) {
            const client = global.client;
            if (!client?.isReady()) return res.writeHead(503).end();
            const guild = client.guilds.cache.get(voice[1]);
            if (guild && !guild.available) return res.writeHead(503).end();
            const members = guild?.voiceStates.cache.filter(state => state.channelId === voice[2]).map(state => state.id);
            return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(members ?? []));
        }
        const activity = url.pathname.match(/^\/activity\/(i-\d{1,20}-gc-(\d{1,20})-(\d{1,20}))$/);
        if (activity) {
            const client = global.client;
            if (!client?.isReady()) return res.writeHead(503).end();
            const [, instanceId, guildId, channelId] = activity;
            const guild = client.guilds.cache.get(guildId);
            if (!guild?.channels.cache.get(channelId)?.isVoiceBased()) {
                return res.writeHead(404).end();
            }
            return client.application.fetchActivityInstance(instanceId).then(async instance => {
                const valid = instance.applicationId === client.application.id && instance.instanceId === instanceId &&
                    instance.location.guildId === guildId && instance.location.channelId === channelId && instance.users.length > 0;
                if (!valid) return res.writeHead(404).end();
                // Gateway member updates keep cached roles current, so removing
                // Media Curator blocks new screenings on the next roster check.
                const members = await Promise.all(instance.users.map(async id => {
                    const member = await guild.members.fetch(id).catch(() => null);
                    const user = member ?? client.users.cache.get(id);
                    return [id, user?.displayName || `Member · ${id.slice(-4)}`,
                        user?.displayAvatarURL({ size: 64, extension: 'webp', forceStatic: true }),
                        allowed({ guild, member })];
                }));
                res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(members));
            }).catch(error => res.writeHead(error.status === 404 ? 404 : 503).end());
        }
        if (url.pathname === '/Users') {
            return res.end(JSON.stringify([{ Id: User.Id, Name: User.Name }]));
        }

        const item = url.pathname.match(/^\/Users\/([\da-f-]+)\/Items\/([\da-f-]+)$/i);
        if (item && item[1] === User.Id) {
            url.pathname = `/Items/${item[2]}`;
            url.search = new URLSearchParams({ UserId: User.Id });
        } else if (!/^\/(System\/Ping|Items|Playlists\/[\da-f-]+\/Items|Items\/[\da-f-]+\/Images\/Primary|Audio\/[\da-f-]+\/stream\.mp3)$/i.test(url.pathname)) {
            return res.writeHead(404).end();
        }
        url.searchParams.delete('ApiKey');
        const headers = { Authorization: auth };
        if (req.headers.range) headers.Range = req.headers.range;
        const upstream = http.request(jellyfin + url.pathname + url.search, { method: req.method, headers }, (reply) => {
            // A revoked session needs a new login, not a permanent YouTube-only bot.
            if (reply.statusCode === 401) process.exit(1);
            res.writeHead(reply.statusCode, reply.headers);
            pipeline(reply, res, () => upstream.destroy());
        });
        res.on('close', () => upstream.destroy());
        upstream.on('error', () => {
            if (res.headersSent) res.destroy();
            else res.writeHead(502).end();
        });
        upstream.end();
    });
}

// A denied gateway join never reaches the voice handshake. Check the target
// channel, not interaction.appPermissions (which describe the text channel).
function voiceProblem(interaction) {
    const channel = interaction.member.voice.channel;
    const current = interaction.guild.members.me.voice.channelId;
    if (!channel) return interaction.member.voice.channelId
        ? 'I can’t see your voice channel. Ask a moderator to allow **View Channel** for Patch.'
        : 'Join a voice channel before choosing a track.';
    if (current && current !== channel.id) return `Join <#${current}> to add music to Patch’s queue.`;

    const permissions = channel.permissionsFor(interaction.guild.members.me);
    const missing = ['ViewChannel', 'Connect', 'Speak'].filter(name => !permissions.has(name));
    if (missing.length) {
        const labels = missing.map(name => `**${name === 'ViewChannel' ? 'View Channel' : name}**`);
        return `I can’t play in <#${channel.id}>. Ask a moderator to allow ${labels.join(' and ')} for Patch in that channel, or try another voice channel.`;
    }
    if (!current && !channel.joinable) {
        return channel.full ? `<#${channel.id}> is full. Try another voice channel.` :
            `I can’t join <#${channel.id}> right now. Try another voice channel.`;
    }
}

// discord-player emits an error but resolves play() when voice negotiation times
// out. Let Elite's existing playback error handler reply instead of claiming success.
function guardPlayback() {
    const load = require('node:module').createRequire('/elite-music/index.js');
    // discord-player classifies any YouTube URL with a list parameter as a
    // playlist before the extractor sees it. Normalize Mix links at that boundary.
    const { voiceQuery } = require('./youtube.cjs');
    const { QueryResolver } = load('discord-player');
    const resolve = QueryResolver.resolve;
    QueryResolver.resolve = (query, fallback) => resolve(voiceQuery(query), fallback);

    const { entersState, VoiceConnectionStatus, AudioPlayerStatus } = load('discord-voip');
    const guards = load('./utils/interactionGuards');
    const sameChannel = guards.ensureSameVoiceChannel;
    const commands = new Set(['play', 'playnext', 'search', 'jellyfin', 'audiobook']);
    guards.ensureSameVoiceChannel = async interaction => {
        if (!(await sameChannel(interaction))) return false;
        if (!commands.has(interaction.commandName)) return true;
        const problem = voiceProblem(interaction);
        if (!problem) return true;
        await guards.sendEphemeralError(interaction, problem);
        return false;
    };

    const transitions = load('./utils/softTransitions');
    transitions.createSoftTransitionStream = require('./voice.cjs').voiceOutput(
        transitions.createSoftTransitionStream, load('@discordjs/opus'), load('discord-voip').StreamType,
    );
    const start = transitions.startInitialPlayback;
    transitions.startInitialPlayback = async (queue, track) => {
        const { voiceConnection, audioPlayer } = queue.dispatcher;
        try {
            await entersState(voiceConnection, VoiceConnectionStatus.Ready, 15000);
        } catch (error) {
            if (queue.connection === voiceConnection) queue.delete();
            console.warn('Discord voice connection timed out');
            throw error;
        }
        await start(queue, track);
        await entersState(audioPlayer, AudioPlayerStatus.Playing, 10000);
    };

    // The search menu bypasses the slash command guards. Recheck before
    // enqueuing, and keep the picker available if the listener moved.
    const music = load('./utils/sharedFunctions');
    const addTracks = music.addTracks;
    music.addTracks = async (interaction, ...args) => {
        const problem = voiceProblem(interaction);
        if (!problem) return addTracks(interaction, ...args);
        if (interaction.isStringSelectMenu()) return interaction.followUp(guards.ephemeralReply(problem));
        return guards.sendEphemeralError(interaction, problem);
    };
}

// v1.10.2 hardcodes global registration. Change only its REST call, keeping the
// upstream command loader and translations. Fail on image drift rather than
// silently publishing a second, global copy of Patch's commands.
function startBot() {
    const source = readFileSync('/elite-music/index.js', 'utf8');
    const publish = 'await rest.put(Routes.applicationCommands(client.user.id), { body: localizedCommands });';
    if (!source.includes(publish)) throw new Error('Elite Music command registration changed');
    const guildPublish = `await Promise.all(client.guilds.cache.map(async guild => {
        const route = Routes.applicationGuildCommands(client.user.id, guild.id);
        const registered = await rest.put(route, { body: localizedCommands });
        console.log('Registered', registered.length, 'commands in guild', guild.id);
    }));`;
    writeFileSync('/elite-music/patch.cjs', source.replace(publish, guildPublish));
    guardPlayback();
    require('/elite-music/patch.cjs');
}

// Upstream logs TOKEN verbatim on Discord login failure. Never send it to pod logs.
const log = console.log;
console.log = (...args) => log(format(...args).replaceAll(process.env.TOKEN, '[redacted]'));
login().then(session => {
    process.env.JELLYFIN_SERVER = 'http://127.0.0.1:8096';
    serve(session).listen(8096, '127.0.0.1', () => {
        startBot();
        const updateInvites = global.client.commands.get('watch').configure(global.client, jellyfin,
            `${device}, Token="${session.AccessToken}"`, session.User.Id);
        const load = require('node:module').createRequire('/elite-music/index.js');
        const player = load('discord-player').useMainPlayer();
        player.events.on('willPlayTrack', require('./voice.cjs').prepareVoice);
        global.client.commands.get('audiobook').configure(global.client, player);
        require('./status.cjs').configure(global.client, player, load('discord.js'), updateInvites);
        require('./weekend.cjs').configure(global.client, global.client.commands.get('watch'), global.client.commands.get('request'));
    });
});
