"""Find diagonal stretch, shear and local fold-overs missed by edge-only checks."""

import argparse
import json
from pathlib import Path

import numpy as np
from scipy.sparse import csr_matrix

from .audit import Skin, length, motion
from .geometry import SCALE
from .provenance import verified

REGIONS = (
    "shoulder",
    "elbow",
    "wrist",
    "knuckle",
    "knee",
    "panel",
    "lining",
    "bodice",
    "collar",
)


def regions(skin, faces):
    center = skin.rest[faces].mean(axis=1) * [SCALE, -SCALE, SCALE] + [0, 1328, 0]
    part = skin.parts_by_vertex[faces[:, 0]]
    x, y = abs(center[:, 0]), center[:, 1]

    def both(key):
        return (part == "left" + key) | (part == "right" + key)

    def fingers():
        return np.logical_or.reduce(
            [both(k) for k in ("Index", "Middle", "Ring", "Little", "Thumb")]
        )

    return {
        "shoulder": both(" arm") & (x < 189),
        "elbow": both(" arm") & (x >= 189) & (x < 379),
        "wrist": (both(" arm") & (x >= 379)) | both(" glove"),
        "knuckle": fingers(),
        "knee": both(" thigh-high") & (y > 752) & (y < 1040),
        "panel": part == "Crimson pleats",
        "lining": (part == "Folded lining 0") | (part == "Folded lining 1"),
        "bodice": part == "Bodice",
        "collar": part == "Neck and clavicles",
    }


def dot(a, b):
    return np.einsum("...i,...i->...", a, b)


def frame(a, b, c):
    # R^-1 from a thin QR decomposition of the two rest-edge vectors.
    u, v = b - a, c - a
    altitude = length(np.cross(u, v))
    edge = length(u)
    base = np.maximum.reduce([edge, length(v), length(c - b)])
    inv = 1 / np.maximum(altitude, 1e-12)
    return (
        altitude / np.maximum(base, 1e-12),
        1 / np.maximum(edge, 1e-12),
        edge * inv,
        -dot(u, v) * inv / np.maximum(edge, 1e-12),
    )


def assess(folder, step=0, restrict=REGIONS):
    data, samples, matrices = motion(folder)
    report = verified(folder)
    ids = set(report["contacts"].values())
    for key in ["extrema", "afterImpact"]:
        ids.update(stat["sample"] for stat in report[key].values())
    if step:
        ids.update(range(0, len(samples), step))
    ids = sorted(ids)
    skin = Skin(folder / "aster.glb")
    faces = skin.triangles
    masks = regions(skin, faces)
    keep, *coeffs = frame(*(skin.rest[i].astype(float) for i in faces.T))
    selected = (keep >= 0.0006) & np.logical_or.reduce([masks[k] for k in restrict])
    groups = {key: np.nonzero(masks[key][selected])[0] for key in restrict}
    face_ids = np.nonzero(selected)[0]
    r11, r22, r12 = [c[selected, None, None].astype("f4") for c in coeffs]
    a, b, c = faces[selected].T
    # Compare the face to its normal transported by the three corners'
    # blended rotations. Reversal is a warning, not a self-intersection test.
    normal = np.cross(skin.rest[b] - skin.rest[a], skin.rest[c] - skin.rest[a])
    normal /= length(normal)[:, None]
    tri = faces[selected]
    indices = (3 * skin.joints[tri, :, None] + np.arange(3)).ravel()
    weights = skin.w[tri, :, None] * normal[:, None, None, :]
    row = np.broadcast_to(np.arange(len(tri))[:, None, None, None], weights.shape)
    transport = csr_matrix(
        (weights.ravel(), (row.ravel(), indices)), shape=(len(tri), skin.count * 3)
    )
    best = {key: {} for key in restrict}
    stats = {key: np.zeros(40001, dtype="i8") for key in restrict}
    n = len(data["channels"])
    for start, p in skin.transformed(
        matrices[ids], samples[ids, 1 : n + 1], data["channels"], batch_size=24
    ):
        frames = ids[start : start + p.shape[1]]
        u, v = p[b] - p[a], p[c] - p[a]
        a1, a2 = u * r11, v * r22 + u * r12
        trace = dot(a1, a1) + dot(a2, a2)
        cross = np.cross(a1, a2)
        area = length(cross)
        big = np.sqrt((trace + np.sqrt(np.maximum(trace**2 - 4 * area**2, 0))) * 0.5)
        small = area / np.maximum(big, 1e-9)
        rot = (
            matrices[frames, :, :, :3].transpose(1, 3, 0, 2).reshape(skin.count * 3, -1)
        )
        ref = (transport @ rot).reshape(len(tri), len(frames), 3)
        alignment = dot(cross, ref) / np.maximum(area * length(ref), 1e-10)
        for key, zone in groups.items():
            for metric, values, lower in [
                ("min", small, True),
                ("max", big, False),
                ("area_min", area, True),
                ("alignment", alignment, True),
            ]:
                vals = values[zone]
                i, f = np.unravel_index(
                    (vals.argmin if lower else vals.argmax)(), vals.shape
                )
                index = int(face_ids[zone[i]])
                value = float(vals[i, f])
                old = best[key].get(metric)
                if old and (old["value"] <= value if lower else old["value"] >= value):
                    continue
                s = frames[f]
                item = data["frames"][s]
                best[key][metric] = {
                    "value": value,
                    "sample": s,
                    "clip": item["name"],
                    "tick": item["tick"],
                    "triangle": index,
                    "part": str(skin.parts_by_vertex[faces[index, 0]]),
                    "center": p[faces[index], f].mean(axis=0).tolist(),
                }
            errors = np.maximum(1 - small[zone], big[zone] - 1)
            bins = np.clip(np.rint(10000 * errors), 0, 40000).astype("i4")
            stats[key] += np.bincount(bins.ravel(), minlength=len(stats[key]))
    for key, item in best.items():
        v = [item[k]["value"] for k in ["min", "max", "area_min"]]
        totals = stats[key].cumsum()
        p99 = float(np.searchsorted(totals, 0.99 * totals[-1])) / 10000
        item["p99"] = p99
        hit = item["min"]
        print(
            f"{key:10} min {v[0]:.3f} max {v[1]:.3f} area {v[2]:.3f}  cos {item['alignment']['value']:.3f}  p99 {p99:.3f}   {hit['clip']} {hit['tick']}"
        )
    (folder / "strain.json").write_text(
        json.dumps(
            {
                "take": report["take"],
                "samples": len(ids),
                "frames": ids,
                "regions": best,
            },
            indent=2,
        )
        + "\n"
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("folder", type=Path)
    cli.add_argument("--every", type=int, default=0)
    cli.add_argument("--regions", nargs="+", choices=REGIONS, default=REGIONS)
    args = cli.parse_args()
    if args.every < 0:
        cli.error("--every cannot be negative")
    assess(args.folder, args.every, args.regions)
