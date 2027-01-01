"""Fit small pose-space joint offsets against stretch of the actual skinned edges.
Run after the motion audit. Reports coefficients, never rewrites the runtime.
"""

import argparse
import json
from pathlib import Path

import numpy as np
from scipy.optimize import minimize

from .audit import Skin, length, motion
from .geometry import SCALE


def local_frames(skin, data, matrices, indices, side, helper, driver, parent):
    # Work in the mirrored parent's frame, with dimensions in design pixels.
    keys = data["bones"]
    j = keys.index(side + helper)
    p = keys.index(side + parent)
    k = keys.index(side + driver)
    influence = np.sum(np.where(skin.joints == j, skin.w, 0), axis=1)
    a, b, rest = skin.edges()
    good = np.abs(influence[a] - influence[b]) > 0.0002
    a, b, rest = a[good], b[good], rest[good]
    verts, mapped = np.unique(np.r_[a, b], return_inverse=True)
    x, y = mapped.reshape(2, -1)
    weight = (influence[a] - influence[b]) / (rest * SCALE)
    basis = matrices[indices, p, :, :3].astype(float)
    sign = 1 if side == "left" else -1
    basis[:, :, 0] *= sign
    direction = np.einsum("fji,fj->fi", basis, sign * matrices[indices, k, :, 0])
    dx, dy, dz = direction.T
    design = np.stack([1 - dx, dy, dz, dy * dz, dy * dy, dz * dz], axis=1)
    # Remove the existing translation corrective, if any, so repeat runs fit
    # from the same neutral bind configuration.
    rest_inv = skin.read(skin.doc["skins"][0]["inverseBindMatrices"]).reshape(-1, 4, 4)
    center = -rest_inv[j, 3, :3]
    pose = matrices[indices]
    local = pose[:, j] - pose[:, p]
    current = (np.einsum("fij,j->fi", local[:, :, :3], center) + local[:, :, 3]) * SCALE
    delta = np.einsum("fji,fj->fi", basis, current)
    chunks = []
    for start, points in skin.transformed(pose, np.empty((len(indices), 0)), [], verts):
        step = slice(start, start + points.shape[1])
        edges = (points[x] - points[y]) / rest[:, None, None]
        chunks.append(
            np.einsum("efj,fji->fei", edges, basis[step])
            - delta[step, None, :] * weight[None, :, None]
        )
    return design, np.concatenate(chunks), weight[None, :, None]


def optimize(train, validation):
    def stats(values, collection, metrics=False):
        params = values.reshape(6, 3)
        loss = 0.0
        grad = np.zeros_like(params)
        ratios = []
        displacements = []
        for features, rest, influence in collection:
            offset = features @ params
            corrected = rest + offset[:, None, :] * influence
            r = length(corrected)
            d = r - 1
            if metrics:
                ratios.append(r.ravel())
                displacements.append(length(offset))
                continue
            # A high-order term keeps a few pinched or stretched edges from
            # disappearing in the average. The regularizer limits joint drift.
            energy = 1 + 3 * d**2 + 8 * d**6
            pinch = np.minimum(0, r - 0.45)
            loss += np.mean(d * d * energy + 820 * pinch**4) + 0.000075 * np.mean(
                offset * offset
            )
            derivative = (2 * d + 12 * d**3 + 64 * d**7 + 3280 * pinch**3) / np.maximum(
                1e-7, r
            )
            coeff = (
                np.einsum("ne,nej,e->nj", derivative, corrected, influence.ravel())
                / r.size
            )
            grad += features.T @ (coeff + 0.00015 * offset / offset.size)
        if not metrics:
            return loss + 0.000005 * (params * params).sum(), (
                grad + 0.00001 * params
            ).ravel()
        r = np.concatenate(ratios)
        return {
            "min": float(r.min()),
            "max": float(r.max()),
            "p99_error": float(np.percentile(abs(r - 1), 99)),
            "rms": float(np.sqrt(np.mean((r - 1) ** 2))),
            "max_offset_px": float(np.max(displacements)),
        }

    zero = np.zeros(18)
    result = minimize(
        stats,
        zero,
        method="L-BFGS-B",
        args=(train,),
        jac=True,
        bounds=[(-8, 8)] * 18,
        options={"maxiter": 55},
    )
    return {
        "uncorrected": stats(zero, validation, True),
        "fitted": stats(result.x, validation, True),
        "matrix": result.x.reshape(6, 3).round(5).tolist(),
    }


def main(folder):
    skin = Skin(folder / "aster.glb")
    data, _, matrices = motion(folder)
    audit = json.loads((folder / "audit.json").read_text())
    test = set(audit["contacts"].values())
    for clip in audit["clips"].values():
        test.update(
            clip[k]["sample"]
            for k in [
                "elbow-deg",
                "shoulder-deg",
                "stretch",
                "compression",
                "slew-deg-tick",
            ]
        )
    results = {}
    for helper, driver, parent in [
        ("Deltoid", "UpperArm", "Shoulder"),
        ("Elbow", "LowerArm", "UpperArm"),
    ]:
        sets = []
        for ids in [sorted(set(range(0, len(matrices), 19)) - test), sorted(test)]:
            sets.append(
                [
                    local_frames(
                        skin, data, matrices, ids, side, helper, driver, parent
                    )
                    for side in ["left", "right"]
                ]
            )
        results[helper] = optimize(*sets)
    (folder / "calibration.json").write_text(json.dumps(results, indent=2) + "\n")
    for helper, info in results.items():
        print(helper, info)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("folder", type=Path)
    main(cli.parse_args().folder)
