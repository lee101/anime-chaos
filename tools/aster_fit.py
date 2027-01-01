"""Fit a static, upright reconstruction to the Aster concept (not a skinned VRM)."""

import argparse
import json
from pathlib import Path

import cv2
import numpy as np
import trimesh
from PIL import Image
from scipy.interpolate import PchipInterpolator
from scipy.optimize import least_squares

H, W = 768, 512


def reference(path):
    with Image.open(path, formats=["PNG", "JPEG", "WEBP"]) as image:
        if image.width * image.height > 16000000:
            raise ValueError("Limit the design image to 16 megapixels")
        rgba = image.convert("RGBA")
        matte = Image.new("RGBA", image.size, "white")
        rgb = np.asarray(Image.alpha_composite(matte, rgba).convert("RGB"))
    mask = np.min(rgb, axis=2) < 224
    _n, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype("uint8"))
    if _n < 2:
        raise ValueError("No figure detected; use a white or transparent background")
    main = labels == (1 + stats[1:, 4].argmax())
    y, x = np.where(main)
    if np.ptp(y) < 16 or main.mean() > 0.9:
        raise ValueError("Expected one full-body figure on a white or transparent background")
    scale = (H - 1) / np.ptp(y)
    mat = np.array(
        [
            [scale, 0, W / 2 - scale * (x.min() + x.max()) / 2],
            [0, scale, -scale * y.min()],
        ]
    )
    return cv2.warpAffine(main.astype("uint8"), mat, (W, H))


def project(mesh):
    x, y, _z = mesh.vertices.T
    xy = np.column_stack((x + W / 2, H - 1 - y))
    tris = np.rint(xy[mesh.faces]).astype("int32")
    mask = np.zeros((H, W), "uint8")
    for tri in tris:
        cv2.fillConvexPoly(mask, tri, 1)
    return mask


def score(a, b):
    def edge(m):
        return m - cv2.erode(m, np.ones((3, 3), "uint8"))

    def distance(m, e):
        d = cv2.distanceTransform(1 - m, cv2.DIST_L2, 5)
        return float(d[e > 0].mean())

    u, v = edge(a), edge(b)
    return {
        "iou": float((a & b).sum() / (a | b).sum()),
        "contour_px": (distance(u, v) + distance(v, u)) / 2,
    }


def fit(mesh, target, folder):
    # Bounded, smooth horizontal warp by height. No changes to depth or limb lengths.
    raw = project(mesh)
    knots = np.linspace(0, H - 1, 17)
    rows = np.arange(H)
    valid = (target.sum(1) > 8) & (raw.sum(1) > 8)

    def span(mask):
        return np.array([mask.argmax(1), W - 1 - mask[:, ::-1].argmax(1)]) - W / 2

    original, goal = span(raw), span(target)

    def residual(p):
        s, t = PchipInterpolator(knots, p.reshape(2, -1), axis=1)(rows)
        err = (original * (1 + s / 100) + t - goal)[:, valid]
        return np.r_[err.flatten(), 5 * p, 12 * np.diff(p.reshape(2, -1), 2).flatten()]

    report = {"baseline": score(raw, target)}
    verts = mesh.vertices.copy()
    best = verts.copy()
    champion = report["baseline"]
    for limit in (3, 6, 9):
        result = least_squares(
            residual,
            np.zeros(2 * len(knots)),
            bounds=(-limit, limit),
            loss="soft_l1",
            f_scale=4,
        )
        s, t = PchipInterpolator(knots, result.x.reshape(2, -1), axis=1)(
            H - 1 - verts[:, 1]
        )
        mesh.vertices[:, 0] = verts[:, 0] * (1 + s / 100) + t
        mask = project(mesh)
        current = score(mask, target)
        report[str(limit)] = current
        if (
            current["iou"] > champion["iou"]
            and current["contour_px"] < champion["contour_px"]
        ):
            best, champion = mesh.vertices.copy(), current
    mesh.vertices = best
    report["selected"] = champion
    cv2.imwrite(
        str(folder / "fit.png"), np.stack([target, project(mesh), raw], axis=-1) * 255
    )
    (folder / "fit.json").write_text(json.dumps(report, indent=2))
    print(report)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--yaw", type=float, default=0)
    args = parser.parse_args()
    mesh = trimesh.load_scene(args.input, process=False).to_mesh()
    mesh.apply_transform(
        trimesh.transformations.rotation_matrix(np.deg2rad(args.yaw), [0, 1, 0])
    )
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    mesh.apply_scale((H - 1) / mesh.extents[1])
    mesh.apply_translation([0, (H - 1) / 2, 0])
    art = Path(__file__).resolve().parents[1] / "docs/aster/design.webp"
    fit(mesh, reference(art), args.output.parent)
    mesh.apply_scale(1.82 / (H - 1))
    mesh.export(args.output)
