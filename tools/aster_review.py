"""Review a completed turntable in aireport; never publish a candidate automatically."""

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import trimesh
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
PROMPT = """Use only view_file on baseline.jpg, candidate.jpg, front.png and design.webp.
No shell commands, no file edits. As a AAA stylized game character art director compare
the two 8-angle renders against the original adult concept. front.png is the candidate.
Which version should be kept? Is it AAA? Flag any regressions, proportions, seams,
materials and profile issues and rank the next 3 concrete fixes. Do not infer motion
or rig quality from stills. Under 300 words."""


def review(folder, judge):
    if not folder.is_relative_to(ROOT / "aireport"):
        raise ValueError("Use a run directory inside aireport")
    count = json.loads((folder / "timing.json").read_text())["frames"]
    if count < 8 or count % 8:
        raise ValueError("Need an orbit with a multiple of eight frames")
    candidate = folder / "Aster.glb"
    scene = trimesh.load_scene(candidate, process=False)
    for name, mesh in scene.geometry.items():
        if not np.isfinite(mesh.vertices).all() or not len(mesh.faces):
            raise ValueError(f"Invalid mesh {name}")
        if name.startswith(("L ", "R ")):
            sign = 1 if name.startswith("L ") else -1
            if not mesh.is_volume or (mesh.vertices[:, 0] * sign <= 0).any():
                raise ValueError(
                    f"Open volume or crossed centerline in bind pose: {name}"
                )
    sheet = Image.new("RGB", (1600, 1200))
    for i in range(count):
        with Image.open(folder / f"{i:04}.png") as frame:
            if frame.size != (720, 1080):
                raise ValueError(f"Unexpected dimensions: {frame.size}")
            if i % (count // 8):
                frame.verify()
                continue
            slot = i // (count // 8)
            sheet.paste(
                frame.resize((400, 600), Image.Resampling.LANCZOS),
                (400 * (slot % 4), 600 * (slot // 4)),
            )
    sheet.save(folder / "candidate.jpg", quality=95)
    shutil.copyfile(folder / "0000.png", folder / "front.png")
    shutil.copyfile(ROOT / "docs/aster/design.webp", folder / "design.webp")
    shutil.copyfile(ROOT / "docs/aster/angles.jpg", folder / "baseline.jpg")
    metrics = subprocess.check_output(
        [
            sys.executable,
            ROOT / "tools/aster_check.py",
            ROOT / "tools/blender/Aster-source.glb",
            candidate,
        ],
        text=True,
    )
    result = json.loads(metrics)
    (folder / "audit.json").write_text(metrics)
    print("Front:", result["art_front"], "orbit IoU:", result["mean_iou"])
    if judge:
        agy = shutil.which("agy") or Path.home() / ".local/bin/agy"
        review_path = folder / "helium-medium.md"
        if review_path.exists():
            raise FileExistsError(review_path)
        response = subprocess.run(
            [
                agy,
                "--no-server",
                "--model",
                "gemini-helium-medium",
                "--mode",
                "plan",
                "--print-timeout",
                "160s",
                "-p",
                PROMPT,
            ],
            cwd=folder,
            check=True,
            text=True,
            stdout=subprocess.PIPE,
            timeout=190,
        )
        if not response.stdout.strip():
            raise RuntimeError("No review returned")
        review_path.write_text(response.stdout)
        print(response.stdout)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--judge", action="store_true")
    args = parser.parse_args()
    review(args.folder.resolve(), args.judge)
