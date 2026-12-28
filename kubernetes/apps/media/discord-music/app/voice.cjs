'use strict';

const { Readable } = require('node:stream');

// FFmpeg emits stereo s16le at 48 kHz. @discord-player/opus drops a write
// if it and the previous remainder together don't fill one 20 ms frame.
const frameBytes = 960 * 2 * 2;

async function* packets(pcm, encoder) {
    let pending;
    let used = 0;
    for await (const chunk of pcm) {
        let offset = 0;
        if (used) {
            offset = chunk.copy(pending, used, 0, frameBytes - used);
            used += offset;
            if (used < frameBytes) continue;
            yield encoder.encode(pending);
            used = 0;
        }
        while (offset + frameBytes <= chunk.length) {
            yield encoder.encode(chunk.subarray(offset, offset + frameBytes));
            offset += frameBytes;
        }
        if (offset < chunk.length) {
            pending ??= Buffer.allocUnsafe(frameBytes);
            used = chunk.copy(pending, 0, offset);
        }
    }
    if (used) yield encoder.encode(pending.fill(0, used));
}

// discord-player 7.2 only forwards the disabled flags when the corresponding
// settings exist. Omitting them enables default reverb and compression.
function prepareVoice(_queue, _track, { dispatcherConfig: config }, ready) {
    if (config.disableReverb) config.reverb ??= {};
    if (config.disableCompressor) config.compressor ??= {};
    ready();
}

function voiceOutput(transition, { OpusEncoder }, StreamType) {
    return async (source, queue, track) => {
        const result = await transition(source, queue, track);
        if (result.type !== StreamType.Raw) return result;
        const encoder = new OpusEncoder(48000, 2);
        encoder.setBitrate(Math.min(queue.channel.bitrate, 128000));
        // Keep the same 16-packet read-ahead as a Node object-mode Transform.
        const stream = Readable.from(packets(result.stream, encoder), { highWaterMark: 16 });
        return { stream, type: StreamType.Opus };
    };
}

module.exports = { prepareVoice, voiceOutput };
