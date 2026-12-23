'use strict';
// Only oauth2-proxy reaches this loopback listener. Melodarr supports neither
// OIDC nor trusted headers; issue its native session internally, never to a browser.
const http = require('node:http');
const { randomBytes, createHash } = require('node:crypto');
const load = require('node:module').createRequire('/app/package.json');
const { Pool } = load('pg');
const db = new Pool({ connectionString: process.env.DATABASE_URL });
const sessions = new Map();

async function getSession(headers) {
    const subject = headers['x-forwarded-user'];
    const name = headers['x-forwarded-preferred-username'];
    const groups = headers['x-forwarded-groups']?.split(',') || [];
    const admin = groups.includes('lab-admins');
    if (!subject || !name || (!admin && !groups.includes('media'))) return;
    const id = 'pocket:' + subject;
    const role = admin ? 'ADMIN' : 'USER';
    const current = sessions.get(id);
    if (current?.name === name && current.role === role && current.until > Date.now()) return current;
    const token = randomBytes(48).toString('hex');
    const hash = createHash('sha256').update(token).digest('hex');
    // One row per immutable Pocket ID subject. Refresh role on every claim change.
    await db.query(`WITH member AS (
        INSERT INTO "User" (id, username, role, "updatedAt", "lastLoginAt") VALUES ($1,$2,$3,now(),now())
        ON CONFLICT (id) DO UPDATE SET username=excluded.username, role=excluded.role,
          "updatedAt"=now(), "lastLoginAt"=now() RETURNING id
    ) INSERT INTO "Session" (id, "userId", "tokenHash", "expiresAt")
      SELECT id, id, $4, now() + interval '35 minutes' FROM member
      ON CONFLICT (id) DO UPDATE SET "tokenHash"=excluded."tokenHash", "expiresAt"=excluded."expiresAt"`,
        [id, name, role, hash]);
    const session = { id, name, role, cookie: 'melodarr_session=' + token, until: Date.now() + 15 * 60000 };
    sessions.set(id, session);
    return session;
}

async function start() {
    // Use the Live Music root's own defaults; IDs are assigned by Lidarr, not fixed across restores.
    const response = await fetch(process.env.LIDARR_URL + '/api/v1/rootfolder', {
        headers: { 'X-Api-Key': process.env.LIDARR_API_KEY }, signal: AbortSignal.timeout(10000), redirect: 'error',
    });
    if (!response.ok) throw new Error('Cannot load Lidarr root folders');
    const root = (await response.json()).find(folder => folder.path === process.env.LIDARR_ROOT_FOLDER);
    if (!root?.defaultQualityProfileId || !root.defaultMetadataProfileId) throw new Error('Missing Lidarr music defaults');
    process.env.LIDARR_QUALITY_PROFILE_ID = String(root.defaultQualityProfileId);
    process.env.LIDARR_METADATA_PROFILE_ID = String(root.defaultMetadataProfileId);
    const app = load('next')({ dev: false, hostname: '127.0.0.1', port: 3000 });
    await app.prepare();
    const handle = app.getRequestHandler();
    http.createServer(handle).listen(3000, '127.0.0.1');
    http.createServer(async (req, res) => {
        try {
            const session = await getSession(req.headers);
            if (!session) return res.writeHead(403).end();
            const path = new URL(req.url, process.env.APP_URL).pathname;
            if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== process.env.APP_URL) {
                return res.writeHead(403).end();
            }
            if (path === '/api/auth/logout' && req.method === 'POST') {
                sessions.delete(session.id);
                res.setHeader('Set-Cookie', '__Host-melodarr=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0');
                return res.writeHead(204).end();
            }
            if (path === '/login' || path === '/setup') return res.writeHead(302, { Location: '/discover' }).end();
            if (path.startsWith('/api/setup') || (path.startsWith('/api/auth/') && path !== '/api/auth/me')) {
                return res.writeHead(403).end();
            }
            req.headers.cookie = session.cookie;
            delete req.headers.authorization;
            return await handle(req, res);
        } catch (err) {
            console.error('Music request portal:', err.code || err.name);
            if (res.headersSent) res.destroy();
            else res.writeHead(503).end();
        }
    }).listen(3001, '127.0.0.1');
}
start().catch(err => { console.error('Melodarr startup:', err.code || err.message); process.exit(1); });
