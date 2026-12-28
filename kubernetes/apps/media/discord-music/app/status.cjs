'use strict';

const { request } = require('node:http');
const socketPath = process.env.CINEMA_SOCKET || '/run/patch/cinema.sock';

function screenings() {
    return new Promise((resolve, reject) => {
        const req = request({ socketPath, path: '/screenings', method: 'POST', signal: AbortSignal.timeout(3000) }, res => {
            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('error', reject);
            res.on('end', () => {
                if (res.statusCode !== 200) return reject(new Error(`Cinema returned ${res.statusCode}`));
                try { resolve(JSON.parse(data)); }
                catch (error) { reject(error); }
            });
        });
        req.on('error', reject);
        req.end();
    });
}

function label(room) {
    if (room.youtube) return room.author ? `${room.title} · ${room.author}` : room.title;
    return room.episode ? `${room.title} · ${room.episode}` : room.title;
}

function streaming(icon, title) {
    return `${icon} Streaming: ${title}`.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '');
}

function configure(client, player, { ActivityType, Routes }, updateInvites) {
    const managed = new Map();
    // discord.js 14 exposes the REST route but not a channel.setStatus method.
    client.on('raw', packet => {
        if (packet.t !== 'VOICE_CHANNEL_STATUS_UPDATE') return;
        const entry = managed.get(packet.d.id);
        if (entry && packet.d.status !== entry.text) entry.overridden = true;
    });

    async function updateChannel(id, text) {
        const channel = client.channels.cache.get(id);
        if (!channel?.isVoiceBased()) return;
        const state = managed.get(id);
        if (state?.overridden || (state?.text === text && (!state.retryAt || state.retryAt > Date.now()))) return;
        const entry = { text, owned: state?.owned ?? false };
        managed.set(id, entry);
        try {
            await client.rest.put(Routes.channelVoiceStatus(id), { body: { status: text }, reason: 'Patch playback' });
            entry.owned = true;
        } catch (error) {
            // A missing channel permission may be fixed while the same title is playing.
            entry.retryAt = Date.now() + (error.code === 50013 ? 60000 : 15000);
            if (!state?.retryAt || state.text !== text) console.warn('Voice status update failed:', error.code ?? error.name);
        }
    }

    async function sync() {
        if (!client.isReady()) return;
        const all = await screenings();
        const rooms = all.filter(room => room.live);
        await updateInvites(all);
        if (!client.config?.presence) return;
        const current = new Map();
        for (const room of rooms) current.set(room.channel, streaming(room.youtube ? '📺' : '🎬', label(room)));
        let firstTrack;
        for (const queue of player.nodes.cache.values()) {
            if (!queue.isPlaying() || !queue.currentTrack) continue;
            const track = queue.currentTrack;
            firstTrack ??= track;
            // Send music only to its own voice channel. Cinema wins if both are active there.
            const id = queue.channel?.id;
            if (id && !current.has(id)) {
                current.set(id, streaming(track.raw.audiobook ? '🎧' : '🎵', track.raw.title || track.title));
            }
        }
        // Discord broadcasts a single activity to every server Patch belongs to.
        let type = ActivityType.Listening;
        let name = client.config.presence;
        if (rooms.length) {
            type = ActivityType.Watching;
            name = rooms.length > 1 ? `${rooms.length} screenings` : label(rooms[0]);
        } else if (firstTrack) {
            name = client.guilds.cache.size > 1 ? 'Music' : firstTrack.title;
        }
        name = name.slice(0, 128).replace(/[\uD800-\uDBFF]$/, '');
        const activity = client.user.presence?.activities[0];
        if (activity?.name !== name || activity.type !== type) client.user.setActivity(name, { type });
        for (const [id, text] of current) await updateChannel(id, text);
        for (const [id, state] of managed) {
            if (current.has(id)) continue;
            if (state.owned && !state.overridden && client.channels.cache.has(id)) {
                await updateChannel(id, null);
                if (managed.get(id).retryAt) continue;
            }
            managed.delete(id);
        }
    }

    async function tick() {
        try { await sync(); }
        catch (error) { console.warn('Patch presence sync failed:', error.message); }
        // Discord allows five presence updates per 20 seconds. Never overlap slow requests.
        setTimeout(tick, 5000).unref();
    }
    tick();
}

module.exports = { configure };
