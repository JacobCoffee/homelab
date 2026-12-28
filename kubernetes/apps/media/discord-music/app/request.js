// Mounted alongside /watch in Elite Music's command directory.
const { request } = require('node:http');
const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
    StringSelectMenuBuilder, escapeMarkdown, MessageFlags } = require('discord.js');
const { allowed, roleName } = require('/script/access.cjs');

const types = { movie: 'movie', tv: 'TV season', book: 'book', song: 'song' };
const data = new SlashCommandBuilder().setName('request').setDescription('Request a download for the shared library');
for (const [kind, title] of Object.entries(types)) {
    data.addSubcommand(sub => {
        sub.setName(kind).setDescription(`Request a ${title} for the library`)
            .addStringOption(o => o.setName('query').setRequired(true).setMinLength(1).setMaxLength(100)
                .setDescription(kind === 'song' ? 'Song title' : kind === 'book' ? 'Book title or author' : 'Title'));
        if (kind === 'song') sub.addStringOption(o => o.setName('artist').setDescription('Artist or band')
            .setRequired(true).setMinLength(1).setMaxLength(100));
        if (kind === 'tv') sub.addIntegerOption(o => o.setName('season').setDescription('One season per request')
            .setRequired(true).setMinValue(1).setMaxValue(9999));
        if (kind === 'book') sub.addStringOption(o => o.setName('format').setDescription('Defaults to audiobook for voice playback')
            .addChoices({ name: 'Audiobook', value: 'audiobook' }, { name: 'Ebook', value: 'ebook' }));
        return sub;
    });
}

function call(interaction, path, input) {
    return send(path, { guild: interaction.guildId, user: interaction.user.id, ...input });
}

function weekend(guild, input) {
    return send('/weekend', { guild, ...input });
}

function send(path, input) {
    return new Promise((resolve, reject) => {
        const req = request({ socketPath: '/run/patch/requests.sock', path, method: 'POST',
            headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(90000) }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('error', reject);
            res.on('end', () => {
                if (res.statusCode !== 200) return reject(new Error('Request service unavailable'));
                try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
            });
        });
        req.on('error', reject);
        req.end(JSON.stringify(input));
    });
}

const titles = { queued: 'Download requested', pending: 'Waiting for approval', available: 'Already in the library',
    duplicate: 'Already requested', failed: 'Not queued', unknown: 'Checking with the downloader' };
const denied = `You need the **${roleName}** role to request downloads. Ask a server admin to assign it.`;
const expired = 'This selection expired. Run /request again.';
const limited = result => `You’ve used all ${result.limit} slots for this category. Your next slot opens <t:${Math.ceil(result.retryAt / 1000)}:R>.`;
const balance = result => `${result.remaining} of ${result.limit} left · Rolling 30 minutes`;
const card = (title, text, footer) => {
    const embed = new EmbedBuilder().setColor(0x64E5CD).setTitle(title).setDescription(text.slice(0, 4000));
    if (footer) embed.setFooter({ text: footer });
    return embed;
};

async function execute(interaction) {
    const finish = (content, embed) => interaction.editReply({ content, embeds: embed ? [embed] : [], components: [],
        allowedMentions: { parse: [] } });
    let submitting = false;
    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!allowed(interaction)) return await finish(denied);
        const kind = interaction.options.getSubcommand();
        const query = interaction.options.getString('query').trim();
        const season = interaction.options.getInteger('season');
        const format = kind === 'book' ? interaction.options.getString('format') || 'audiobook' : undefined;
        if (!query) return await finish('Enter a title to search for.');
        const artist = interaction.options.getString('artist')?.trim();
        if (kind === 'song' && !artist) return await finish('Enter the artist or band name.');
        const result = await call(interaction, '/search', { kind, query, season, format, artist });
        if (result.status === 'limited') return await finish(limited(result));
        if (!result.choices?.length) return await finish('No matches found. Try a different title or spelling.');
        const category = format || (kind === 'tv' ? `TV · Season ${season}` : types[kind]);
        const menu = new StringSelectMenuBuilder().setCustomId('request:pick').setPlaceholder('Choose a match')
            .addOptions(result.choices.map(c => ({ label: c.label.slice(0, 100), value: c.token,
                description: (c.detail || category).slice(0, 100) })));
        const message = await interaction.editReply({
            embeds: [card(`Request · ${category}`, `Matches for **${escapeMarkdown(query)}**. Pick one to review before downloading.`, balance(result))],
            components: [new ActionRowBuilder().addComponents(menu)],
        });
        const collect = (ids, time) => message.awaitMessageComponent({ time, filter: i =>
            i.user.id === interaction.user.id && i.guildId === interaction.guildId && ids.includes(i.customId) }).catch(() => null);
        const selection = await collect(['request:pick'], 120000);
        if (!selection) return await finish(expired);
        await selection.deferUpdate();
        const choice = result.choices.find(c => c.token === selection.values[0]);
        if (!choice) return await finish(expired);
        const label = escapeMarkdown(choice.label.slice(0, 300));
        const release = kind === 'song' ? '\nLidarr downloads the entire release shown here.' : '';
        await interaction.editReply({
            embeds: [card(`Download this ${format || types[kind]}?`, `**${label}**\n${escapeMarkdown(choice.detail || category)}${release}`, balance(result))],
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setStyle(ButtonStyle.Success).setCustomId('request:confirm').setLabel('Request download'),
                new ButtonBuilder().setStyle(ButtonStyle.Secondary).setCustomId('request:cancel').setLabel('Cancel'))],
        });
        const click = await collect(['request:confirm', 'request:cancel'], 120000);
        if (!click) return await finish(expired);
        await click.deferUpdate();
        if (click.customId === 'request:cancel') return await finish('Cancelled. No slot used.');
        if (!allowed(click)) return await finish(denied);
        await finish(null, card('Sending request', label));
        submitting = true;
        const outcome = await call(click, '/submit', { token: choice.token });
        if (outcome.status === 'limited') return await finish(limited(outcome));
        if (outcome.status === 'expired') return await finish(expired);
        return await finish(null, card(titles[outcome.status], `**${label}**\n${outcome.detail}`,
            outcome.limit ? balance(outcome) : undefined));
    } catch (error) {
        console.warn('Request interaction failed:', error.code || error.name);
        if (interaction.deferred) await finish(submitting ? 'Could not confirm the download. Check the library before retrying.'
            : 'Patch couldn’t search the catalog right now. Please try again later.').catch(() => {});
    }
}

module.exports = { data, execute, weekend, cooldown: 5 };
