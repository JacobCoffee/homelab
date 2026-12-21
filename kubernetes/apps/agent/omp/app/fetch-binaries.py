#!/usr/bin/env python3
"""Verify cached binaries or fetch pinned amd64 releases before starting the terminal."""
import hashlib
import os
import tarfile
import tempfile
import urllib.request

HOME = os.environ.get("HOME", "/home/omp")
BIN_DIR = os.path.join(HOME, ".local", "bin")

# name -> (download URL, sha256 of the *downloaded* file, "bin" (install as-is) or
# "tar.gz" (extract `member` from it), member)
PINS = {
    "omp": (
        "https://github.com/can1357/oh-my-pi/releases/download/v19.8.6/omp-linux-x64",
        "db61442cb892ff15771242432255121a56adc16f8204dbe0f4fd8dc042e36d14",
        "bin",
        None,
    ),
    "ttyd": (
        "https://github.com/tsl0922/ttyd/releases/download/1.7.7/ttyd.x86_64",
        "8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55",
        "bin",
        None,
    ),
    "curl": (
        "https://github.com/moparisthebest/static-curl/releases/download/v8.21.0/curl-amd64",
        "e45ae1805ceb3f816e9768fbbaba05d98a2dc9c5577f66395f37660941d88e19",
        "bin",
        None,
    ),
    "tmux": (
        "https://github.com/tmux/tmux-builds/releases/download/v3.8a/tmux-3.8a-linux-x86_64.tar.gz",
        "246a351ab97115f5ed73b76e34cf483e7fdfbee36ba0b1d2ccac6b3210b59c20",
        "tar.gz",
        "tmux",
    ),
}


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url, dest):
    req = urllib.request.Request(url, headers={"User-Agent": "omp-fetch-binaries"})
    with urllib.request.urlopen(req, timeout=120) as resp, open(dest, "wb") as out:
        while True:
            chunk = resp.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)


def install(name, url, digest, kind, member):
    dest = os.path.join(BIN_DIR, name)
    # Only plain binaries are their own signed-off download. Re-extract tmux from a checked archive.
    if kind == "bin" and os.path.isfile(dest) and sha256_file(dest) == digest:
        print(f"{name}: cached copy verified")
        return

    print(f"{name}: fetching {url}")
    fd, tmp_path = tempfile.mkstemp(dir=BIN_DIR, prefix=f".{name}-download-")
    os.close(fd)
    try:
        download(url, tmp_path)
        got = sha256_file(tmp_path)
        if got != digest:
            raise SystemExit(f"{name}: sha256 mismatch: got {got}, want {digest}")

        if kind == "bin":
            os.chmod(tmp_path, 0o755)
            os.replace(tmp_path, dest)
        else:
            with tarfile.open(tmp_path, "r:gz") as tar:
                extracted = tar.extractfile(member)
                if extracted is None:
                    raise SystemExit(f"{name}: member {member!r} not found in archive")
                bin_fd, bin_tmp = tempfile.mkstemp(dir=BIN_DIR, prefix=f".{name}-bin-")
                try:
                    with os.fdopen(bin_fd, "wb") as out:
                        out.write(extracted.read())
                    os.chmod(bin_tmp, 0o755)
                    os.replace(bin_tmp, dest)
                finally:
                    if os.path.exists(bin_tmp):
                        os.remove(bin_tmp)
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)

    print(f"{name}: installed to {dest}")


def main():
    os.makedirs(BIN_DIR, exist_ok=True)
    for name, (url, digest, kind, member) in PINS.items():
        install(name, url, digest, kind, member)


if __name__ == "__main__":
    main()
