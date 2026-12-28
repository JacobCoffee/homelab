// Room checkpoints include the host's Jellyfin token. Never write plaintext to disk.
'use strict';

const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { readFileSync, writeFileSync, renameSync } = require('node:fs');
const { join } = require('node:path');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
// Bump on any incompatible change to the snapshot shape; a reader that doesn't
// recognize the magic treats the file as absent rather than guessing at it.
const MAGIC = Buffer.from('CINR1');

function loadKey(raw = process.env.CINEMA_STATE_KEY) {
    if (!raw) return null;
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32) throw new Error('CINEMA_STATE_KEY must decode to 32 bytes');
    return key;
}

function fileFor(dir) {
    return join(dir, 'cinema-rooms.bin');
}

function seal(key, data) {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ciphertext]);
}

// A corrupt file, a wrong key, or a tampered blob never partially decodes: any
// failure here is treated identically to "no snapshot exists".
function open(key, blob) {
    if (blob.length < MAGIC.length + IV_LENGTH + TAG_LENGTH || !blob.subarray(0, MAGIC.length).equals(MAGIC)) return null;
    let offset = MAGIC.length;
    const iv = blob.subarray(offset, offset += IV_LENGTH);
    const tag = blob.subarray(offset, offset += TAG_LENGTH);
    const ciphertext = blob.subarray(offset);
    try {
        const decipher = createDecipheriv(ALGORITHM, key, iv);
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        return JSON.parse(plaintext.toString('utf8'));
    } catch {
        return null;
    }
}

// Startup only: a single blocking read before the server accepts any traffic is fine,
// and keeps restore a plain synchronous step in cinema.cjs's module-load order.
function loadSnapshot(dir, key) {
    if (!dir || !key) return null;
    let blob;
    try {
        blob = readFileSync(fileFor(dir));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
    return open(key, blob);
}

// Write-temp-then-rename keeps a reader (or the next boot) from ever observing a
// half-written snapshot; rename is atomic within the same directory/filesystem.
function saveSnapshotSync(dir, key, data) {
    const target = fileFor(dir);
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, seal(key, data), { mode: 0o600 });
    renameSync(tmp, target);
}

module.exports = { loadKey, loadSnapshot, saveSnapshotSync };
