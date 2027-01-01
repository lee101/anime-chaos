"""A fixed binary channel. No host mount, archive or untrusted output paths."""

import json
import math
import os
import secrets
import selectors
import stat
import struct
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path

INPUT = struct.Struct(">4sII")
LIMITS = (12 * 1024**2, 100 * 1024**2)
VIEWS = ["drawing", "raw vs drawing"] + [
    f"{yaw}/{pitch}"
    for yaw in range(0, 360, 45)
    for pitch in ([0] if yaw % 90 == 0 else [-9, 9])
]
METRICS = struct.Struct(">4s" + "dd" * len(VIEWS))
IMAGES = {"contour.png": (512, 768), "contours.png": (1792, 844)}
TOTAL = METRICS.size + sum(3 * w * h for w, h in IMAGES.values())
TIMEOUT = 180


def read_file(path, limit):
    # Inspect the opened descriptor, not a pre-open path that can change.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        meta = os.fstat(fd)
        if not stat.S_ISREG(meta.st_mode) or not 0 < meta.st_size <= limit:
            raise ValueError("Expected a bounded regular file.")
        data = stream.read(limit + 1)
    if len(data) != meta.st_size:
        raise ValueError("Input changed while reading.")
    return data


def exchange(child, pieces, timeout):
    """Bound both directions, including an uncooperative or noisy child."""
    deadline = time.monotonic() + timeout
    output = bytearray()
    blocks = iter(memoryview(part) for part in pieces)
    pending = next(blocks)
    with selectors.DefaultSelector() as events:
        for pipe, mask in [
            (child.stdin, selectors.EVENT_WRITE),
            (child.stdout, selectors.EVENT_READ),
        ]:
            os.set_blocking(pipe.fileno(), False)
            events.register(pipe, mask)
        while events.get_map():
            wait = deadline - time.monotonic()
            if wait <= 0:
                raise TimeoutError
            for key, mask in events.select(wait):
                if mask == selectors.EVENT_WRITE:
                    n = os.write(key.fd, pending[:32768])
                    pending = pending[n:]
                    if not pending:
                        pending = next(blocks, None)
                    if pending is None:
                        events.unregister(child.stdin)
                        child.stdin.close()
                else:
                    chunk = os.read(key.fd, 65536)
                    if not chunk:
                        events.unregister(child.stdout)
                        continue
                    output.extend(chunk)
                    if len(output) > TOTAL:
                        raise ValueError("Oversized review.")
    if child.wait(timeout=max(0.1, deadline - time.monotonic())) != 0:
        raise ValueError("Review worker failed.")
    return output


def container(inputs):
    name = "chaos-review-" + secrets.token_hex(12)
    env = {
        k: os.environ[k] for k in ("HOME", "PATH", "XDG_RUNTIME_DIR") if k in os.environ
    }
    # Do not inherit a remote Docker target or forward keys into the worker.
    socket = Path(env.get("XDG_RUNTIME_DIR", "/var/run")) / "docker.sock"
    if not socket.is_socket():
        socket = Path("/var/run/docker.sock")
    if not socket.is_absolute() or not socket.is_socket():
        raise ValueError("A local Linux Docker socket is required.")
    docker = ["docker", "--host", "unix://" + str(socket)]
    cmd = docker + [
        "run",
        "--rm",
        "--pull=never",
        "--name",
        name,
        "--init",
        "-i",
        "--log-driver=none",
        "--network=none",
        "--read-only",
        "--user=65532:65532",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=2g",
        "--memory-swap=2g",
        "--cpus=2",
        "--pids-limit=96",
        "--ulimit",
        "fsize=110100480:110100480",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,nodev,size=180m,mode=1777",
        "anime-chaos-review:local",
    ]
    header = INPUT.pack(b"AC01", *map(len, inputs))
    with subprocess.Popen(
        cmd,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        bufsize=0,
    ) as child:
        try:
            return exchange(child, (header, *inputs), TIMEOUT)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
                subprocess.run(
                    docker + ["rm", "-f", name],
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=15,
                    check=False,
                )


def png(width, height, rgb):
    """Write raw RGB only, without accepting any container-supplied metadata."""

    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data))
        )

    step = 3 * width
    rows = b"".join(b"\0" + rgb[i : i + step] for i in range(0, len(rgb), step))
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(rows))
        + chunk(b"IEND", b"")
    )


def decode(data):
    if len(data) != TOTAL:
        raise ValueError("Truncated or oversized result.")
    magic, *values = METRICS.unpack_from(data)
    if magic != b"ACR1":
        raise ValueError("Invalid worker version.")
    scores = {}
    for name, overlap, distance in zip(VIEWS, values[::2], values[1::2], strict=True):
        if not (0 <= overlap <= 1 and 0 <= distance <= 1024):
            raise ValueError("Invalid score.")
        scores[name] = {"iou": overlap, "contour_px": distance}
    orbit = [entry["iou"] for key, entry in scores.items() if "/" in key]
    result = {
        "scores": scores,
        "drawing_loss": 1 - scores["drawing"]["iou"],
        "mean_orbit_iou": math.fsum(orbit) / len(orbit),
        "reference_yaw": 0,
    }
    files = {
        "fit.json": (json.dumps(result, indent=2, allow_nan=False) + "\n").encode()
    }
    offset = METRICS.size
    for name, (w, h) in IMAGES.items():
        end = offset + 3 * w * h
        files[name] = png(w, h, bytes(data[offset:end]))
        offset = end
    return files


def main(args):
    os.umask(0o077)
    if len(args) != 2 or os.geteuid() == 0:
        raise SystemExit(
            "Usage (non-root): tools/review/isolated.sh design.webp reconstruction.glb"
        )
    root = Path("aireport")
    if root.is_symlink():
        raise SystemExit("Refusing a symlinked output root.")
    root.mkdir(exist_ok=True)
    inputs = [read_file(p, n) for p, n in zip(args, LIMITS, strict=True)]
    files = decode(container(inputs))
    folder = Path(tempfile.mkdtemp(dir=root, prefix="review."))
    for name, data in files.items():
        with (folder / name).open("xb") as f:
            f.write(data)
    print("Review:", folder / "fit.json", "and", folder / "contours.png")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit(
            "Review failed. Check inputs, local image, resource limits and Docker availability."
        )
