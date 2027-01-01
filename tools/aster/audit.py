"""Measure actual skinned vertices, not just end-effector keys: python -m tools.aster.audit DIR."""

import argparse
import json
import struct
import subprocess
from pathlib import Path

import numpy as np
from scipy.sparse import csr_matrix

from .geometry import SCALE
from .provenance import take


def length(v):
    return np.sqrt(np.einsum("...i,...i->...", v, v))


class Skin:
    """Reader for the atelier's tightly packed, single-primitive GLB."""

    def __init__(self, path):
        data = path.read_bytes()
        size = struct.unpack_from("<I", data, 12)[0]
        doc = self.doc = json.loads(data[20 : 20 + size])
        self.raw = memoryview(data)[28 + size :]
        mesh = doc["meshes"][0]
        self.names = np.array([name for name, _, _ in mesh["extras"]["parts"]])
        self.parts = {name: [] for name in self.names}
        self.parts_by_vertex = []
        for i, (name, first, count) in enumerate(mesh["extras"]["parts"]):
            self.parts[name].extend(range(first, first + count))
            self.parts_by_vertex.extend([i] * count)
        self.parts_by_vertex = self.names[self.parts_by_vertex]
        self.parts = {key: np.array(part) for key, part in self.parts.items()}
        prim = mesh["primitives"][0]
        self.triangles = self.read(prim["indices"]).reshape(-1, 3)
        attr = prim["attributes"]
        self.rest = self.read(attr["POSITION"])
        self.joints = self.read(attr["JOINTS_0"]).astype(np.int32)
        self.w = self.read(attr["WEIGHTS_0"])
        self.cloth = self.read(attr["_ASTER"])[:, 3] - 2
        self.count = len(doc["skins"][0]["joints"])
        self.index = np.arange(len(self.rest))
        self.morphs = {
            name: self.read(target["POSITION"])
            for name, target in zip(
                mesh["extras"]["targetNames"], prim["targets"], strict=True
            )
        }
        if not np.allclose(self.w.sum(axis=-1), 1, atol=2e-6):
            raise ValueError("Skin weight partition failed")
        self.operator = self.skin_operator(self.rest)

    def view(self, index, dtype):
        v = self.doc["bufferViews"][index]
        return np.frombuffer(
            self.raw[v["byteOffset"] : v["byteOffset"] + v["byteLength"]], dtype=dtype
        )

    def read(self, index):
        a = self.doc["accessors"][index]
        dtype = {5126: "<f4", 5125: "<u4", 5123: "<u2"}[a["componentType"]]
        if "sparse" in a:
            entries = a["sparse"]
            ids = self.view(entries["indices"]["bufferView"], "<u4")
            result = np.zeros((a["count"], 3), dtype=dtype)
            result[ids] = self.view(entries["values"]["bufferView"], dtype).reshape(
                -1, 3
            )
            return result
        return self.view(a["bufferView"], dtype).reshape(a["count"], -1)

    def skin_operator(self, vertices, delta=False):
        # Factor the constant four influences out of the per-frame evaluation.
        xyz = np.column_stack(
            [vertices, np.full(len(vertices), 0 if delta else 1, np.float32)]
        )
        val = xyz[:, None, :] * self.w[:, :, None]
        rows = np.broadcast_to(self.index[:, None, None], val.shape)
        cols = 4 * self.joints[:, :, None] + np.arange(4)
        nonzero = val != 0
        return csr_matrix(
            (val[nonzero], (rows[nonzero], cols[nonzero])),
            shape=(len(vertices), 4 * self.count),
        )

    def edges(self):
        faces = self.triangles
        pairs = np.vstack([faces[:, (0, 1)], faces[:, (1, 2)], faces[:, (2, 0)]])
        a, b = np.unique(np.sort(pairs, axis=1), axis=0).T
        d = length(self.rest[a] - self.rest[b])
        rigid = (
            (self.joints[a, 0] == self.joints[b, 0])
            & (self.w[a, 0] == 1)
            & (self.w[b, 0] == 1)
        )
        expressive = np.zeros(len(self.rest), bool)
        for shape in self.morphs.values():
            expressive |= (shape != 0).any(axis=1)
        # Lips and eyelids are intentionally compressed by expression shapes.
        keep = (d >= 0.0015) & ~rigid & ~(expressive[a] | expressive[b])
        return a[keep], b[keep], d[keep]

    def select(self, *groups):
        return np.concatenate(
            [idx for name, idx in self.parts.items() if name.startswith(groups)]
        )

    def transformed(self, matrices, controls, channels, selection=None, batch_size=32):
        operator = self.operator if selection is None else self.operator[selection]
        shapes = []
        for i, channel in enumerate(channels):
            op = self.skin_operator(self.morphs[channel], delta=True)
            op = op if selection is None else op[selection]
            rows = np.flatnonzero(np.diff(op.indptr))
            if len(rows):
                shapes.append((i, rows, op[rows]))
        for start in range(0, len(matrices), batch_size):
            batch = matrices[start : start + batch_size]
            n = len(batch)
            data = batch.transpose(1, 3, 0, 2).reshape(self.count * 4, n * 3)
            points = (operator @ data).reshape(-1, n, 3)
            for i, rows, op in shapes:
                w = controls[start : start + n, i]
                if w.any():
                    points[rows] += (op @ data).reshape(-1, n, 3) * w[None, :, None]
            if not np.isfinite(points).all():
                raise ValueError("Non-finite mesh")
            yield start, points


def sample(folder):
    subprocess.run(
        [
            "node_modules/.bin/esbuild",
            "tools/aster/sample.ts",
            "--bundle",
            "--platform=node",
            "--format=cjs",
            "--outfile=" + str(folder / "sample.cjs"),
        ],
        check=True,
    )
    subprocess.run(["node", folder / "sample.cjs", folder], check=True)


def motion(folder):
    data = json.loads((folder / "motion.json").read_text())
    n = len(data["frames"])
    count = len(data["bones"])
    samples = np.fromfile(folder / "motion.f32", "<f4").reshape(n, -1)
    matrices = (
        np.fromfile(folder / "skin.f32", "<f4")
        .reshape(n, count, 4, 4)
        .transpose(0, 1, 3, 2)[:, :, :3, :]
    )
    return data, samples, matrices


def measure(folder, skin):
    data, samples, matrices = motion(folder)
    frames = data["frames"]
    keys = data["bones"]
    channels = data["channels"]
    clip = np.array([frame["name"] for frame in frames])
    ticks = np.array([frame["tick"] for frame in frames])
    contacts = np.array([frame.get("contact", -1) for frame in frames])
    face = samples[:, 1 : 1 + len(channels)]
    metrics = {}
    notes = {}
    pose = samples[:, 1 + len(channels) : 1 + len(channels) + 4 * len(keys)].reshape(
        len(samples), -1, 4
    )

    def excursion(key, names):
        i = [keys.index(name) for name in names]
        angles = np.degrees(
            2 * np.arctan2(length(pose[:, i, :3]), np.abs(pose[:, i, 3]))
        )
        metrics[key] = angles.max(axis=1)
        notes[key] = [names[j] for j in angles.argmax(axis=1)]

    excursion("support-deg", ["BustL0", "BustR0"])
    for name, bone in [
        ("elbow", "LowerArm"),
        ("knee", "LowerLeg"),
        ("shoulder", "UpperArm"),
        ("hip", "UpperLeg"),
        ("clavicle", "Shoulder"),
        ("wrist", "Hand"),
        ("ankle", "Foot"),
        ("pendant", "Earring0"),
        ("fringe", "Fringe0"),
    ]:
        if "left" + bone in keys:
            excursion(name + "-deg", [s + bone for s in ("left", "right")])
    dots = np.abs((pose[1:] * pose[:-1]).sum(axis=-1))
    slew = np.degrees(2 * np.arccos(np.minimum(dots, 1)))
    slew[clip[1:] != clip[:-1]] = 0
    metrics["slew-deg-tick"] = np.r_[0, slew.max(axis=1)]
    notes["slew-deg-tick"] = [""] + [keys[i] for i in np.argmax(slew, axis=1)]
    metrics["blink"] = face[:, channels.index("blink")]
    if "leftBicep" in keys:
        scales = samples[
            :, 1 + len(channels) + 4 * len(keys) : 1 + len(channels) + 7 * len(keys)
        ].reshape(len(samples), -1, 3)
        muscles = [k for k in keys if k.endswith(("Bicep", "Calf", "Quad"))]
        loads = scales[:, [keys.index(k) for k in muscles]].max(axis=2)
        metrics["flex-pct"] = (loads.max(axis=1) - 1) * 100
        notes["flex-pct"] = [muscles[i] for i in loads.argmax(axis=1)]
    a, b, d = skin.edges()
    metrics["stretch"] = np.zeros(len(samples))
    metrics["compression"] = np.zeros(len(samples))
    notes["stretch"] = []
    notes["compression"] = []
    _, group, origin = np.unique(
        skin.rest.round(6), axis=0, return_inverse=True, return_index=True
    )
    twin = group[origin.ravel()]
    sel = np.where(twin != skin.index)[0]
    metrics["seam-mm"] = np.zeros(len(samples))
    notes["seam-mm"] = []
    for name in [
        "left-reach-mm",
        "right-reach-mm",
        "knee-mm",
        "lift-mm",
        "sole-error-mm",
        "pony-mm",
        "hem-mm",
        "hair-speed",
        "hip-mm",
    ]:
        metrics[name] = np.zeros(len(samples))
    metrics["hip-mm"] = 1000 * np.abs(samples[:, 0])
    locks = skin.select("Pony lock")
    hem = skin.parts["Crimson pleats"]
    hem = hem[skin.cloth[hem] > 0.99]
    pony_tip = locks[np.argmin(skin.rest[locks, 1])]
    tip = np.zeros((len(samples), 3))
    feet = np.empty((2, len(samples), 3))
    knees = np.empty((2, len(samples)))
    floor = np.empty((2, len(samples)))
    for start, points in skin.transformed(matrices, face, channels):
        n = points.shape[1]
        chunk = slice(start, start + n)

        def relative(ids, anchor, chunk=chunk, points=points):
            ref = matrices[chunk, keys.index(anchor)]
            target = (
                np.einsum("tij,kj->kti", ref[:, :, :3], skin.rest[ids])
                + ref[None, :, :, 3]
            )
            return 1000 * length(points[ids] - target).max(axis=0)

        ratios = length(points[a] - points[b]) / d[:, None]
        for metric, idx in [
            ("stretch", np.argmax(ratios, axis=0)),
            ("compression", np.argmin(ratios, axis=0)),
        ]:
            metrics[metric][chunk] = ratios[idx, np.arange(n)]
            notes[metric].extend(skin.parts_by_vertex[a[idx]].tolist())
        seams = 1000 * length(points[sel] - points[twin[sel]])
        metrics["seam-mm"][chunk] = seams.max(axis=0)
        notes["seam-mm"].extend(
            skin.parts_by_vertex[sel[np.argmax(seams, axis=0)]].tolist()
        )
        metrics["pony-mm"][chunk] = relative(locks, "head")
        metrics["hem-mm"][chunk] = relative(hem, "hips")
        tip[chunk] = points[pony_tip]
        floors = []
        for j, side in enumerate(["left", "right"]):
            hand = skin.select(side + "Index", side + "Middle", side + " glove")
            metrics[side + "-reach-mm"][chunk] = 1000 * points[hand, :, 2].max(axis=0)
            knee = skin.parts[side + " thigh-high"]
            knee = knee[np.abs(skin.rest[knee, 1] - (1328 - 883) / SCALE) < 0.025]
            knees[j, chunk] = 1000 * points[knee, :, 1].mean(axis=0)
            stocking = skin.parts[side + " thigh-high"]
            floor[j, chunk] = 1000 * points[stocking, :, 1].min(axis=0)
            sole = skin.select(
                side + " sole", side + " ferrule", side + " pump", side + " heel"
            )
            floors.append(1000 * points[sole, :, 1].min(axis=0))
            feet[j, chunk] = points[skin.parts[side + " ferrule"]].mean(axis=0)
            feet[j, chunk, 1] = floors[-1] / 1000
        metrics["sole-error-mm"][chunk] = np.abs(np.minimum(*floors))
        metrics["lift-mm"][chunk] = np.maximum(*floors)
    metrics["knee-mm"] = knees.max(axis=0)
    notes["knee-mm"] = [
        "leftLowerLeg" if idx == 0 else "rightLowerLeg" for idx in knees.argmax(axis=0)
    ]
    # Keep the knee contact independently testable. A planted toe alone
    # does not catch floating or sunken knees during the held defeat pose.
    settled = (clip == "defeat") & (ticks >= 70)
    metrics["kneel-error-mm"] = np.where(settled, abs(floor).max(axis=0), 0)
    metrics["shin-penetration-mm"] = np.maximum(0, -floor.min(axis=0))
    metrics["hair-speed"][1:] = np.where(
        clip[1:] == clip[:-1], length(np.diff(tip, axis=0)) / data["step"], 0
    )
    # Measure glide of a loaded heel, in avatar mm/tick. Exclude the changing
    # root speed during braking and deliberate footwork during attacks.
    travel = np.array(
        [
            [
                frame.get("travel", {}).get("lateral", 0),
                frame.get("travel", {}).get("forward", 1),
            ]
            for frame in frames
        ]
    )
    displacement = (
        travel
        * np.array([frame["speed"] for frame in frames])[:, None]
        * data["step"]
        / 34
    )
    drift = length(np.diff(feet[:, :, [0, 2]], axis=1) + displacement[None, 1:])
    steady = np.isin(clip[1:], ["walk", "sprint", "backstep", "strafe", "turn"]) & (
        clip[1:] == clip[:-1]
    )
    support = (feet[:, 1:, 1] < 0.0001) & (feet[:, :-1, 1] < 0.0001) & steady[None, :]
    metrics["heel-drift-mm"] = np.r_[0, 1000 * np.where(support, drift, 0).max(axis=0)]

    def peak(key, mask=None):
        if mask is None:
            mask = np.ones(len(samples), bool)
        ids = np.where(mask)[0]
        idx = int(
            ids[(np.argmin if key == "compression" else np.argmax)(metrics[key][ids])]
        )
        entry = {
            "sample": idx,
            "clip": str(clip[idx]),
            "tick": int(ticks[idx]),
            "value": round(float(metrics[key][idx]), 5),
        }
        if key in notes:
            entry["part"] = notes[key][idx]
        return entry

    report = {
        "take": take(folder),
        "samples": len(samples),
        "fps": round(1 / data["step"]),
        "edges": len(d),
        "duplicates": len(sel),
    }
    report["extrema"] = {k: peak(k) for k in metrics}
    report["clips"] = {
        name: {k: peak(k, clip == name) for k in metrics}
        for name in dict.fromkeys(clip.tolist())
    }
    after = (contacts >= 0) & (ticks > contacts) & (ticks <= contacts + 15)
    report["afterImpact"] = {
        k: peak(k, after)
        for k in ["support-deg", "hem-mm", "pony-mm", "hair-speed", "stretch"]
    }
    report["contacts"] = {str(clip[i]): int(i) for i in np.where(contacts == ticks)[0]}
    (folder / "audit.json").write_text(json.dumps(report, indent=2) + "\n")
    np.savez_compressed(folder / "measurements.npz", **metrics)
    for key, entry in report["extrema"].items():
        print(
            f"{key:18} {entry['clip']:14} tick {entry['tick']:3}  {entry['value']:9.4f}",
            entry.get("part", ""),
        )
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument(
        "--reuse", action="store_true", help="read the existing motion samples"
    )
    args = parser.parse_args()
    if not args.reuse:
        sample(args.folder)
    measure(args.folder, Skin(args.folder / "aster.glb"))
