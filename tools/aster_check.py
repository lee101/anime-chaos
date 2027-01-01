"""Measure an upright A-pose GLB against the raw reconstruction and the drawing."""

import argparse
import json
from pathlib import Path

import numpy as np
import trimesh
from aster_fit import H, project, reference, score


def normalized(path):
    scene = trimesh.load_scene(path, process=False)
    mesh = scene.to_mesh()
    if not np.isfinite(mesh.vertices).all() or mesh.extents[1] <= 0:
        raise ValueError("invalid model bounds")
    mesh.apply_translation(-mesh.bounds.mean(axis=0))
    mesh.apply_scale((H - 1) / mesh.extents[1])
    mesh.apply_translation([0, (H - 1) / 2, 0])
    return mesh


def orbit(mesh):
    for yaw in range(0, 360, 45):
        for pitch in [0] if yaw % 90 == 0 else [-9, 9]:
            view = mesh.copy()
            transform = trimesh.transformations.euler_matrix(
                *np.deg2rad([pitch, yaw, 0]), axes="rxyz"
            )
            pivot = np.array([0, (H - 1) / 2, 0])
            transform[:3, 3] = pivot - transform[:3, :3] @ pivot
            view.apply_transform(transform)
            yield f"{yaw}/{pitch}", project(view)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reconstruction", type=Path)
    parser.add_argument("candidate", type=Path)
    args = parser.parse_args()
    base, model = map(normalized, (args.reconstruction, args.candidate))
    art = reference(Path(__file__).resolve().parents[1] / "docs/aster/design.webp")
    metrics = {
        key: score(a, b)
        for (key, a), (_, b) in zip(orbit(base), orbit(model), strict=True)
    }
    print(
        json.dumps(
            {
                "art_front": score(project(model), art),
                "reconstruction": metrics,
                "mean_iou": np.mean([m["iou"] for m in metrics.values()]),
                "triangles": len(model.faces),
            },
            indent=2,
        )
    )
