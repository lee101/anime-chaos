"""Check that Blender proofs represent the WebGPU avatar, including skin and facial deltas.

Blender: -b --factory-startup --python-exit-code 1 -P tools/aster/compare.py -- FOLDER
Python: python -m tools.aster.compare FOLDER
"""

import json
import sys
from pathlib import Path

import numpy as np


def export(folder):
    import bpy

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from poses import Animation, review_samples
    from provenance import verified
    from studio import setup

    _scene, rig, mesh = setup(folder)
    animation = Animation(folder, rig, mesh)
    report = verified(folder)

    def vertices(evaluated):
        coords = np.empty(len(evaluated.data.vertices) * 3, dtype=np.float32)
        evaluated.data.vertices.foreach_get("co", coords)
        p = coords.reshape(-1, 3)
        m = np.array(evaluated.matrix_world)
        p = np.einsum("ij,nj->ni", m[:3, :3], p) + m[:3, 3]
        if not np.isfinite(p).all():
            raise ValueError("Non-finite vertices in Blender")
        return (p[:, [0, 2, 1]] * [1, 1, -1]).astype("<f4")

    posed = {"bind": vertices(mesh)}
    for sample in sorted(review_samples(report)):
        animation.pose(sample)
        bpy.context.view_layer.update()
        evaluated = mesh.evaluated_get(bpy.context.evaluated_depsgraph_get())
        posed[str(sample)] = vertices(evaluated)
    np.savez(folder / "blender-skin.npz", take=report["take"], **posed)


def compare(folder):
    from scipy.spatial import cKDTree

    from .audit import Skin, length, motion
    from .provenance import verified

    skin = Skin(folder / "aster.glb")
    data, controls, matrices = motion(folder)
    results = np.load(folder / "blender-skin.npz")
    report = verified(folder)
    if str(results["take"]) != report["take"]:
        raise ValueError("Re-export the current Blender samples")
    ids = [int(k) for k in results.files if k not in ("bind", "take")]

    # glTF importers may permute vertices or split a shared UV seam. Use a
    # bidirectional nearest-point check on the actual evaluated positions.
    def deviation(runtime, blender):
        if runtime.shape == blender.shape and length(runtime - blender).max() < 1e-5:
            return length(runtime - blender)
        return np.maximum(
            cKDTree(blender).query(runtime)[0].max(),
            cKDTree(runtime).query(blender)[0].max(),
        )

    scores = {"bind": float(deviation(skin.rest, results["bind"]).max() * 1000)}
    for start, points in skin.transformed(
        matrices[ids], controls[ids, 1 : 1 + len(data["channels"])], data["channels"]
    ):
        for local, key in enumerate(ids[start : start + points.shape[1]]):
            scores[str(key)] = float(
                deviation(points[:, local], results[str(key)]).max() * 1000
            )
    (folder / "blender-delta.json").write_text(
        json.dumps({"take": report["take"], "deviation_mm": scores}, indent=1) + "\n"
    )
    print(
        len(ids),
        "extremes compared; maximum point deviation in mm:",
        max(scores.values()),
    )
    if max(scores.values()) > 0.1:
        raise ValueError("Proof does not match the rendered skin within 0.1mm")


if __name__ == "__main__":
    if "--" in sys.argv:
        export(Path(sys.argv[-1]).resolve())
    else:
        compare(Path(sys.argv[-1]).resolve())
