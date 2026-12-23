"""Ask Bazarr to turn embedded English text into sidecars before playback."""

import json
import os
from pathlib import Path
import time
import urllib.request

from setup import api

JELLYFIN = 'http://jellyfin.media.svc.cluster.local:8096'
EXTENSIONS = {'subrip': 'srt', 'ass': 'ass', 'webvtt': 'vtt'}


def jellyfin(path, method='GET'):
    req = urllib.request.Request(JELLYFIN + path, method=method, headers={
        'Authorization': f'MediaBrowser Token="{os.environ["JELLYFIN_API_KEY"]}"',
    })
    with urllib.request.urlopen(req, timeout=30) as response:
        if method == 'GET':
            return json.load(response)


def bazarr_files():
    movies = api('GET', '/movies', query=[('length', -1)])['data']
    files = {row['path']: row for row in movies}
    series = api('GET', '/series', query=[('length', -1)])['data']
    for start in range(0, len(series), 50):
        query = [('seriesid[]', row['sonarrSeriesId']) for row in series[start:start + 50]]
        files.update((row['path'], row) for row in api('GET', '/episodes', query=query)['data'])
    return files


def library():
    start = 0
    while True:
        result = jellyfin('/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=MediaStreams,Path'
                          f'&SortBy=DateCreated,SortName&SortOrder=Descending&Limit=100&StartIndex={start}')
        yield from result['Items']
        start += len(result['Items'])
        if start >= result['TotalRecordCount'] or not result['Items']:
            return


def select_track(streams, tracks):
    # Match the exact file and stream index. Bazarr's API has language and
    # track IDs, but only Jellyfin distinguishes text from bitmap subtitles.
    english = {t['embedded_track_id']: t for t in tracks if t['code2'] == 'en' and not t['forced'] and not t['path']}
    choices = (s for s in streams if not s['IsExternal'] and s['Index'] in english and s['Codec'] in EXTENSIONS)
    stream = min(choices, key=lambda s: (english[s['Index']]['hi'] or s['IsHearingImpaired'], s['Index']), default=None)
    if stream is None:
        return None
    return english[stream['Index']], EXTENSIONS[stream['Codec']]


def busy():
    # Extraction is asynchronous and can outlive a CronJob interval.
    for state in ('running', 'pending'):
        jobs = api('GET', '/system/jobs', query=[('status', state)])['data']
        if any(j['job_name'].startswith('Extracting embedded subtitles') for j in jobs):
            return True
    return False


def main():
    sessions = [s for s in jellyfin('/Sessions') if s.get('NowPlayingItem', {}).get('MediaType') == 'Video']
    if any(not s['PlayState']['IsPaused'] for s in sessions) or busy():
        print('Playback or extraction in progress; deferring')
        return
    playing = {s['NowPlayingItem']['Id'] for s in sessions}
    files = bazarr_files()
    candidates = []
    refreshed = 0
    for item in library():
        row = files.get(item.get('Path'))
        if not row or item['Id'] in playing:
            continue
        streams = [s for s in item.get('MediaStreams', []) if s['Type'] == 'Subtitle'
                   and s.get('Language') in ('eng', 'en') and not s['IsForced'] and s['IsTextSubtitleStream']]
        if any(s['IsExternal'] for s in streams):
            continue
        tracks = row['subtitles']
        # SMB doesn't reliably notify Jellyfin of newly completed extractions.
        # Wait for Bazarr to index the sidecar before refreshing just this item.
        if any(t['code2'] == 'en' and t['path'] and not t['forced'] and t['file_size']
               and Path(t['path']).suffix.lower() in ('.srt', '.ass', '.vtt') for t in tracks):
            if refreshed < 3:
                jellyfin(f'/Items/{item["Id"]}/Refresh?MetadataRefreshMode=Default&ImageRefreshMode=Default', 'POST')
                refreshed += 1
            continue
        match = select_track(streams, tracks)
        if match:
            candidates.append((row, *match))

    print(f'{len(candidates)} eligible files, {refreshed} Jellyfin refreshes')
    # Favor recent imports but rotate past failures instead of blocking the queue.
    if not candidates:
        return
    slot = int(time.time() // 300)
    offset = 0 if slot % 2 == 0 else (slot // 2) % len(candidates)
    for i in range(len(candidates)):
        row, track, extension = candidates[(i + offset) % len(candidates)]
        video = Path(row['path'])
        # Bazarr invokes ffmpeg with overwrite enabled. Protect unindexed files too.
        if not video.is_file() or any(video.with_suffix(f'.{tag}.{extension}').exists()
                                      for tag in ('en', 'en.hi', 'en.sdh')):
            continue
        movie = 'radarrId' in row
        kind = 'movie' if movie else 'episode'
        media_id = row['radarrId' if movie else 'sonarrEpisodeId']
        api('PATCH', '/subtitles', query=[('action', 'extract'), ('type', kind), ('id', media_id),
                                         ('language', 'en'), ('subtitles_id', track['id'])])
        print(f'Queued {kind} {media_id}, English track {track["embedded_track_id"]}')
        return


if __name__ == '__main__':
    main()
