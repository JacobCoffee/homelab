"""Bootstrap the recovery owner, connect Jellyfin and use Pocket ID for ordinary sign-ins."""

import json
import os
import sys
import time
import urllib.error
import urllib.request

TRACEARR_URL = os.environ.get("TRACEARR_URL", "http://tracearr.media.svc.cluster.local:3000").rstrip("/")
API = f"{TRACEARR_URL}/api/v1"
AUTH = f"{TRACEARR_URL}/api/v1/auth"

OWNER_NAME = "Jacob Coffee"
OWNER_USERNAME = "jacob"
OWNER_EMAIL = "jacob@z7x.org"
OWNER_PASSWORD = os.environ["OWNER_PASSWORD"]

JELLYFIN_URL = os.environ.get("JELLYFIN_URL", "http://jellyfin.media.svc.cluster.local:8096")
JELLYFIN_API_KEY = os.environ["JELLYFIN_API_KEY"]
JELLYFIN_SERVER_NAME = "Jellyfin"
JELLYFIN_PUBLIC_URL = "https://media.z7x.org"

TIMEOUT = 30


def call(method: str, url: str, body=None, cookie: str | None = None):
    data = json.dumps(body).encode() if body is not None else None
    hdrs = {"Content-Type": "application/json"}
    if cookie:
        hdrs["Cookie"] = cookie
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
        raw = resp.read()
        cookies = resp.headers.get_all("Set-Cookie") or []
        session = "; ".join(c.split(";", 1)[0] for c in cookies)
        return json.loads(raw) if raw else None, session


def wait_for_server(tries=90, delay=5):
    for _ in range(tries):
        try:
            # The Job can start while the previous, pre-OIDC pod is still serving.
            status, _ = call("GET", f"{API}/setup/status")
            if status["authMethods"]["oidc"]:
                return status
        except (urllib.error.URLError, TimeoutError):
            pass
        time.sleep(delay)
    sys.exit(f"Tracearr never advertised OIDC at {TRACEARR_URL}")


def main() -> None:
    status = wait_for_server()
    if status["hasJellyfinServers"] and status["authMethods"]["ssoOnly"]:
        print("Tracearr: Jellyfin and SSO already configured")
        return
    if status["needsSetup"]:
        _, cookie = call(
            "POST",
            f"{AUTH}/sign-up/email",
            {
                "name": OWNER_NAME,
                "username": OWNER_USERNAME,
                "email": OWNER_EMAIL,
                "password": OWNER_PASSWORD,
            },
        )
        print(f"Tracearr: created owner account {OWNER_USERNAME!r}")
    else:
        _, cookie = call(
            "POST",
            f"{AUTH}/sign-in/username",
            {"username": OWNER_USERNAME, "password": OWNER_PASSWORD},
        )
    if not cookie:
        sys.exit("Tracearr: owner sign-in returned no session")
    if not status["hasJellyfinServers"]:
        call(
            "POST",
            f"{API}/auth/jellyfin/connect-api-key",
            {
                "serverUrl": JELLYFIN_URL,
                "serverName": JELLYFIN_SERVER_NAME,
                "apiKey": JELLYFIN_API_KEY,
                "publicUrl": JELLYFIN_PUBLIC_URL,
            },
            cookie=cookie,
        )
    if not status["authMethods"]["ssoOnly"]:
        call("PATCH", f"{API}/settings", {"memberSsoOnly": True}, cookie=cookie)
    saved, _ = call("GET", f"{API}/setup/status")
    if not saved["hasJellyfinServers"] or not saved["authMethods"]["ssoOnly"]:
        sys.exit("Tracearr: Jellyfin or SSO configuration was not saved")
    print("Tracearr: Jellyfin connected and Pocket ID sign-in enabled")


if __name__ == "__main__":
    main()
