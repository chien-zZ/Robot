"""Prepare the Windows-native login service for the local console."""
import hashlib
import os
import platform
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.request import urlopen

VERSION = "2.8.0"
HASHES = {
    "amd64": ("x64", "50f642a981fbae37173038f9505d518efd065994d03729fb9c03d30a14d955f2"),
    "arm64": ("arm64", "964cd405a6dfb9692196cb3269758b53ef634e791eb7ff5b8977c31b5f97eb92"),
}


def install(directory):
    arch, digest = HASHES[platform.machine().lower()]
    binary = directory / "wx.exe"

    def verify(path):
        with path.open("rb") as stream:
            checksum = hashlib.sha256()
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                checksum.update(chunk)
            return checksum.hexdigest() == digest

    if binary.exists():
        if not verify(binary):
            raise RuntimeError("Unexpected wx.exe checksum; check the Windows installation.")
        return binary
    asset = f"wx-v{VERSION}-win32-{arch}.exe"
    url = f"https://github.com/thisnick/agent-wechat/releases/download/v{VERSION}/{asset}"
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as stream:
        pending = Path(stream.name)
    try:
        with urlopen(url, timeout=60) as response, pending.open("wb") as out:
            shutil.copyfileobj(response, out)
        if not verify(pending):
            raise RuntimeError("Downloaded wx.exe failed its release checksum.")
        os.replace(pending, binary)
    finally:
        pending.unlink(missing_ok=True)
    return binary


def setup_windows(runtime, initialize):
    if os.name != "nt" or platform.machine().lower() not in HASHES:
        raise RuntimeError("--windows-native requires Windows x64 or ARM64.")
    directory = runtime / "windows"
    directory.mkdir(exist_ok=True)
    binary = install(directory)
    address = "127.0.0.1:16175"
    cmd = [str(binary), "--data-dir", str(directory / "data"), "--listen", address, "--json"]
    launcher = Path(__file__).resolve().parents[1] / "backend" / "wechat-windows.mjs"
    subprocess.run(["node", str(launcher), str(directory), address], check=True)
    initialize(cmd, directory / "console.env", f"WECHAT_LISTEN={address}\n")
