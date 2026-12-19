const fs = require('fs');
const path = require('path');

const details = () => ({
  id: 'Tdarr_Plugin_Local_AudioFallback',
  Stage: 'Pre-processing',
  Name: 'Local AC3 Audio Fallback',
  Type: 'Audio',
  Operation: 'Transcode',
  Description: 'Add Dolby Digital alongside DTS/TrueHD when that language lacks AC3, EAC3 or AAC.',
  Version: '1.00',
  Tags: 'ffmpeg,audio only,pre-processing',
  Inputs: [],
});

// Keep the old inode outside all libraries before Tdarr swaps in the remux.
// A hard link costs no additional copy over SMB. Never overwrite a previous backup.
function keepOriginal(source) {
  const relative = path.relative('/media/library', source);
  if (relative.startsWith('..')) throw new Error('Unexpected input path: ' + source);
  const dir = path.join('/media/tdarr/originals', path.dirname(relative));
  fs.mkdirSync(dir, { recursive: true });
  const backup = path.join(dir, path.basename(source));
  try {
    fs.linkSync(source, backup);
  } catch (err) {
    // noserverino on the SMB mount means inode numbers cannot identify a retry.
    if (err.code !== 'EEXIST') throw err;
    const old = fs.statSync(backup);
    const current = fs.statSync(source);
    if (old.size !== current.size || old.mtimeMs !== current.mtimeMs || current.nlink < 2) throw err;
  }
}

function plugin(file) {
  const skip = { processFile: false, infoLog: 'No compatibility track needed.\n' };
  if (file.fileMedium !== 'video' || !['mkv', 'mp4', 'm4v', 'mov'].includes(file.container)) return skip;
  const audio = file.ffProbeData.streams.filter(s => s.codec_type === 'audio');
  const sources = new Map();
  const compatible = new Set();
  for (const stream of audio) {
    const tags = stream.tags || {};
    const disposition = stream.disposition || {};
    if (disposition.comment || disposition.visual_impaired || /comment|descriptive|audio description/i.test(tags.title || tags.TITLE || '')) continue;
    const lang = (tags.language || tags.LANGUAGE || 'und').toLowerCase();
    if (!/^[a-z]{2,3}$/.test(lang)) continue;
    if (['ac3', 'eac3', 'aac'].includes(stream.codec_name)) compatible.add(lang);
    if (['dts', 'truehd'].includes(stream.codec_name) && !sources.has(lang)) sources.set(lang, stream);
  }

  // Map everything, including attachments and data. Only new audio streams get an encoder.
  const args = ['-map 0 -c copy -map_metadata 0 -map_chapters 0'];
  let index = audio.length;
  for (const [lang, stream] of sources) {
    if (compatible.has(lang)) continue;
    const surround = stream.channels > 2;
    const spec = ':a:' + index++;
    args.push('-map 0:' + stream.index, '-c' + spec + ' ac3', '-ar' + spec + ' 48000',
      '-ac' + spec + (surround ? ' 6' : ' 2'), '-b' + spec + (surround ? ' 640k' : ' 192k'),
      '-metadata:s' + spec + ' language=' + lang,
      '-metadata:s' + spec + ' "title=Dolby Digital ' + (surround ? '5.1' : '2.0') + ' (Compatibility)"',
      '-disposition' + spec + ' 0');
  }
  if (index === audio.length) return skip;
  keepOriginal(file._id);
  return {
    processFile: true, FFmpegMode: true, handBrakeMode: false, reQueueAfter: true,
    container: '.' + file.container, preset: ', ' + args.join(' '),
    infoLog: 'Original retained. Adding AC3 compatibility audio without re-encoding video.\n',
  };
}

module.exports = { details, plugin };
