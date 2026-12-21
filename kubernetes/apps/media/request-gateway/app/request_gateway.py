"""Limited Seerr (Jellyfin request manager) gateway for OMP, acting as Jacob.

Serves:
  GET  /search?q=<query>         -- movie/TV search, allow-listed fields only
  POST /request                  -- {"mediaType": "movie"|"tv", "id": <tmdb id>,
                                      "seasons": "all"|[ints] (tv only, optional, default "all")}
                                     creates a Seerr request; no other Seerr API surface is exposed
  GET  /healthz                  -- liveness/readiness: process-alive only, no upstream call

Talks to Seerr's own HTTP API (seerr.media.svc.cluster.local:5055) with its API key
(jellyfin-plugins Secret's SEERR_API_KEY -- see seerr/app/setup.py and
jellyfin/app/plugins-secret.sops.yaml). Seerr's checkUser (middleware/auth.js) treats a bare
X-Api-Key as user id 1 with no further header, and user id 1 is Jacob's account (jellyfinUsername
"jacob", verified live against the Seerr API) -- so every request this makes is attributed to him.
We never send X-API-User or a userId in the request body, so this can't act as anyone else, and
every request is always non-4k (is4k always false, not client-settable).

Strict allow-list both ways: inbound JSON bodies accept only the three documented keys, rejecting
everything else (e.g. userId/serverId/profileId/is4k, which upstream Seerr would otherwise use to
redirect who a request is for, which Sonarr/Radarr instance handles it, or to bypass quota);
outbound responses carry only a small set of known-safe fields -- no Seerr internals, no raw
upstream payloads. Stdlib only, one thread per request, bounded upstream timeout.
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SEERR_URL = "http://seerr.media.svc.cluster.local:5055"
API_KEY = os.environ["SEERR_API_KEY"]
PORT = 8080
UPSTREAM_TIMEOUT = 10
# Bounds a slow/stalled client so one connection can't hold a worker thread forever.
MAX_BODY_BYTES = 4096
MAX_QUERY_LEN = 100
MAX_SEARCH_RESULTS = 10
MAX_OVERVIEW_LEN = 300
MAX_SEASONS = 100
MEDIA_TYPES = {"movie", "tv"}
REQUEST_BODY_KEYS = {"mediaType", "id", "seasons"}
# constants/media.js MediaStatus -- non-4k status only, since we never request 4k.
STATUS_NAMES = {
    1: "unknown",
    2: "pending",
    3: "processing",
    4: "partially_available",
    5: "available",
    6: "blocklisted",
    7: "deleted",
}


def seerr_api(method: str, path: str, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        f"{SEERR_URL}/api/v1{path}",
        data=data,
        method=method,
        headers={"X-Api-Key": API_KEY, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=UPSTREAM_TIMEOUT) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, (json.loads(raw) if raw else None)
        except ValueError:
            return e.code, None


def is_season_number(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 100


def build_search_result(result: dict) -> dict | None:
    """One Seerr /search result -> the redacted, allow-listed shape, or None if not movie/tv."""
    media_type = result.get("mediaType")
    if media_type not in MEDIA_TYPES:
        return None

    media_id = result.get("id")
    if not isinstance(media_id, int) or isinstance(media_id, bool):
        return None

    if media_type == "movie":
        title = result.get("title")
        date = result.get("releaseDate")
    else:
        title = result.get("name")
        date = result.get("firstAirDate")

    overview = result.get("overview")
    if isinstance(overview, str) and len(overview) > MAX_OVERVIEW_LEN:
        overview = overview[: MAX_OVERVIEW_LEN - 3] + "..."
    elif not isinstance(overview, str):
        overview = None

    media_info = result.get("mediaInfo") or {}
    status = STATUS_NAMES.get(media_info.get("status")) if isinstance(media_info, dict) else None

    return {
        "id": media_id,
        "mediaType": media_type,
        "title": title if isinstance(title, str) else None,
        "year": date[:4] if isinstance(date, str) and len(date) >= 4 else None,
        "overview": overview,
        "status": status,
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "request-gateway/1.0"
    timeout = UPSTREAM_TIMEOUT

    def _json(self, status: int, payload) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/healthz":
            self._json(200, {"status": "ok"})
            return

        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != "/search":
            self._json(404, {"error": "not found"})
            return

        query = (urllib.parse.parse_qs(parsed.query).get("q") or [""])[0].strip()
        if not query or len(query) > MAX_QUERY_LEN:
            self._json(400, {"error": f"q must be 1-{MAX_QUERY_LEN} characters"})
            return

        try:
            status, payload = seerr_api("GET", f"/search?query={urllib.parse.quote(query)}&page=1")
        except (urllib.error.URLError, TimeoutError, ValueError):
            self._json(502, {"error": "seerr unreachable"})
            return
        if status != 200 or not isinstance(payload, dict):
            self._json(502, {"error": "seerr search failed"})
            return

        results = []
        for raw in (payload.get("results") or [])[: MAX_SEARCH_RESULTS * 2]:
            if not isinstance(raw, dict):
                continue
            built = build_search_result(raw)
            if built is not None:
                results.append(built)
            if len(results) >= MAX_SEARCH_RESULTS:
                break
        self._json(200, {"results": results})

    def do_POST(self):
        if self.path != "/request":
            self._json(404, {"error": "not found"})
            return

        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self._json(400, {"error": "Content-Length required"})
            return
        if length <= 0 or length > MAX_BODY_BYTES:
            self._json(400, {"error": "body missing or too large"})
            return

        try:
            body = json.loads(self.rfile.read(length))
        except ValueError:
            self._json(400, {"error": "invalid JSON"})
            return
        if not isinstance(body, dict):
            self._json(400, {"error": "body must be a JSON object"})
            return
        if set(body) - REQUEST_BODY_KEYS:
            self._json(400, {"error": "unexpected field in body"})
            return

        media_type = body.get("mediaType")
        if not isinstance(media_type, str) or media_type not in MEDIA_TYPES:
            self._json(400, {"error": "mediaType must be 'movie' or 'tv'"})
            return

        media_id = body.get("id")
        if not isinstance(media_id, int) or isinstance(media_id, bool) or not (0 < media_id < 100_000_000):
            self._json(400, {"error": "id must be a positive integer"})
            return

        seasons = body.get("seasons")
        if media_type == "movie":
            if seasons is not None:
                self._json(400, {"error": "seasons is only valid for mediaType 'tv'"})
                return
        else:
            if seasons is None:
                seasons = "all"
            elif seasons != "all":
                if (
                    not isinstance(seasons, list)
                    or not seasons
                    or len(seasons) > MAX_SEASONS
                    or not all(is_season_number(s) for s in seasons)
                ):
                    self._json(
                        400,
                        {"error": "seasons must be 'all' or a non-empty list of season numbers (0-100)"},
                    )
                    return
                seasons = sorted(set(seasons))

        upstream_body = {"mediaType": media_type, "mediaId": media_id, "is4k": False}
        if media_type == "tv":
            upstream_body["seasons"] = seasons

        try:
            status, payload = seerr_api("POST", "/request", upstream_body)
        except (urllib.error.URLError, TimeoutError, ValueError):
            self._json(502, {"error": "seerr unreachable"})
            return

        if status == 201 and isinstance(payload, dict):
            self._json(
                201,
                {
                    "status": "requested",
                    "requestId": payload.get("id"),
                    "mediaType": media_type,
                    "id": media_id,
                },
            )
            return
        if status in (202, 403, 409):
            message = payload.get("message") if isinstance(payload, dict) else None
            self._json(status, {"error": message or "request not created"})
            return
        self._json(502, {"error": "seerr request failed"})

    def log_message(self, fmt, *args):
        sys.stderr.write(f"{self.address_string()} - {fmt % args}\n")


def main() -> None:
    ThreadingHTTPServer.daemon_threads = True
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()
