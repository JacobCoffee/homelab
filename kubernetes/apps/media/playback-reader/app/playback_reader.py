"""Read-only HTTP diagnostics for what Jellyfin is currently playing, for OMP.

Serves GET /playback: calls Jellyfin's /Sessions API (MediaBrowser token auth, same scheme as
jellyfin/app/jellyfin_api.py) and maps each actively-playing session to a small set of known
primitive fields -- title, client/device, progress, pause state, source vs. output resolution and
bitrate, DirectPlay/transcode + reasons, video range/codecs, the active audio track, and subtitle
choices. Idle sessions (no NowPlayingItem) are dropped. Nothing identifying is ever emitted: no
user names, session/device IDs, remote endpoints, file paths, or tokens -- only the allow-listed
fields below reach the response, and nothing from Jellyfin is logged raw.

Also serves GET /healthz (liveness/readiness: process-alive only, no upstream call) and 404s
everything else. Stdlib only, single thread per request, bounded upstream timeout.
"""

import json
import os
import sys
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

JELLYFIN_URL = "http://jellyfin.media.svc.cluster.local:8096"
API_KEY = os.environ["JELLYFIN_API_KEY"]
PORT = 8080
UPSTREAM_TIMEOUT = 5
# Caps processing if Jellyfin ever reports an unexpectedly large session list; normal session
# counts here are in the single digits.
MAX_SESSIONS = 50
TICKS_PER_SECOND = 10_000_000


def ticks_to_seconds(ticks):
    return ticks / TICKS_PER_SECOND if isinstance(ticks, int) else None


def fetch_sessions() -> list:
    req = urllib.request.Request(
        f"{JELLYFIN_URL}/Sessions",
        headers={"Authorization": f'MediaBrowser Token="{API_KEY}"'},
    )
    with urllib.request.urlopen(req, timeout=UPSTREAM_TIMEOUT) as resp:
        return json.loads(resp.read())


def build_session(session: dict) -> dict | None:
    """One Jellyfin /Sessions entry -> the redacted, allow-listed shape, or None if idle."""
    now_playing = session.get("NowPlayingItem")
    if not isinstance(now_playing, dict):
        return None

    play_state = session.get("PlayState") or {}
    transcoding = session.get("TranscodingInfo") or {}
    streams = now_playing.get("MediaStreams") or []

    video_stream = next((s for s in streams if s.get("Type") == "Video"), None)
    subtitle_streams = [s for s in streams if s.get("Type") == "Subtitle"]
    audio_index = play_state.get("AudioStreamIndex")
    audio_stream = next(
        (s for s in streams if s.get("Type") == "Audio" and s.get("Index") == audio_index), None
    )

    position_ticks = play_state.get("PositionTicks")
    runtime_ticks = now_playing.get("RunTimeTicks")
    progress_percent = (
        round(position_ticks / runtime_ticks * 100, 1)
        if isinstance(position_ticks, int) and isinstance(runtime_ticks, int) and runtime_ticks
        else None
    )

    is_transcoding = bool(transcoding)
    subtitle_index = play_state.get("SubtitleStreamIndex")

    return {
        "title": now_playing.get("Name"),
        "client": session.get("Client"),
        "device": session.get("DeviceName"),
        "paused": bool(play_state.get("IsPaused")),
        "progress_percent": progress_percent,
        "position_seconds": ticks_to_seconds(position_ticks),
        "duration_seconds": ticks_to_seconds(runtime_ticks),
        "play_method": play_state.get("PlayMethod"),
        "transcode_reasons": list(transcoding.get("TranscodeReasons") or []),
        "video": {
            "source_codec": video_stream.get("Codec") if video_stream else None,
            "source_width": video_stream.get("Width") if video_stream else None,
            "source_height": video_stream.get("Height") if video_stream else None,
            "source_bitrate": video_stream.get("BitRate") if video_stream else None,
            "output_codec": (
                transcoding.get("VideoCodec")
                if is_transcoding
                else (video_stream.get("Codec") if video_stream else None)
            ),
            "output_width": (
                transcoding.get("Width")
                if is_transcoding
                else (video_stream.get("Width") if video_stream else None)
            ),
            "output_height": (
                transcoding.get("Height")
                if is_transcoding
                else (video_stream.get("Height") if video_stream else None)
            ),
            "output_bitrate": (
                transcoding.get("Bitrate")
                if is_transcoding
                else (video_stream.get("BitRate") if video_stream else None)
            ),
            "video_range": (
                video_stream.get("VideoRangeType") or video_stream.get("VideoRange")
                if video_stream
                else None
            ),
        },
        "audio": {
            "language": audio_stream.get("Language") if audio_stream else None,
            "codec": audio_stream.get("Codec") if audio_stream else None,
            "channels": audio_stream.get("Channels") if audio_stream else None,
        },
        "subtitle": {
            "selected_index": subtitle_index if isinstance(subtitle_index, int) and subtitle_index >= 0 else None,
            "available": [
                {"index": s.get("Index"), "language": s.get("Language"), "codec": s.get("Codec")}
                for s in subtitle_streams
            ],
        },
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "playback-reader/1.0"
    # Bounds a slow/stalled client so one connection can't hold a worker thread forever.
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
        if self.path != "/playback":
            self._json(404, {"error": "not found"})
            return
        try:
            raw_sessions = fetch_sessions()
        except (urllib.error.URLError, TimeoutError, ValueError):
            # No upstream detail in the response or the log -- just that it failed.
            self._json(502, {"error": "jellyfin unreachable"})
            return

        sessions = []
        for raw in raw_sessions[:MAX_SESSIONS]:
            try:
                built = build_session(raw)
            except (TypeError, ValueError, ZeroDivisionError):
                continue
            if built is not None:
                sessions.append(built)
        self._json(200, {"sessions": sessions})

    def log_message(self, fmt, *args):
        # Access log only (method, path, status) -- never session content or headers.
        sys.stderr.write(f"{self.address_string()} - {fmt % args}\n")


def main() -> None:
    ThreadingHTTPServer.daemon_threads = True
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()
