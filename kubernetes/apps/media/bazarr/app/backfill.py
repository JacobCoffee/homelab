"""Spend a small part of the shared OpenSubtitles quota on Bazarr's remaining English gaps."""

import datetime
import json
import os
import re
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request

from setup import APIKEY, BAZARR_URL, api

MAX_DOWNLOADS = 4
MAX_SEARCHES = 20
MAX_BYTES = 8 * 1024 * 1024


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


http = urllib.request.build_opener(NoRedirect)
http.addheaders = [("User-Agent", "Homenet v1.0")]


def opensub(path, body=None):
    headers = {"Api-Key": os.environ["OPENSUBTITLES_API_KEY"], "Accept": "application/json"}
    if body:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request("https://api.opensubtitles.com/api/v1/" + path,
                                 data=json.dumps(body).encode() if body else None, headers=headers)
    with http.open(req, timeout=20) as response:
        return json.load(response)


def wanted(kind, ids=None):
    query = []
    if ids:
        query = [("episodeid[]", ids["episodeid"])] if kind == "episodes" else [("radarrid[]", ids["radarrid"])]
    rows = api("GET", f"/{kind}/wanted", query=query)["data"]
    return [row for row in rows if any(s["code2"] == "en" and not s["forced"] for s in row["missing_subtitles"])]


def candidates(day):
    movies, episodes = wanted("movies"), wanted("episodes")
    print(f"Missing English: {len(movies)} movies, {len(episodes)} episodes")
    series = {s["sonarrSeriesId"]: s["imdbId"] for s in api("GET", "/series", query=[("length", -1)])["data"]} if episodes else {}
    queue = []
    for movie in movies:
        rid = movie["radarrId"]
        queue.append(("movies", {"radarrid": rid}, None, {}))
    for episode in episodes:
        number = re.fullmatch(r"(\d+)x(\d+)", episode["episode_number"])
        sid = episode["sonarrSeriesId"]
        if not number or not series.get(sid):
            continue
        ids = {"seriesid": sid, "episodeid": episode["sonarrEpisodeId"]}
        queue.append(("episodes", ids, series[sid], {"season_number": int(number[1]), "episode_number": int(number[2])}))
    if not queue:
        return
    # Rotate the first candidate so unmatched titles don't block later ones.
    start = day % len(queue)
    for offset in range(min(MAX_SEARCHES, len(queue))):
        kind, ids, imdb, match = queue[(start + offset) % len(queue)]
        if kind == "movies":
            rows = api("GET", "/movies", query=[("radarrid[]", ids["radarrid"])])["data"]
            imdb = rows[0]["imdbId"] if rows else None
        if imdb and re.fullmatch(r"tt\d+", imdb):
            match["imdb_id" if kind == "movies" else "parent_imdb_id"] = int(imdb[2:])
            yield kind, ids, match


def find_track(kind, match):
    query = urllib.parse.urlencode(sorted(dict(match, languages="en", type=kind[:-1]).items()))
    options = []
    for row in opensub("subtitles?" + query)["data"]:
        track = row["attributes"]
        feature = track["feature_details"]
        if feature["feature_type"].lower() != kind[:-1] or any(feature.get(k) != v for k, v in match.items()):
            continue
        if track["language"] != "en" or len(track["files"]) != 1 or any(
            track.get(flag) for flag in ("foreign_parts_only", "machine_translated", "ai_translated")
        ):
            continue
        options.append(track)
    return max(options, key=lambda t: (not t["hearing_impaired"], bool(t.get("from_trusted")), t["download_count"]), default=None)


def download(link):
    url = urllib.parse.urlsplit(link)
    if url.scheme != "https" or url.port not in (None, 443) or not (url.hostname or "").endswith(".opensubtitles.com"):
        raise ValueError("Unexpected subtitle host")
    # The signed file link gets no consumer credentials.
    with http.open(link, timeout=20) as response:
        data = response.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES or not re.search(rb"\d\d:\d\d:\d\d[,.]\d{3} --> \d\d:\d\d:\d\d", data):
        raise ValueError("Expected an SRT file")
    return data


def upload(kind, ids, hi, data):
    query = urllib.parse.urlencode(dict(ids, language="en", forced="false", hi=str(hi).lower()))
    boundary = secrets.token_hex(16)
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="subtitle.en.srt"\r\n'
            'Content-Type: application/x-subrip\r\n\r\n').encode() + data + f"\r\n--{boundary}--\r\n".encode()
    # Bazarr owns file naming, indexing and sync. This job never mounts the library.
    req = urllib.request.Request(f"{BAZARR_URL}/api/{kind}/subtitles?{query}", data=body, headers={
        "X-API-KEY": APIKEY, "Content-Type": f"multipart/form-data; boundary={boundary}"})
    with http.open(req, timeout=180):
        pass


def main():
    attempts = 0
    for kind, ids, match in candidates(datetime.datetime.now(datetime.UTC).date().toordinal()):
        time.sleep(1)
        track = find_track(kind, match)
        if not track or not wanted(kind, ids):
            continue
        attempts += 1
        result = opensub("download", {"file_id": track["files"][0]["file_id"], "sub_format": "srt"})
        remaining = result.get("remaining")
        print(f"Download {attempts}: {kind} {ids}, provider remaining: {remaining}")
        data = download(result["link"])
        if wanted(kind, ids):
            upload(kind, ids, track["hearing_impaired"], data)
            print(f"Uploaded English subtitles for {ids}")
        if attempts >= MAX_DOWNLOADS or remaining is None or int(remaining) <= 1:
            break
    print(f"Finished: {attempts} download attempts")


if __name__ == "__main__":
    try:
        main()
    except urllib.error.HTTPError as exc:
        if exc.code in (406, 429) and urllib.parse.urlsplit(exc.url).hostname == "api.opensubtitles.com":
            print(f"OpenSubtitles limit reached ({exc.code}); waiting for the next scheduled run")
        else:
            raise SystemExit(f"Subtitle request to {urllib.parse.urlsplit(exc.url).hostname} failed: HTTP {exc.code}") from None
