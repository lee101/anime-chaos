"""Write portable, in-place glTF animation clips from the game sampler."""

import argparse
import itertools
import json
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation

from .audit import Skin
from .export import GLB
from .provenance import verified


def clips(folder):
    verified(folder)
    skin = Skin(folder / "aster.glb")
    pack = GLB()
    pack.doc = doc = skin.doc
    pack.binary = bytearray(skin.raw)
    data = json.loads((folder / "motion.json").read_text())
    frames = data["frames"]
    names = data["bones"]
    channels = data["channels"]
    samples = np.fromfile(folder / "motion.f32", "<f4").reshape(len(frames), -1)
    if not np.isfinite(samples).all():
        raise ValueError("Non-finite motion sample")
    indices = doc["skins"][0]["joints"]
    if [doc["nodes"][i]["name"] for i in indices] != names:
        raise ValueError("Resample the current rig before exporting clips")
    # This is a PBR GLB, not a VRM. Do not apply live constraints, gaze or
    # springs a second time in a player that also understands VRM.
    metadata = doc.pop("extensions")["VRMC_vrm"]["meta"]
    doc.pop("extensionsUsed")
    doc["asset"].update(
        copyright="Aster by Anime Chaos",
        extras={"vrmLicenseAndAttribution": metadata},
    )
    for material in doc["materials"]:
        material.pop("extensions", None)
    for node in doc["nodes"]:
        node.pop("extensions", None)

    mesh = next(i for i, n in enumerate(doc["nodes"]) if "mesh" in n)
    targets = doc["meshes"][0]["extras"]["targetNames"]
    expressions = np.zeros((len(frames), len(targets)), dtype="<f4")
    for i, c in enumerate(channels):
        expressions[:, targets.index(c)] = samples[:, 1 + i]
    a = 1 + len(channels)
    b = a + 4 * len(indices)
    c = b + 3 * len(indices)
    rotations = samples[:, a:b].reshape(len(samples), -1, 4).copy()
    scales = samples[:, b:c].reshape(len(samples), -1, 3)
    slides = samples[:, c + 2 :].reshape(len(samples), -1, 3)
    locations = {names.index(k): slides[:, i] for i, k in enumerate(data["slides"])}
    hip = names.index("hips")
    locations[hip] = samples[:, [c, 0, c + 1]]
    for i, offsets in locations.items():
        locations[i] = offsets + np.array(doc["nodes"][indices[i]]["translation"])
    spin = Rotation.from_euler("y", [[f["sweep"]] for f in frames])
    locations[hip] = spin.apply(locations[hip])
    rotations[:, hip] = (spin * Rotation.from_quat(rotations[:, hip])).as_quat()

    # Retain sample timing exactly. Most channels are constant or at rest
    # for any particular clip; they need only one key or no track at all.
    doc["animations"] = []
    cuts = [i for i, f in enumerate(frames) if f["tick"] == 0] + [len(frames)]
    clocks = {}

    def times(n):
        if n not in clocks:
            x = (np.arange(n) * data["step"]).astype("<f4")[:, None]
            clocks[n] = pack.accessor(x, bounds=True)
        return clocks[n]

    def track(clip, node, path, values):
        if np.all(values == values[0]):
            default = doc["nodes"][node].get(
                path,
                {
                    "rotation": [0, 0, 0, 1],
                    "scale": [1, 1, 1],
                    "weights": 0,
                }.get(path),
            )
            if np.allclose(values[0], default, rtol=0, atol=1e-7):
                return
            values = values[:1]
        if path == "rotation":
            values = values.astype(float)
            values /= np.linalg.norm(values, axis=1, keepdims=True)
            adjacent = np.sum(values[1:] * values[:-1], axis=1)
            values[1:] *= np.cumprod(np.where(adjacent < 0, -1, 1))[:, None]
        output = values.reshape(-1, 1) if path == "weights" else values
        sampler = {
            "input": times(len(values)),
            "output": pack.accessor(output.astype("<f4")),
            "interpolation": "LINEAR",
        }
        i = len(clip["samplers"])
        clip["samplers"].append(sampler)
        clip["channels"].append({"sampler": i, "target": {"node": node, "path": path}})

    for start, end in itertools.pairwise(cuts):
        source = frames[start]
        clip = {
            "name": source["name"],
            "channels": [],
            "samplers": [],
            "extras": {"fps": round(1 / data["step"]), "ticks": end - start},
        }
        if "contact" in source:
            clip["extras"]["contactTick"] = source["contact"]
        for i, node in enumerate(indices):
            track(clip, node, "rotation", rotations[start:end, i])
            track(clip, node, "scale", scales[start:end, i])
            if i in locations:
                track(clip, node, "translation", locations[i][start:end])
        track(clip, mesh, "weights", expressions[start:end])
        doc["animations"].append(clip)
    return pack


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    args = parser.parse_args()
    bundle = clips(args.folder)
    path = args.folder / "Aster-Performance.glb"
    bundle.write(path)
    print(
        f"{path}: {len(bundle.doc['animations'])} clips, {path.stat().st_size / 1e6:.1f} MB"
    )
