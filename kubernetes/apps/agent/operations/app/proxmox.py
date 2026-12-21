"""Proxmox adapter. The API token only has PowerMgmt on the listed guest."""
import json
import re
import ssl
from http.client import HTTPSConnection
from pathlib import Path

ALLOWLIST = {"301": "hnha01"}
TOKEN_PATH = "/etc/pve/token"


def _api(path, method="GET"):
    # Do not follow redirects with the PVE credential. The pod pins the cluster's LAN IP
    # while TLS still checks the public certificate for its DNS name.
    connection = HTTPSConnection("hnhv01.internal.z7x.org", 8006, context=ssl.create_default_context(), timeout=8)
    auth = "PVEAPIToken=mobile-ops@pve!approvals=" + Path(TOKEN_PATH).read_text().strip()
    try:
        connection.request(method, "/api2/json/" + path, headers={"Authorization": auth})
        response = connection.getresponse()
        if response.status != 200:
            raise RuntimeError(f"Proxmox HTTP {response.status}")
        return json.load(response)["data"]
    finally:
        connection.close()


def read_status():
    resources = _api("cluster/resources")
    fields = ("node", "name", "type", "vmid", "storage", "status", "disk", "maxdisk", "mem", "maxmem")
    return {"resources": [{key: row[key] for key in fields if key in row} for row in resources
                          if row["type"] in ("qemu", "lxc", "node", "storage")], "manageable": ALLOWLIST}


def describe(vmid, action):
    if vmid not in ALLOWLIST or action not in {"start", "reboot"}:
        raise ValueError("Guest action not permitted")
    return f"{action.capitalize()} Home Assistant ({ALLOWLIST[vmid]}, VM {vmid}). Automations may be unavailable."


def apply(vmid, action):
    describe(vmid, action)
    guest = next(r for r in read_status()["resources"] if str(r.get("vmid")) == vmid)
    expected = "running" if action == "reboot" else "stopped"
    node = guest["node"]
    if (guest["type"] != "qemu" or guest["name"] != ALLOWLIST[vmid] or guest["status"] != expected
            or not re.fullmatch(r"hnhv\d+", node)):
        raise ValueError("Guest identity or state changed")
    task = _api(f"nodes/{node}/qemu/{vmid}/status/{action}", "POST")
    return {"guest": guest["name"], "action": action, "submitted": bool(task)}
