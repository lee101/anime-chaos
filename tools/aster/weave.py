"""Tune the in-game drape against real skinned panels, not just the proxy cage.

Example: python -m tools.aster.weave aireport/candidate --rounds 4
Writes suggestions to that folder only. Always check the full audit and the
rendered turn/impact sequences before using a suggestion.
"""

import argparse
import json
import subprocess
from pathlib import Path

import fcl
import numpy as np
from scipy.stats import qmc

from .audit import Skin, length, motion
from .contacts import Surface, overlap

BOUNDS = {
    "trigger": (0.085, 0.51),
    "lift": (0.25, 0.74),
    "flare": (-0.045, 0.123),
    "tension": (0.24, 0.96),
    "span": (0.015, 0.4),
    "resistance": (0.24, 0.94),
    "smoothing": (0.11, 0.52),
    "transfer": (0.12, 0.87),
    "ease": (-0.001, 0.012),
}
FIT = {
    "stomp": [12, 18, 26, 27, 34, 41, 52, 57, 58],
    "runningStomp": [
        13,
        16,
        19,
        20,
        21,
        24,
        25,
        27,
        33,
        38,
        45,
        52,
        53,
        57,
        58,
        59,
        60,
        61,
        62,
    ],
    "turn": [27, 70, 93, 112, 113],
    "strafe": [30, 58],
    "sprint": [5, 38, 73],
    "brake": [29],
    "tail": [39],
    "smash": [45],
}


def evaluate(folder, rounds, batch):
    data, samples, matrices = motion(folder)
    ids = [
        i for i, f in enumerate(data["frames"]) if f["tick"] in FIT.get(f["name"], [])
    ]
    sk = Skin(folder / "aster.glb")
    bones = data["bones"]
    cols = [i for i, b in enumerate(bones) if b.startswith("Hem")]
    pose = matrices[ids].copy()
    hips = pose[:, bones.index("hips")]
    src = sk.select("Crimson pleats", "Folded lining")
    a, b, rest = sk.edges()
    include = np.isin(a, src)
    a, b, rest = a[include], b[include], rest[include]
    fabric = Surface(sk, ["Crimson pleats", "Folded lining 0", "Folded lining 1"])
    legs = Surface(
        sk,
        [
            side + " " + part
            for side in ("left", "right")
            for part in ("thigh", "welt", "thigh-high", "shorts")
        ]
        + ["Lined shorts"],
    )
    points = np.zeros((len(sk.rest), len(ids), 3), dtype=np.float32)
    points[legs.ids] = next(
        sk.transformed(pose, samples[ids, :0], [], legs.ids, batch_size=len(ids))
    )[1]
    bounds = [legs.bounds(xyz) for xyz in points.transpose(1, 0, 2)]
    request = fcl.CollisionRequest(num_max_contacts=1)
    operator = sk.operator[src]

    def score(mats):
        pose[:, cols] = mats
        values = pose.transpose(1, 3, 0, 2).reshape(4 * sk.count, -1)
        points[src] = (operator @ values).reshape(-1, len(ids), 3)
        ratio = length(points[a] - points[b]) / rest[:, None]
        rms = float(np.sqrt(np.mean((ratio - 1) ** 2)))
        low, high = float(ratio.min()), float(ratio.max())
        tail = float(np.percentile(abs(ratio - 1), 99.85))
        hits = 0
        for i, xyz in enumerate(points.transpose(1, 0, 2)):
            live = overlap(fabric.bounds(xyz), bounds[i])
            if live is None:
                continue
            cloth, _ = fabric.collider(xyz, live[0])
            body, _ = legs.collider(xyz, live[1])
            if fcl.collide(cloth, body, request, fcl.CollisionResult()):
                hits += 1
                if hits >= 2:
                    break
        # Fit the relative hinge motion too. Matching only a set of stills
        # can reward a stiff configuration which snaps on release.
        R = mats[:, :, :, :3].reshape(len(ids), -1, 5, 3, 3)
        local = np.empty_like(R)
        local[:, :, 0] = hips[:, None, :, :3].swapaxes(-1, -2) @ R[:, :, 0]
        local[:, :, 1:] = R[:, :, :-1].swapaxes(-1, -2) @ R[:, :, 1:]
        steps = (local[1:] * local[:-1]).sum(axis=(-2, -1))[np.diff(ids) == 1]
        degrees = float(np.degrees(np.arccos(np.clip((steps.min() - 1) * 0.5, -1, 1))))
        loss = (
            10 * hits + high - 0.45 * low + 4 * rms + tail + 0.027 * max(0, degrees - 9)
        )
        return {
            "loss": loss,
            "contacts": hits,
            "rms": rms,
            "low": low,
            "high": high,
            "tail": tail,
            "degrees": degrees,
        }

    bundle = folder / "weave.cjs"
    subprocess.run(
        [
            "node_modules/.bin/esbuild",
            "tools/aster/weave.ts",
            "--bundle",
            "--platform=node",
            "--format=cjs",
            "--outfile=" + str(bundle),
        ],
        check=True,
    )

    def generate(trials):
        (folder / "trials.json").write_text(json.dumps({"ids": ids, "trials": trials}))
        config = json.loads(subprocess.check_output(["node", bundle, folder]))
        raw = np.fromfile(folder / "weave.f32", "<f4").reshape(
            len(trials), len(ids), len(cols), 4, 4
        )
        result = np.einsum("tij,ktbnj->ktbin", hips, raw)
        return config, result

    default, _ = generate([])
    _, base = generate([default])
    error = float(np.max(abs(base[0] - pose[:, cols])))
    if error > 5e-6:
        raise ValueError(
            f"Stale audit: baseline matrix delta {error}; rerun tools.aster.audit"
        )
    start = dict(parameters=default, **score(base[0]))
    print("baseline", start, flush=True)
    history = [start]
    rng = np.random.default_rng(421)
    limits = np.array(list(BOUNDS.values()))
    scale = np.ptp(limits, axis=1)
    for generation in range(rounds):
        if generation == 0:
            values = (
                qmc.LatinHypercube(len(BOUNDS), seed=421).random(batch) * scale
                + limits[:, 0]
            )
        else:
            elite = history[: min(5, len(history))]
            centers = np.array(
                [[item["parameters"][k] for k in BOUNDS] for item in elite]
            )
            values = centers[np.arange(batch) % len(centers)]
            values += (
                rng.standard_normal(values.shape)
                * scale
                * (0.22 * 0.65 ** (generation - 1))
            )
            values = np.clip(values, *limits.T)
        trials = [dict(zip(BOUNDS, p.round(5).tolist(), strict=True)) for p in values]
        _, results = generate(trials)
        for params, result in zip(trials, results, strict=True):
            history.append(dict(parameters=params, **score(result)))
        history.sort(key=lambda e: e["loss"])
        print("round", generation + 1, history[0], flush=True)
        (folder / "weave.json").write_text(
            json.dumps(
                {
                    "training": ids,
                    "baseline": start,
                    "rounds": generation + 1,
                    "candidates": history,
                },
                indent=1,
            )
            + "\n"
        )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("folder", type=Path)
    cli.add_argument("--rounds", type=int, default=3)
    cli.add_argument("--batch", type=int, default=16)
    args = cli.parse_args()
    evaluate(args.folder, args.rounds, args.batch)
