#!/usr/bin/env python3
"""Install verified Linux amd64 executables. No root, apt hooks, or npm lifecycle scripts."""
import hashlib
import os
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

BIN = Path.home() / ".local/bin"
DEBIAN = "https://deb.debian.org/debian/pool/main"


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def fetch(url, expected, target):
    print(f"Fetching {url}", flush=True)
    subprocess.run(["/usr/bin/curl", "-fsSL", "--proto", "=https", "--max-time", "180",
                    "-o", target, url], check=True)
    if digest(target) != expected:
        raise SystemExit(f"Checksum mismatch for {url}")


def install(name, url, checksum, member=None, binary_checksum=None):
    dest = BIN / name
    expected = binary_checksum or checksum
    if dest.is_file() and not dest.is_symlink() and digest(dest) == expected:
        dest.chmod(0o755)
        return
    with tempfile.TemporaryDirectory(dir=BIN) as temp:
        path = Path(temp) / name
        if member:
            archive = Path(temp) / "release.tar.gz"
            fetch(url, checksum, archive)
            with tarfile.open(archive) as tar, tar.extractfile(member) as src, path.open("wb") as out:
                shutil.copyfileobj(src, out)
            if digest(path) != expected:
                raise SystemExit(f"Unexpected {member} in {url}")
        else:
            fetch(url, checksum, path)
        path.chmod(0o755)
        path.replace(dest)


if __name__ == "__main__":
    os.umask(0o077)
    BIN.mkdir(parents=True, exist_ok=True)
    install("omp", "https://github.com/can1357/oh-my-pi/releases/download/v19.8.6/omp-linux-x64",
            "db61442cb892ff15771242432255121a56adc16f8204dbe0f4fd8dc042e36d14")
    install("ttyd", "https://github.com/tsl0922/ttyd/releases/download/1.7.7/ttyd.x86_64",
            "8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55")
    install("herdr", "https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-linux-x86_64",
            "14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d")
    install("claude", "https://downloads.claude.ai/claude-code-releases/2.1.352/linux-x64/claude",
            "8bc94a846d365351c589c3e249b3c15de0f4fa7b17e32b903ad137d9cfdfa2fa")
    install("codex", "https://releases.openai.com/codex/releases/0.179.0/codex-x86_64-unknown-linux-musl.tar.gz",
            "8b465d21c85547983e2b4c789f5c05075b746fcff7cd67455b65481c78c93e74", "codex-x86_64-unknown-linux-musl",
            "edfc602904a8b44824d8741ee1c38574ba880734157e17181de72aa56deac316")
    install("opencode", "https://github.com/anomalyco/opencode/releases/download/v2.6.6/opencode-linux-x64.tar.gz",
            "66c939505a2f03124afbe472501be419ab12c41458563ae09932c8bc6aa5072e", "opencode",
            "5328c4344c275168580a3c44657079ecfa4edd5d63602cf98acd3aec76463134")
    install("gh", "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.tar.gz",
            "09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e", "gh_2.108.0_linux_amd64/bin/gh",
            "2b97bfda7384af0f6015b4dbe90e5179e85d875e0f074d83b29a38c62ac11bba")
    # Extract package files to a private emptyDir. The base image supplies the matching client.
    for package, checksum in [
        ("o/openssh/openssh-server_10.0p1-7+deb13u4_amd64.deb", "b4a02524fd2be375624d917ee8102a16567e9e8dd786b41c35e22360cdd37f9d"),
        ("t/tcp-wrappers/libwrap0_7.6.q-36_amd64.deb", "cde12afa15d6b1556c5e0564d22edf3b99e6b8fa94c59ccd8b8eebbb62dc19ec"),
        ("w/wtmpdb/libwtmpdb0_0.73.0-3+deb13u1_amd64.deb", "8d6bc1c961d734da58b2d4c35b0a3cd6ad2fe81655bd982c655a97c2255b1c9b"),
    ]:
        path = Path("/tmp") / package.split("/")[-1]
        fetch(f"{DEBIAN}/{package}", checksum, path)
        # dpkg restores the top directory's mode and mtime; the emptyDir root belongs to kubelet.
        subprocess.run(["dpkg-deb", "-x", path, "/opt/ssh/pkg"], check=True)
        path.unlink()
