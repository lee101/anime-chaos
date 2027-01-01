"""Pose-matched silhouette test against the illustration and the earlier reconstruction.

Use the same normalized projection and contour metric as tools/aster_fit.py.
These are diagnostics, not a substitute for checking the surfaces in motion.
"""

import argparse
import io
import json
import struct
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import trimesh
from PIL import Image, ImageDraw, ImageFont

from tools.aster_fit import H, W, project, reference, score

from .audit import Skin


def normalize(mesh):
    if not 1 <= len(mesh.faces) <= 1000000 or not np.isfinite(mesh.vertices).all():
        raise ValueError("Expected 1 to 1,000,000 finite triangles")
    if mesh.extents[1] <= 1e-6:
        raise ValueError("Reconstruction has no vertical extent")
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    mesh.apply_scale((H - 1) / mesh.extents[1])
    mesh.apply_translation([0, (H - 1) / 2, 0])
    return mesh


def reconstruction_mesh(path):
    if not 20 <= path.stat().st_size <= 100 * 1024 * 1024:
        raise ValueError("Expected a self-contained GLB up to 100 MiB")
    blob = path.read_bytes()
    magic, version, size, n, tag = struct.unpack_from("<4sIII4s", blob)
    if (magic, version, size, tag) != (
        b"glTF",
        2,
        len(blob),
        b"JSON",
    ) or not 0 < n <= 16 * 1024 * 1024:
        raise ValueError("Invalid GLB 2.0 header")
    doc = json.loads(blob[20 : 20 + n])
    if any("uri" in part for key in ("buffers", "images") for part in doc.get(key, [])):
        raise ValueError("Pack images and buffers into the GLB before review")
    if any(a["count"] > 3000000 for a in doc.get("accessors", [])):
        raise ValueError("Oversized mesh accessor")
    return trimesh.load_scene(
        io.BytesIO(blob),
        file_type="glb",
        process=False,
        skip_materials=True,
        allow_remote=False,
    ).to_mesh()


def prepare(folder):
    with tempfile.TemporaryDirectory() as tmp:
        runner = Path(tmp) / "reference.cjs"
        subprocess.run(
            [
                "node_modules/.bin/esbuild",
                "tools/aster/reference.ts",
                "--bundle",
                "--format=cjs",
                "--platform=node",
                "--outfile=" + str(runner),
            ],
            check=True,
        )
        subprocess.run(["node", runner, folder], check=True)


def compare(folder, design, reconstruction, *, prepared=None, yaw=0):
    base = prepared or folder
    if not prepared:
        prepare(folder)
    sk = Skin(base / "aster.glb")
    mat = (
        np.fromfile(base / "reference.f32", "<f4")
        .reshape(1, -1, 4, 4)
        .transpose(0, 1, 3, 2)[:, :, :3, :]
    )
    xyz = next(sk.transformed(mat, np.empty((1, 0)), []))[1][:, 0]
    new = normalize(trimesh.Trimesh(xyz, sk.triangles, process=False))
    art = reference(design)
    masks = {}

    def view(mesh, yaw, pitch):
        transform = trimesh.transformations.euler_matrix(
            *np.deg2rad([pitch, yaw, 0]), axes="rxyz"
        )
        pivot = np.array([0, (H - 1) / 2, 0])
        transform[:3, 3] = pivot - transform[:3, :3] @ pivot
        return project(mesh.copy().apply_transform(transform))

    front = project(new)
    masks["drawing"] = (front, art)
    if reconstruction:
        mesh = reconstruction_mesh(reconstruction)
        old = normalize(
            mesh.apply_transform(
                trimesh.transformations.rotation_matrix(np.deg2rad(yaw), [0, 1, 0])
            )
        )
        masks["raw vs drawing"] = (project(old), art)
        for angle in range(0, 360, 45):
            for pitch in [0] if angle % 90 == 0 else [-9, 9]:
                masks[f"{angle}/{pitch}"] = (
                    view(new, angle, pitch),
                    view(old, angle, pitch),
                )
    scores = {k: score(a, b) for k, (a, b) in masks.items()}
    multi = [v["iou"] for k, v in scores.items() if "/" in k]
    result = {"scores": scores, "drawing_loss": 1 - scores["drawing"]["iou"]}
    if multi:
        result.update(mean_orbit_iou=float(np.mean(multi)), reference_yaw=yaw)
        print("Raw:", scores["raw vs drawing"], "12-view overlap:", np.mean(multi))
    (folder / "fit.json").write_text(
        json.dumps(result, indent=2, allow_nan=False) + "\n"
    )
    print("Drawing:", scores["drawing"])
    # Cream is shared area, amber is missing, violet is extra relative to
    # the drawing or reconstruction. Keep an uncropped 1:1 proof too.
    bg = (30, 27, 46)
    palette = np.array(
        [bg, (243, 159, 64), (140, 102, 240), (240, 232, 218)], dtype="uint8"
    )
    sheet = Image.new(
        "RGB",
        (W * min(len(masks), 7) // 2, (H // 2 + 38) * ((len(masks) + 6) // 7)),
        bg,
    )
    font = ImageFont.load_default(17)
    draw = ImageDraw.Draw(sheet)
    for i, (label, (a, b)) in enumerate(masks.items()):
        im = Image.fromarray(palette[2 * a + b])
        if not i:
            im.save(folder / "contour.png")
        x, y = i % 7 * (W // 2), i // 7 * (H // 2 + 38)
        sheet.paste(im.resize((W // 2, H // 2), Image.Resampling.LANCZOS), (x, y))
        draw.text(
            (x + 13, y + H // 2 + 5),
            f"{label}   {scores[label]['iou']:.3f}",
            font=font,
            fill="white",
        )
    sheet.save(folder / "contours.png")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--design", type=Path, default=Path("docs/aster/design.webp"))
    parser.add_argument(
        "--yaw",
        type=int,
        choices=[0, 90, 180, 270],
        default=0,
        help="Orient a reconstruction facing a different axis",
    )
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument(
        "--reconstruction", type=Path, default=Path("tools/blender/Aster-source.glb")
    )
    inputs.add_argument("--design-only", action="store_true")
    args = parser.parse_args()
    compare(
        args.folder,
        args.design,
        None if args.design_only else args.reconstruction,
        yaw=args.yaw,
    )
