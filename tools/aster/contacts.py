"""Triangle contact checks on named, disjoint surfaces. Requires python-fcl."""

import argparse
import json
from pathlib import Path

import fcl
import numpy as np

from .audit import Skin, motion
from .geometry import SCALE
from .provenance import verified
from .rig import FINGERS

PAIRS = (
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
    "distal:torso",
    "distal:skirt",
    "distal:face",
    "left:right",
    "curls:torso",
    "curls:arms",
    "curls:hands",
    "thumbs:fingers",
    "tips:palms",
    "odd:even",
    "hamstring:shin",
    "bicep:forearm",
    "leftLeg:rightLeg",
    "leftArm:rightArm",
    "earrings:torso",
    "earrings:hands",
    "earrings:arms",
    "arms:straps",
    "socket:torso",
)


class Surface:
    def __init__(self, skin, parts, skip_socket=False, distal=False, subset=None):
        mask = np.isin(skin.parts_by_vertex, parts)
        if subset is not None:
            mask &= subset
        if distal:
            # Only the two outer phalanges are separate from the palm.
            for finger, landmarks in FINGERS.items():
                for side in ["right", "left"]:
                    idx = skin.parts[side + finger]
                    mask[idx] &= abs(skin.rest[idx, 0]) * SCALE >= landmarks[1][0] - 1
        faces = skin.triangles[mask[skin.triangles[:, 0]]]
        if distal or subset is not None:
            faces = faces[mask[faces].all(axis=1)]
        if skip_socket:
            # The proximal arm shares a welded loop with the torso.
            faces = faces[np.abs(skin.rest[faces, 0]).min(axis=1) > 0.196]
        if not len(faces):
            raise ValueError("No contacts mesh: " + repr(parts))
        # Spatial tiles are a conservative broad phase. The bind pose only
        # chooses groups; bounds are recomputed from EVERY posed triangle.
        centers = skin.rest[faces].mean(axis=1)

        def split(ids):
            if len(ids) <= 48:
                yield ids
                return
            p = centers[ids]
            axis = np.ptp(p, axis=0).argmax()
            mid = len(ids) // 2
            order = ids[np.argpartition(p[:, axis], mid)]
            yield from split(order[:mid])
            yield from split(order[mid:])

        groups = list(split(np.arange(len(faces))))
        self.faces = faces[np.concatenate(groups)]
        self.names = skin.parts_by_vertex[self.faces[:, 0]]
        points = [np.unique(faces[i]) for i in groups]
        self.ids = np.concatenate(points)
        self.starts = np.cumsum([0] + [len(i) for i in points[:-1]])
        self.sizes = np.array([len(i) for i in groups])

    def bounds(self, xyz):
        p = xyz[self.ids]
        return np.minimum.reduceat(p, self.starts), np.maximum.reduceat(p, self.starts)

    def collider(self, xyz, tiles):
        mask = np.repeat(tiles, self.sizes)
        faces = self.faces[mask]
        ids, local = np.unique(faces, return_inverse=True)
        mesh = fcl.BVHModel()
        mesh.beginModel(len(faces), len(ids))
        mesh.addSubModel(
            xyz[ids].astype("f8"),
            np.ascontiguousarray(local.reshape(-1, 3), dtype=np.int32),
        )
        mesh.endModel()
        return fcl.CollisionObject(mesh), self.names[mask]


def overlap(a, b):
    lo, hi = a
    low, high = b
    mask = (lo[:, None, 0] <= high[:, 0]) & (hi[:, None, 0] >= low[:, 0])
    for axis in (1, 2):
        if not mask.any():
            return None
        mask &= lo[:, None, axis] <= high[:, axis]
        mask &= hi[:, None, axis] >= low[:, axis]
    return (mask.any(axis=1), mask.any(axis=0)) if mask.any() else None


def inspect(folder, step=8, checks=None, exact=None):
    skin = Skin(folder / "aster.glb")
    data, samples, matrices = motion(folder)
    report = verified(folder)
    ids = {
        s["sample"]
        for group in ["extrema", "afterImpact"]
        for s in report[group].values()
    }
    ids.update(report["contacts"].values())
    if step > 0:
        ids.update(range(0, len(samples), step))
    if exact is not None:
        if any(i < 0 or i >= len(samples) for i in exact):
            raise ValueError("Sample outside the recorded clip set")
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
        "distal": ["left arm", "right arm"],
        "curls": [
            name
            for name in skin.parts
            if name.endswith((" lock 3", " lock 4", " lock 7", " lock 8"))
            and not name.startswith("Pony")
        ],
        "face": ["face", "left ear", "right ear"],
        "earrings": [
            name
            for name in skin.parts
            if name.endswith((" drop", " seed", " earring flare"))
            and name.startswith(("left", "right"))
        ],
    }
    for side in ["left", "right"]:
        groups[side] = [name for name in groups["hands"] if name.startswith(side)]
    groups["thumbs"] = ["leftThumb", "rightThumb"]
    groups["palms"] = ["left glove", "right glove"]
    groups["fingers"] = [
        side + k for k in FINGERS if k != "Thumb" for side in ("left", "right")
    ]
    groups["tips"] = groups["fingers"]
    groups["odd"] = [side + k for k in ("Index", "Ring") for side in ("left", "right")]
    groups["even"] = [
        side + k for k in ("Middle", "Little") for side in ("left", "right")
    ]
    # Disjoint sections on opposite sides of a hinge can intersect even
    # when all of its individual triangles keep their original orientation.
    lateral = abs(skin.rest[:, 0]) * SCALE
    level = 1328 - skin.rest[:, 1] * SCALE
    ranges = {
        "hamstring": level < 867,
        "shin": level > 900,
        "bicep": lateral < 279,
        "forearm": lateral > 301,
    }
    for k in ("hamstring", "shin"):
        groups[k] = groups["legs"]
    for k in ("bicep", "forearm"):
        groups[k] = groups["arms"]
    # Include the proximal deltoid against the chest, omitting only the
    # ring welded into the torso. Overlap the distal check by two rows.
    groups["straps"] = [name for name in skin.parts if " strap" in name]
    groups["socket"] = groups["arms"]
    ranges["socket"] = lateral < 157
    for part in groups["arms"]:
        vertices = skin.parts[part]
        rest = skin.rest[vertices]
        seam = np.flatnonzero(np.linalg.norm(rest - rest[0], axis=1) < 1e-7)
        ranges["socket"][vertices[: seam[1] + 1]] = False
    for side in ("left", "right"):
        groups[side + "Leg"] = [n for n in groups["legs"] if n.startswith(side)]
        groups[side + "Arm"] = [side + " arm"]
    tests = checks or PAIRS
    invalid = set(tests) - set(PAIRS)
    if invalid:
        raise ValueError("Unknown contacts group(s): " + ", ".join(sorted(invalid)))
    surfaces = {
        k: Surface(
            skin,
            v,
            skip_socket=k == "distal",
            distal=k in ("tips", "odd", "even"),
            subset=ranges.get(k),
        )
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
            bounds = {k: s.bounds(xyz) for k, s in surfaces.items()}

            for pair in tests:
                a, b = pair.split(":")
                live = overlap(bounds[a], bounds[b])
                if live is None:
                    continue
                mesh_a, names_a = surfaces[a].collider(xyz, live[0])
                mesh_b, names_b = surfaces[b].collider(xyz, live[1])
                res = fcl.CollisionResult()
                if not fcl.collide(mesh_a, mesh_b, request, res):
                    continue
                f = data["frames"][frame]
                parts = set()
                for c in res.contacts:
                    parts.add(names_a[c.b1] + ":" + names_b[c.b2])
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
        json.dumps(
            {"take": report["take"], "frames": ids, "intersections": hits}, indent=1
        )
        + "\n"
    )
    return any(hits.values())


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
    parser.add_argument(
        "--strict",
        action="store_true",
        help="exit nonzero on any detected intersection",
    )
    args = parser.parse_args()
    if args.every < 0:
        parser.error("--every cannot be negative")
    hits = inspect(args.folder, args.every, args.pairs, args.samples)
    if args.strict and hits:
        raise SystemExit(1)
