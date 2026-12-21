"""Narrow operator API for OMP, plus a separate owner-approval web UI.

(Named operations_api.py, not operator.py, so it doesn't shadow the stdlib `operator` module.)

Two sockets, one process (they share the in-memory pending-action table under one lock):

  :8080  internal API. Reachable only from agent/app=omp (networkpolicy.yaml). Read-only status/
         diagnostics/storage endpoints, and endpoints that *request* a mutation. Requesting never
         performs the mutation and this port never exposes a way to approve one -- that only
         exists on :8081 behind Pocket ID SSO, for a human in a browser.

  :8081  owner approval UI. Reachable only from the envoy-gateway internal Gateway (so only via
         the oauth2-proxy sidecar in login.yaml, which terminates https://action.z7x.org and
         enforces Pocket ID SSO + the lab-admins group + the owner allowlist). Renders the exact
         action in plain language, and takes an explicit Approve/Deny with a synchronizer-token +
         double-submit-cookie CSRF check. Each pending action is single-use and expires in 5
         minutes; expired/decided/unknown tokens 404 or 410.

Mutations are hardcoded to small allowlists (module-level constants below) -- not a generic
resource patch proxy. Nothing here ever returns a Secret, an env var, a container spec, or a raw
log line; responses are hand-built from a handful of named status fields. Failures from the
Kubernetes API or Proxmox are logged in full to stderr (this pod's own logs) but never relayed to
a caller: every error response is one of the fixed, generic strings below, so a caller can never
learn anything about the upstream beyond "it failed".

Talks to the Kubernetes API with the pod's own ServiceAccount token. RBAC (rbac.yaml + the
separate media-namespaced Role in rbac-media/) grants get/list on deployments and
persistentvolumeclaims in media, patch only on the allowlisted names, and get on the one
StorageClass. Proxmox access lives entirely in proxmox.py -- see its module docstring for the
contract this file expects from it (ALLOWLIST, read_status, describe, apply).
"""

from __future__ import annotations

import json
import secrets
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

import proxmox

NAMESPACE = "media"
STORAGE_CLASS = "proxmox-vmdata"

# Deployments safe to bounce without touching active streams/downloads/transfers: the *arr
# automation/metadata/transcode backends. Deliberately excludes anything with a live user session
# (jellyfin, audiobookshelf, bindery, dispatcharr, jellyball, seerr, wizarr), an active download/
# VPN pipeline (gluetun-qbittorrent, sabnzbd), or no independent restart story (playback-reader).
RESTART_ALLOW = frozenset({
    "bazarr", "cleanuparr", "flaresolverr", "lidarr", "prowlarr",
    "radarr", "sonarr", "tdarr", "unpackerr",
})

# name -> bounded max size (Gi). Only apps above that actually have their own config PVC; resize
# is grow-only (requested > current) and capped at max_gi regardless of what's asked.
RESIZE_ALLOW = {
    "bazarr": 5, "cleanuparr": 5, "lidarr": 10, "prowlarr": 5,
    "radarr": 10, "sonarr": 10, "tdarr": 20,
}

PENDING_TTL = 300  # seconds an unapproved action stays valid
MAX_PENDING = 50  # hard cap so a burst of requests can't grow the table unbounded

APPROVE_BASE = "https://action.z7x.org/approve/"

API_SERVER = "https://kubernetes.default.svc"
SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount"

GENERIC_K8S_ERROR = {"error": "kubernetes api unavailable"}
GENERIC_PROXMOX_ERROR = {"error": "proxmox api unavailable"}
GENERIC_ACTION_FAILED = {"error": "action failed"}


def log_exception(context: str, exc: BaseException) -> None:
    """Full detail to this pod's own stderr (kubectl logs) only -- never to an HTTP caller."""
    sys.stderr.write(f"{context}: {exc!r}\n")


_SSL_CTX = ssl.create_default_context(cafile=f"{SA_DIR}/ca.crt")


def k8s_request(method: str, path: str, body: dict | None = None, content_type: str | None = None):
    """One call to the in-cluster API server using this pod's own ServiceAccount token."""
    with open(f"{SA_DIR}/token", encoding="ascii") as f:
        token = f.read().strip()
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{API_SERVER}{path}", data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    if content_type:
        req.add_header("Content-Type", content_type)
    with urllib.request.urlopen(req, timeout=10, context=_SSL_CTX) as resp:
        return json.loads(resp.read())


def get_pvc(name: str) -> dict:
    return k8s_request("GET", f"/api/v1/namespaces/{NAMESPACE}/persistentvolumeclaims/{name}")


def list_deployments() -> list[dict]:
    data = k8s_request("GET", f"/apis/apps/v1/namespaces/{NAMESPACE}/deployments")
    return data.get("items", [])


def list_pvcs() -> list[dict]:
    data = k8s_request("GET", f"/api/v1/namespaces/{NAMESPACE}/persistentvolumeclaims")
    return data.get("items", [])


_storage_class_cache: dict | None = None


def storage_class_expandable() -> bool:
    global _storage_class_cache
    if _storage_class_cache is None:
        _storage_class_cache = k8s_request("GET", f"/apis/storage.k8s.io/v1/storageclasses/{STORAGE_CLASS}")
    return bool(_storage_class_cache.get("allowVolumeExpansion"))


def parse_gi(quantity: str) -> int | None:
    """"5Gi" -> 5. None for anything else (we only ever write/read whole Gi here)."""
    if isinstance(quantity, str) and quantity.endswith("Gi"):
        try:
            return int(quantity[:-2])
        except ValueError:
            return None
    return None


def deployment_summary(obj: dict) -> dict:
    status = obj.get("status", {})
    return {
        "name": obj["metadata"]["name"],
        "replicas": status.get("replicas", 0),
        "ready": status.get("readyReplicas", 0),
        "available": status.get("availableReplicas", 0),
        "updated": status.get("updatedReplicas", 0),
        "conditions": [
            {"type": c.get("type"), "status": c.get("status"), "reason": c.get("reason")}
            for c in status.get("conditions", [])
        ],
        "restartable": obj["metadata"]["name"] in RESTART_ALLOW,
    }


def pvc_summary(obj: dict) -> dict:
    name = obj["metadata"]["name"]
    requested = obj.get("spec", {}).get("resources", {}).get("requests", {}).get("storage")
    capacity = obj.get("status", {}).get("capacity", {}).get("storage")
    return {
        "name": name,
        "phase": obj.get("status", {}).get("phase"),
        "requested": requested,
        "capacity": capacity,
        "storageClass": obj.get("spec", {}).get("storageClassName"),
        "resizable": name in RESIZE_ALLOW,
        "maxGi": RESIZE_ALLOW.get(name),
    }


# ---------------------------------------------------------------------------------------------
# Pending actions: the only state in this process. One dict, one lock, GC'd lazily on access.
# ---------------------------------------------------------------------------------------------

_lock = threading.Lock()
_pending: dict[str, dict] = {}


def _gc_locked() -> None:
    now = time.time()
    for tok in [t for t, a in _pending.items() if a["expires"] < now]:
        del _pending[tok]


def create_pending(kind: str, target: str, meta: dict, description: str) -> dict:
    with _lock:
        _gc_locked()
        if len(_pending) >= MAX_PENDING:
            raise RuntimeError("too many pending actions")
        token = secrets.token_urlsafe(32)
        csrf = secrets.token_urlsafe(24)
        now = time.time()
        action = {
            "token": token,
            "kind": kind,
            "target": target,
            "meta": meta,
            "description": description,
            "created": now,
            "expires": now + PENDING_TTL,
            "decided": False,
            "decision": None,
            "applied": False,
            "result": None,
            "csrf": csrf,
        }
        _pending[token] = action
        return action


def get_pending(token: str) -> dict | None:
    with _lock:
        _gc_locked()
        action = _pending.get(token)
        if action is None:
            return None
        if not action["decided"] and action["expires"] < time.time():
            del _pending[token]
            return None
        return action


def decide_pending(token: str, approve: bool) -> dict | None:
    """Single-use: only the first decision on a still-pending, unexpired token takes effect."""
    with _lock:
        action = _pending.get(token)
        if action is None or action["decided"] or action["expires"] < time.time():
            return None
        action["decided"] = True
        action["decision"] = "approve" if approve else "deny"
        return action


def _apply_restart(action: dict) -> dict:
    name = action["target"]
    patch = {"spec": {"template": {"metadata": {"annotations": {
        "operations.z7x.org/restartedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }}}}}
    k8s_request(
        "PATCH", f"/apis/apps/v1/namespaces/{NAMESPACE}/deployments/{name}",
        body=patch, content_type="application/strategic-merge-patch+json",
    )
    return {"restarted": name}


def _apply_resize(action: dict) -> dict:
    name = action["target"]
    size_gi = action["meta"]["size_gi"]
    pvc = get_pvc(name)
    if (pvc["metadata"]["uid"] != action["meta"]["uid"] or
            pvc["spec"]["resources"]["requests"]["storage"] != f'{action["meta"]["current_gi"]}Gi'):
        raise ValueError("Volume changed after approval was requested")
    patch = {"metadata": {"resourceVersion": pvc["metadata"]["resourceVersion"]},
             "spec": {"resources": {"requests": {"storage": f"{size_gi}Gi"}}}}
    k8s_request(
        "PATCH", f"/api/v1/namespaces/{NAMESPACE}/persistentvolumeclaims/{name}",
        body=patch, content_type="application/merge-patch+json",
    )
    return {"resized": name, "sizeGi": size_gi}


def _apply_vm(action: dict) -> dict:
    return proxmox.apply(action["target"], action["meta"]["action"])


APPLY = {"restart": _apply_restart, "resize": _apply_resize, "vm": _apply_vm}


def apply_pending(action: dict) -> None:
    try:
        action["result"] = APPLY[action["kind"]](action)
        action["applied"] = True
    except Exception as exc:  # noqa: BLE001 -- logged in full, never raised/returned further
        log_exception(f"apply {action['kind']} {action['target']} failed", exc)
        action["applied"] = False
        action["result"] = GENERIC_ACTION_FAILED


def action_status(action: dict) -> dict:
    if not action["decided"]:
        state = "pending"
    elif action["decision"] == "deny":
        state = "denied"
    elif action["result"] is None:
        state = "applying"
    elif action["applied"]:
        state = "applied"
    else:
        state = "failed"
    return {
        "token": action["token"],
        "kind": action["kind"],
        "target": action["target"],
        "description": action["description"],
        "state": state,
        "result": action["result"] if action["decided"] else None,
    }


# ---------------------------------------------------------------------------------------------
# HTTP plumbing
# ---------------------------------------------------------------------------------------------

def _send_json(handler: BaseHTTPRequestHandler, status: int, payload: dict) -> None:
    body = json.dumps(payload).encode()
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    handler.wfile.write(body)


def _send_html(handler: BaseHTTPRequestHandler, status: int, body: str, extra_headers: list[tuple[str, str]] | None = None) -> None:
    data = body.encode()
    handler.send_response(status)
    handler.send_header("Content-Type", "text/html; charset=utf-8")
    handler.send_header("Content-Length", str(len(data)))
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("X-Frame-Options", "DENY")
    handler.send_header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'")
    for k, v in (extra_headers or []):
        handler.send_header(k, v)
    handler.end_headers()
    handler.wfile.write(data)


def _read_json_body(handler: BaseHTTPRequestHandler) -> dict:
    try:
        length = int(handler.headers.get("Content-Length", 0))
        if not 0 < length <= 4096 or handler.headers.get_content_type() != "application/json":
            return {}
        value = json.loads(handler.rfile.read(length))
        return value if isinstance(value, dict) else {}
    except (ValueError, RecursionError):
        return {}


def _read_form_body(handler: BaseHTTPRequestHandler) -> dict:
    length = int(handler.headers.get("Content-Length", 0) or 0)
    if length <= 0 or length > 4096:
        return {}
    raw = handler.rfile.read(length).decode("utf-8", "replace")
    return {k: v[0] for k, v in parse_qs(raw).items()}


class ApiHandler(BaseHTTPRequestHandler):
    """:8080 -- internal, agent/app=omp only (see networkpolicy.yaml)."""

    server_version = "operations-api/1.0"

    def log_message(self, fmt, *args):  # no request logging: never log request bodies
        sys.stderr.write(f"{self.address_string()} - {fmt % args}\n")

    def do_GET(self):
        if self.path == "/healthz":
            return _send_json(self, 200, {"ok": True})
        if self.path == "/status":
            try:
                items = [deployment_summary(d) for d in list_deployments() if d["metadata"]["name"] in RESTART_ALLOW]
            except urllib.error.URLError as exc:
                log_exception("GET /status", exc)
                return _send_json(self, 502, GENERIC_K8S_ERROR)
            return _send_json(self, 200, {"deployments": items})
        if self.path == "/storage":
            try:
                items = [pvc_summary(p) for p in list_pvcs() if p["metadata"]["name"] in RESIZE_ALLOW]
            except urllib.error.URLError as exc:
                log_exception("GET /storage", exc)
                return _send_json(self, 502, GENERIC_K8S_ERROR)
            return _send_json(self, 200, {"pvcs": items, "storageClass": STORAGE_CLASS})
        if self.path == "/proxmox":
            try:
                return _send_json(self, 200, proxmox.read_status())
            except Exception as exc:  # noqa: BLE001 -- logged in full, generic response only
                log_exception("GET /proxmox", exc)
                return _send_json(self, 502, GENERIC_PROXMOX_ERROR)
        if self.path.startswith("/actions/"):
            token = self.path[len("/actions/"):]
            action = get_pending(token)
            if action is None:
                return _send_json(self, 404, {"error": "unknown or expired"})
            return _send_json(self, 200, action_status(action))
        return _send_json(self, 404, {"error": "not found"})

    def do_POST(self):
        try:
            return self._propose()
        except RuntimeError:
            return _send_json(self, 429, {"error": "approval queue full; retry after expiry"})

    def _propose(self):
        if self.path == "/restart":
            body = _read_json_body(self)
            name = body.get("name")
            if not isinstance(name, str) or name not in RESTART_ALLOW:
                return _send_json(self, 400, {"error": "not an allowlisted deployment"})
            action = create_pending("restart", name, {}, f"Restart deployment `{name}` in {NAMESPACE}")
            return _send_json(self, 202, {
                "token": action["token"], "approveUrl": APPROVE_BASE + action["token"],
                "expiresInSeconds": PENDING_TTL,
            })
        if self.path == "/resize":
            body = _read_json_body(self)
            name = body.get("name")
            size_gi = body.get("size_gi")
            max_gi = RESIZE_ALLOW.get(name) if isinstance(name, str) else None
            if max_gi is None:
                return _send_json(self, 400, {"error": "not an allowlisted PVC"})
            if type(size_gi) is not int or size_gi <= 0:
                return _send_json(self, 400, {"error": "size_gi must be a positive integer"})
            if size_gi > max_gi:
                return _send_json(self, 400, {"error": f"max allowed is {max_gi}Gi"})
            try:
                pvc = get_pvc(name)
                current = parse_gi(pvc["spec"]["resources"]["requests"]["storage"])
                expandable = pvc["spec"].get("storageClassName") == STORAGE_CLASS and storage_class_expandable()
            except urllib.error.URLError as exc:
                log_exception("POST /resize", exc)
                return _send_json(self, 502, GENERIC_K8S_ERROR)
            if current is None:
                return _send_json(self, 502, GENERIC_K8S_ERROR)
            if not expandable:
                return _send_json(self, 400, {"error": "storage class does not support expansion"})
            if size_gi <= current:
                return _send_json(self, 400, {"error": f"grow-only: must be greater than current {current}Gi"})
            action = create_pending(
                "resize", name, {"size_gi": size_gi, "current_gi": current, "uid": pvc["metadata"]["uid"]},
                f"Grow PVC `{name}` in {NAMESPACE} from {current}Gi to {size_gi}Gi (cap {max_gi}Gi)",
            )
            return _send_json(self, 202, {
                "token": action["token"], "approveUrl": APPROVE_BASE + action["token"],
                "expiresInSeconds": PENDING_TTL,
            })
        if self.path == "/vm/action":
            body = _read_json_body(self)
            vmid = body.get("vmid")
            vm_action = body.get("action")
            if not isinstance(vmid, str) or vmid not in proxmox.ALLOWLIST or vm_action not in ("start", "reboot"):
                return _send_json(self, 400, {"error": "not an allowlisted vmid/action"})
            try:
                description = proxmox.describe(vmid, vm_action)
            except Exception as exc:  # noqa: BLE001 -- logged in full, generic response only
                log_exception("POST /vm/action describe", exc)
                return _send_json(self, 400, {"error": "not an allowlisted vmid/action"})
            action = create_pending("vm", vmid, {"action": vm_action}, description)
            return _send_json(self, 202, {
                "token": action["token"], "approveUrl": APPROVE_BASE + action["token"],
                "expiresInSeconds": PENDING_TTL,
            })
        return _send_json(self, 404, {"error": "not found"})


_PAGE = """<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Confirm action</title></head><body style="font-family:system-ui;max-width:32em;margin:3em auto;padding:0 1em">
<h1>Confirm action</h1>
<p>{description}</p>
<p style="color:#666;font-size:.9em">Requested at {created}. This link expires at {expires} and can only be used once.</p>
<form method="post" style="display:inline">
<input type="hidden" name="csrf" value="{csrf}">
<input type="hidden" name="decision" value="approve">
<button type="submit" style="padding:.6em 1.2em;font-size:1em">Approve</button>
</form>
<form method="post" style="display:inline;margin-left:1em">
<input type="hidden" name="csrf" value="{csrf}">
<input type="hidden" name="decision" value="deny">
<button type="submit" style="padding:.6em 1.2em;font-size:1em">Deny</button>
</form>
</body></html>"""

_RESULT_PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>{title}</title></head><body style="font-family:system-ui;max-width:32em;margin:3em auto;padding:0 1em">
<h1>{title}</h1><p>{body}</p></body></html>"""


def _fmt_time(ts: float) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime(ts))


class ApproveHandler(BaseHTTPRequestHandler):
    """:8081 -- only the envoy-gateway internal Gateway, i.e. only behind the login sidecar's
    oauth2-proxy (Pocket ID SSO, lab-admins + owner allowlist). No ability to approve exists
    anywhere else in this process."""

    server_version = "operations-approve/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write(f"{self.address_string()} - {fmt % args}\n")

    def _cookie(self, name: str) -> str | None:
        jar = cookies.SimpleCookie(self.headers.get("Cookie", ""))
        morsel = jar.get(name)
        return morsel.value if morsel else None

    def do_GET(self):
        if self.path == "/healthz":
            return _send_html(self, 200, "ok")
        if not self.path.startswith("/approve/"):
            return _send_html(self, 404, _RESULT_PAGE.format(title="Not found", body=""))
        token = self.path[len("/approve/"):]
        action = get_pending(token)
        if action is None:
            return _send_html(self, 404, _RESULT_PAGE.format(title="Unknown or expired", body="This action no longer exists."))
        if action["decided"]:
            return _send_html(self, 410, _RESULT_PAGE.format(title="Already decided", body="This action was already approved or denied."))
        page = _PAGE.format(
            description=action["description"], created=_fmt_time(action["created"]),
            expires=_fmt_time(action["expires"]), csrf=action["csrf"],
        )
        cookie_header = f"__Host-csrf-{token}={action['csrf']}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age={PENDING_TTL}"
        return _send_html(self, 200, page, extra_headers=[("Set-Cookie", cookie_header)])

    def do_POST(self):
        if not self.path.startswith("/approve/"):
            return _send_html(self, 404, _RESULT_PAGE.format(title="Not found", body=""))
        token = self.path[len("/approve/"):]
        form = _read_form_body(self)
        action = get_pending(token)
        if action is None:
            return _send_html(self, 404, _RESULT_PAGE.format(title="Unknown or expired", body="This action no longer exists."))
        cookie_csrf = self._cookie(f"__Host-csrf-{token}")
        form_csrf = form.get("csrf")
        if not cookie_csrf or not form_csrf or cookie_csrf != form_csrf or cookie_csrf != action["csrf"]:
            return _send_html(self, 403, _RESULT_PAGE.format(title="Request rejected", body="CSRF check failed."))
        approve = form.get("decision") == "approve"
        decided = decide_pending(token, approve)
        if decided is None:
            return _send_html(self, 410, _RESULT_PAGE.format(title="Already decided", body="This action was already approved or denied."))
        clear_cookie = f"__Host-csrf-{token}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0"
        if not approve:
            return _send_html(self, 200, _RESULT_PAGE.format(title="Denied", body=decided["description"]), extra_headers=[("Set-Cookie", clear_cookie)])
        apply_pending(decided)
        title = "Approved and applied" if decided["applied"] else "Approved, but failed"
        return _send_html(self, 200, _RESULT_PAGE.format(title=title, body=decided["description"]), extra_headers=[("Set-Cookie", clear_cookie)])


def main() -> None:
    ThreadingHTTPServer.daemon_threads = True
    api = ThreadingHTTPServer(("0.0.0.0", 8080), ApiHandler)
    approve = ThreadingHTTPServer(("127.0.0.1", 8081), ApproveHandler)
    threading.Thread(target=api.serve_forever, daemon=True).start()
    approve.serve_forever()


if __name__ == "__main__":
    main()
