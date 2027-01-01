"""Triangle contact checks on named, disjoint surfaces. Requires python-fcl."""

import argparse
import json
from pathlib import Path

import fcl
import numpy as np

from .audit import Skin, motion


class Surface:
    def __init__(self, skin, parts):
        mask = np.isin(skin.parts_by_vertex, parts)
        faces = skin.triangles[mask[skin.triangles[:, 0]]]
        self.ids, local = np.unique(faces, return_inverse=True)
        if not len(self.ids):
            raise ValueError("No contacts mesh: " + repr(parts))
        self.triangles = np.ascontiguousarray(local.reshape(-1, 3), dtype=np.int32)
        self.names = skin.parts_by_vertex[faces[:, 0]]

    def collider(self, xyz):
        mesh = fcl.BVHModel()
        mesh.beginModel(len(self.triangles), len(self.ids))
        mesh.addSubModel(xyz[self.ids].astype("f8"), self.triangles)
        mesh.endModel()
        return fcl.CollisionObject(mesh)


def inspect(folder, step=8, checks=None, exact=None):
    skin = Skin(folder / "aster.glb")
    data, samples, matrices = motion(folder)
    report = json.loads((folder / "audit.json").read_text())
    ids = {
        s["sample"]
        for group in ["extrema", "afterImpact"]
        for s in report[group].values()
    }
    ids.update(report["contacts"].values())
    if step > 0:
        ids.update(range(0, len(samples), step))
    if exact is not None:
        ids = set(exact)
    ids = sorted(ids)
    groups = {
        "skirt": ["Crimson pleats", "Folded lining 0", "Folded lining 1"],
        "trunks": ["Lined shorts", "left shorts", "right shorts"],
        "legs": [
            "left thigh",
            "right thigh",
            "left welt",
            "right welt",
            "left thigh-high",
            "right thigh-high",
        ],
        "torso": ["Bodice", "Neck and clavicles", "Choker"],
        "ponytail": [name for name in skin.parts if name.startswith("Pony lock")],
        "hands": [
            name
            for name in skin.parts
            if name.endswith(
                (" glove", " cuff", "Index", "Middle", "Ring", "Little", "Thumb")
            )
        ],
        "arms": ["left arm", "right arm"],
        "face": ["face", "left ear", "right ear"],
    }
    tests = [
        "skirt:trunks",
        "skirt:legs",
        "torso:trunks",
        "hands:skirt",
        "hands:legs",
        "hands:torso",
        "hands:face",
        "ponytail:torso",
        "ponytail:arms",
        "ponytail:hands",
        "ponytail:face",
    ]
    tests = checks or tests
    surfaces = {
        k: Surface(skin, v)
        for k, v in groups.items()
        if any(k in t.split(":") for t in tests)
    }
    request = fcl.CollisionRequest(num_max_contacts=128, enable_contact=True)
    hits = {pair: [] for pair in tests}
    for start, points in skin.transformed(
        matrices[ids], samples[ids, 1 : 1 + len(data["channels"])], data["channels"]
    ):
        for local, frame in enumerate(ids[start : start + points.shape[1]]):
            xyz = points[:, local]
            obj = {}
            bounds = {
                name: (xyz[s.ids].min(axis=0), xyz[s.ids].max(axis=0))
                for name, s in surfaces.items()
            }

            def collider(key, obj=obj, xyz=xyz):
                if key not in obj:
                    obj[key] = surfaces[key].collider(xyz)
                return obj[key]

            for pair in tests:
                a, b = pair.split(":")
                if (bounds[a][0] > bounds[b][1]).any() or (
                    bounds[b][0] > bounds[a][1]
                ).any():
                    continue
                res = fcl.CollisionResult()
                if not fcl.collide(collider(a), collider(b), request, res):
                    continue
                f = data["frames"][frame]
                parts = set()
                for c in res.contacts:
                    parts.add(surfaces[a].names[c.b1] + ":" + surfaces[b].names[c.b2])
                pos = np.array([c.pos for c in res.contacts])
                hits[pair].append(
                    {
                        "sample": frame,
                        "clip": f["name"],
                        "tick": f["tick"],
                        "parts": sorted(parts),
                        "count": len(pos),
                        "min": pos.min(axis=0).round(4).tolist(),
                        "max": pos.max(axis=0).round(4).tolist(),
                    }
                )
    print(
        "Triangle checks:",
        len(ids),
        "ticks, contact counts capped at 128 per pair and tick",
    )
    for key, events in hits.items():
        worst = max(events, key=lambda hit: hit["count"]) if events else None
        print(
            f"{key:18} {len(events):4}",
            (f"{worst['clip']} {worst['tick']}: " + ", ".join(worst["parts"]))
            if worst
            else "",
        )
    (folder / "contacts.json").write_text(
        json.dumps({"frames": ids, "intersections": hits}, indent=1) + "\n"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument(
        "--every",
        type=int,
        default=8,
        help="sample interval; 0 = extrema and contact only",
    )
    parser.add_argument("--pairs", nargs="+")
    parser.add_argument("--samples", nargs="+", type=int)
    args = parser.parse_args()
    inspect(args.folder, args.every, args.pairs, args.samples)
