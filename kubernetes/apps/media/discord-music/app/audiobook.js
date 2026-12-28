// Mounted in Elite Music's commands/music directory so its existing command loader,
// cooldowns, queue and guild slash-command registration also handle /audiobook.
//
// Playback never touches the library directly: audiobook-library.cjs runs in a
// separate sidecar and only speaks /run/patch/library.sock. FFmpeg (via discord-player)
// can't dial a Unix socket, so this file runs a loopback-only HTTP proxy inside the
// Elite Music process and gives discord-player a plain http://127.0.0.1 track URL,
// the same trick start.cjs uses for Jellyfin. Every id is opaque and validated by the
// sidecar; this file never builds or sees a real filesystem path.
const http = require("node:http");
const { SlashCommandBuilder, EmbedBuilder } = require("discord.js");
const { useMainPlayer, QueryType, Track } = require("discord-player");
const {
    ensureDjAccess,
    ensureInVoiceChannel,
    ensureSameVoiceChannel,
    sendEphemeralError,
} = require("../../utils/interactionGuards");
const { getQueue } = require("../../utils/sharedFunctions");
const { startInitialPlayback } = require("../../utils/softTransitions");

const SOCKET_PATH = process.env.LIBRARY_SOCKET || "/run/patch/library.sock";
const PROXY_PORT = Number(process.env.AUDIOBOOK_PROXY_PORT) || 8097;
const STREAM_PATH = /^\/stream\/[0-9a-f]{16}\/\d{1,6}$/;
const streamPrefix = `/${require("node:crypto").randomUUID()}`;

const { allowed, roleName } = require("/script/access.cjs");
const { probeMediaDuration } = require("../../utils/mediaProbe");
const { formatDurationMs } = require("../../utils/utilityFunctions");
const { pipeline } = require("node:stream");

function librarySocketRequest(requestPath, timeout = 5000) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { socketPath: SOCKET_PATH, path: requestPath, method: "GET", signal: AbortSignal.timeout(timeout) },
            (res) => {
                let body = "";
                res.on("data", (chunk) => {
                    body += chunk;
                });
                res.on("error", reject);
                res.on("end", () => {
                    if (res.statusCode !== 200) return reject(new Error(`Library returned ${res.statusCode}`));
                    try {
                        resolve(JSON.parse(body || "null"));
                    } catch (error) {
                        reject(error);
                    }
                });
            },
        );
        req.on("error", reject);
        req.end();
    });
}

function searchLibrary(query) {
    return librarySocketRequest(`/search?q=${encodeURIComponent(query)}`);
}

function getBook(id) {
    return librarySocketRequest(`/book/${encodeURIComponent(id)}`);
}

// Loopback only: discord-player/FFmpeg fetch the track over plain HTTP, this proxy
// forwards exactly one path shape to the sidecar's socket and relays the Range header
// so seek keeps working, same as any other track in the queue.
function startProxy() {
    const server = http.createServer((req, res) => {
        const path = req.url.slice(streamPrefix.length);
        if (req.method !== "GET" || !req.url.startsWith(streamPrefix) || !STREAM_PATH.test(path)) {
            return res.writeHead(404).end();
        }

        const headers = {};
        if (req.headers.range) headers.Range = req.headers.range;

        const upstream = http.request(
            { socketPath: SOCKET_PATH, path, method: "GET", headers },
            (reply) => {
                res.writeHead(reply.statusCode, reply.headers);
                pipeline(reply, res, () => upstream.destroy());
            },
        );
        upstream.on("error", (error) => {
            console.warn("Audiobook stream proxy failed:", error.code ?? error.message);
            if (!res.headersSent) res.writeHead(502);
            res.end();
        });
        res.on("close", () => upstream.destroy());
        upstream.end();
    });
    server.listen(PROXY_PORT, "127.0.0.1");
}

function buildTracks(player, interaction, book) {
    const total = book.files.length;
    return book.files.map((file) => {
        const streamUrl = `http://127.0.0.1:${PROXY_PORT}${streamPrefix}/stream/${book.id}/${file.index}`;
        const part = total > 1 ? ` (Part ${file.index + 1}/${total})` : "";
        return new Track(player, {
            title: `${book.title}${part}`.slice(0, 256),
            author: book.author || "Unknown author",
            url: "https://books.z7x.org/",
            thumbnail: interaction.client.user.displayAvatarURL(),
            duration: "0:00",
            audiobook: true,
            views: 0,
            requestedBy: interaction.user,
            source: "arbitrary",
            engine: streamUrl,
            queryType: QueryType.ARBITRARY,
        });
    });
}

const data = new SlashCommandBuilder()
    .setName("audiobook")
    .setDescription("Play an audiobook from Patch's library")
    .addSubcommand((sub) =>
        sub
            .setName("play")
            .setDescription("Play an audiobook into voice chat")
            .addStringOption((option) =>
                option
                    .setName("title")
                    .setDescription("Choose an audiobook from the library")
                    .setRequired(true)
                    .setAutocomplete(true)
                    .setMinLength(1)
                    .setMaxLength(100),
            ),
    );

async function execute(interaction) {
    if (interaction.options.getSubcommand() !== "play") return;

    if (!allowed(interaction)) {
        return sendEphemeralError(interaction, `You need the **${roleName}** role to play audiobooks.`);
    }
    if (!(await ensureDjAccess(interaction))) return;
    if (!(await ensureInVoiceChannel(interaction))) return;
    if (!(await ensureSameVoiceChannel(interaction))) return;

    const id = interaction.options.getString("title", true).trim();
    if (!/^[0-9a-f]{16}$/.test(id)) {
        return sendEphemeralError(interaction, "Choose a matching audiobook from the suggestions.");
    }
    await interaction.deferReply();

    let book;
    try {
        book = await getBook(id);
    } catch (error) {
        console.warn("Audiobook lookup failed:", error.code ?? error.message);
        book = null;
    }
    if (!book) {
        return interaction.editReply("Choose a matching audiobook from the suggestions.");
    }

    const player = useMainPlayer();
    const tracks = buildTracks(player, interaction, book);
    await setDuration(tracks[0]);
    if (!allowed(interaction)) return interaction.editReply(`You need the **${roleName}** role to play audiobooks.`);
    const botChannel = interaction.guild.members.me.voice.channelId;
    if (!interaction.member.voice.channel || (botChannel && botChannel !== interaction.member.voice.channelId)) {
        return interaction.editReply("Join Patch’s voice channel to play this book.");
    }
    const queue = await getQueue(interaction);

    try {
        if (!queue.connection) await queue.connect(interaction.member.voice.channel);
    } catch {
        queue.delete();
        return interaction.editReply("Could not join your voice channel.");
    }

    const wasPlaying = queue.isPlaying();
    queue.addTrack(tracks);

    if (!wasPlaying) {
        try {
            await startInitialPlayback(queue);
        } catch (error) {
            console.warn("Audiobook playback failed:", error.code ?? error.message);
            if (!queue.deleted) queue.delete();
            return interaction.editReply("Could not start playback.");
        }
    }

    const parts = tracks.length > 1 ? ` · ${tracks.length} parts` : "";
    const embed = new EmbedBuilder()
        .setAuthor({ name: interaction.client.user.tag, iconURL: interaction.client.user.displayAvatarURL() })
        .setColor(interaction.client.config.embedColour)
        .setTitle(wasPlaying ? "Queued audiobook" : "Now playing audiobook")
        .setDescription(`**${book.title}**${book.author ? ` by ${book.author}` : ""}${parts}`)
        .setTimestamp();

    return interaction.editReply({ embeds: [embed] });
}

async function autocomplete(interaction) {
    if (!interaction.isAutocomplete() || interaction.commandName !== "audiobook") return;

    const query = interaction.options.getFocused().trim();
    let choices = [];
    if (query && allowed(interaction)) {
        try {
            const results = await searchLibrary(query);
            choices = (results || []).map((item) => ({ name: item.label.slice(0, 100), value: item.id }));
        } catch (error) {
            console.warn("Audiobook search failed:", error.code ?? error.message);
        }
    }
    await interaction.respond(choices).catch(() => console.warn("Audiobook suggestions expired"));
}

async function setDuration(track) {
    const probe = await probeMediaDuration(track.raw.engine);
    if (probe?.durationMs) track.duration = formatDurationMs(probe.durationMs);
}

function configure(client, player) {
    startProxy();
    // /seek would skip a zero-duration track. Probe parts as they start instead
    // of launching FFmpeg for every chapter before playing the first one.
    player.events.on("playerStart", (queue, track) => {
        if (track.raw.audiobook && !track.durationMS) setDuration(track).catch(() => console.warn("Audiobook duration unavailable"));
    });
    client.on("interactionCreate", (interaction) => {
        if (interaction.isAutocomplete()) autocomplete(interaction).catch(() => {});
    });
}

module.exports = { data, execute, configure, cooldown: 10 };
