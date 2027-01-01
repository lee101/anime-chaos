"""Fixed entrypoint for the uncredentialed, offline silhouette review."""

import contextlib
import json
import os
import signal
import sys
import tempfile
from pathlib import Path

from PIL import Image

from tools.aster.fit import compare

from .bridge import IMAGES, INPUT, LIMITS, METRICS, VIEWS


def process(src, dst, folder, pose):
    magic, *sizes = INPUT.unpack(src.read(INPUT.size))
    if magic != b"AC01" or any(
        not 0 < n <= limit for n, limit in zip(sizes, LIMITS, strict=True)
    ):
        raise ValueError("Invalid input envelope.")
    for name, size in zip(["design", "mesh"], sizes, strict=True):
        data = src.read(size)
        if len(data) != size:
            raise ValueError("Truncated input.")
        (folder / name).write_bytes(data)
        del data
    if src.read(1):
        raise ValueError("Trailing data.")
    with contextlib.redirect_stdout(sys.stderr):
        compare(folder, folder / "design", folder / "mesh", prepared=pose)
    scores = json.loads((folder / "fit.json").read_text())["scores"]
    dst.write(
        METRICS.pack(
            b"ACR1",
            *(scores[key][field] for key in VIEWS for field in ["iou", "contour_px"]),
        )
    )
    for name, dimensions in IMAGES.items():
        with Image.open(folder / name, formats=["PNG"]) as im:
            if im.size != dimensions or im.mode != "RGB":
                raise ValueError("Invalid proof size.")
            dst.write(im.tobytes())


def review():
    if os.geteuid() == 0 or any(name.endswith("_API_KEY") for name in os.environ):
        raise SystemExit("Do not run the review as root or with provider keys.")
    if {p.name for p in Path("/sys/class/net").iterdir()} - {"lo"}:
        raise SystemExit("This worker requires --network none.")
    os.umask(0o077)
    signal.alarm(165)
    with tempfile.TemporaryDirectory(dir="/tmp") as folder:
        process(sys.stdin.buffer, sys.stdout.buffer, Path(folder), Path("/pose"))


if __name__ == "__main__":
    review()
