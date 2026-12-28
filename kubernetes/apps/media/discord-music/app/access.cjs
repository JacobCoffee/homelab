const guilds = new Set((process.env.PATCH_MEDIA_GUILDS || '').split(',').filter(Boolean));
const roleName = 'Media Curator';

// The interaction (including a confirmation click) carries the current member.
// A newly installed server or a second role with the same name must not grant access.
function allowed(interaction) {
    const { guild, member } = interaction;
    if (!guild || !guilds.has(guild.id) || !member?.roles?.cache) return false;
    const matches = guild.roles.cache.filter(role => role.name === roleName && !role.managed);
    return matches.size === 1 && member.roles.cache.has(matches.firstKey());
}

module.exports = { allowed, roleName };
