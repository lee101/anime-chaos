"""Fit a monotone transfer of cloth weights from ridge to valley, offline."""

import argparse
import json
from pathlib import Path

import numpy as np
from scipy.optimize import minimize
from scipy.sparse import csr_matrix

from .audit import Skin, length, motion
from .flexion import face_barrier
from .geometry import TAU, smooth
from .rig import PANELS
from .weave import FIT


def pattern(skin, ids, n=16):
    # The seam column is duplicated in each row of the skirt and facings.
    curve = []
    for name in ("Crimson pleats", "Folded lining 0", "Folded lining 1"):
        part = skin.parts[name]
        columns = (
            int(np.flatnonzero(length(skin.rest[part] - skin.rest[part[0]]) < 1e-7)[1])
            + 1
        )
        curve.extend(np.tile(np.linspace(-0.5, 0.5, columns), len(part) // columns))
    angle = np.asarray(curve)
    phase = np.abs((angle * PANELS + 1) % 2 - 1)
    grid = np.arange(n + 1) / n
    weights = np.maximum(0, 1 - abs(phase[:, None] - grid) * n)
    side = np.sin(angle * TAU) ** 2
    stencil = np.hstack((weights * (1 - side[:, None]), weights * side[:, None]))
    amount = smooth(0.08, 0.96, skin.cloth[ids])
    return phase, amount, csr_matrix(stencil)


def system(skin, bones, pose, samples=()):
    ids = skin.select("Crimson pleats", "Folded lining")
    a, b, d = skin.edges()
    keep = np.isin(a, ids)
    a, b, d = a[keep], b[keep], d[keep].astype(float)
    loc = np.full(len(skin.rest), -1)
    loc[ids] = np.arange(len(ids))
    rows = np.repeat(np.arange(len(a)), 2)
    edges = csr_matrix(
        (
            np.column_stack((1 / d, -1 / d)).ravel(),
            (rows, np.column_stack((loc[a], loc[b])).ravel()),
        ),
        shape=(len(a), len(ids)),
    )
    reverse = edges.T.tocsr()
    phase, amount, stencil = pattern(skin, ids)
    mats = pose.transpose(1, 3, 0, 2).reshape(skin.count * 4, -1).astype(float)
    marker = np.array([int(b[3:5]) % 2 if b.startswith("Hem") else -1 for b in bones])
    op = skin.operator[ids].astype(float)

    def field(k):
        selected = marker[skin.joints[ids]] == k
        weight = (skin.w[ids] * selected).sum(axis=1).astype(float)
        point = op @ (mats * np.repeat(marker == k, 4)[:, None])
        return weight, point / np.maximum(1e-6, weight)[:, None]

    crown, u = field(0)
    valley, v = field(1)
    active = (crown > 1e-6) & (valley > 1e-6)
    amp = (crown + valley) * active
    initial = op @ mats
    slope = (v - u) * (amount * amp)[:, None]
    neutral = (
        initial
        + (v - u) * ((phase * amp - valley) * active)[:, None]
        - slope * phase[:, None]
    )
    if samples:
        select = np.array(samples)
        tri = loc[skin.triangles]
        tri = tri[(tri >= 0).all(axis=1)]
        tri = tri[(skin.cloth[ids[tri]] > 0.38).any(axis=1)]
        barrier = face_barrier(
            skin.rest[ids].astype(float),
            tri,
            pose[select][:, skin.joints[ids], :, :3],
            skin.w[ids],
        )
        cols = (select[:, None] * 3 + np.arange(3)).ravel()

    def measure(p):
        return length((edges @ p).reshape(len(a), -1, 3))

    def objective(table, stats=False):
        p = neutral + slope * (stencil @ table.ravel())[:, None]
        if stats:
            return measure(p)
        vector = (edges @ p).reshape(len(a), -1, 3)
        ratio = length(vector)
        error = ratio - 1
        high = np.maximum(0, ratio - 1.49)
        low = np.minimum(0, ratio - 0.57)
        loss = np.mean(error**2 + 4 * error**4 + 2200 * high**4 + 1200 * low**4)
        grad = (2 * error + 16 * error**3 + 8800 * high**3 + 4800 * low**3) / (
            np.maximum(ratio, 1e-8) * ratio.size
        )
        pos = reverse @ (grad[:, :, None] * vector).reshape(len(a), -1)
        if samples:
            penalty, delta = barrier(p[:, cols])
            loss += 2.8 * penalty
            pos[:, cols] += 2.8 * delta
        derivative = stencil.T @ np.einsum("ij,ij->i", slope, pos)
        return loss, derivative.reshape(table.shape)

    return objective, measure(initial)


def summary(ratio):
    return {
        "max": float(ratio.max()),
        "min": float(ratio.min()),
        "rms": float(np.sqrt(np.mean((ratio - 1) ** 2))),
        "p99": float(np.quantile(abs(ratio - 1), 0.99)),
    }


def tune(folder, steps):
    data, _, matrices = motion(folder)
    skin = Skin(folder / "aster.glb")
    bends = {
        "brake": [7, 27],
        "sprint": [39, 63],
        "stomp": [18, 26, 36],
        "turn": [27, 93],
        "runningStomp": [24, 27, 48, 58],
    }
    train, active = [], []
    for i, f in enumerate(data["frames"]):
        change = f["tick"] in bends.get(f["name"], ())
        if change:
            active.append(len(train))
        if change or f["tick"] in FIT.get(f["name"], ()):
            train.append(i)
    # Use a distinct set including the swing, post-contact and recovery.
    hold = [
        i
        for i, f in enumerate(data["frames"])
        if i not in train
        and (
            i % 113 == 0
            or (
                f["name"] in ("stomp", "runningStomp")
                and 12 <= f["tick"] <= 46
                and f["tick"] % 2 == 0
            )
        )
    ]
    evaluate, base = system(skin, data["bones"], matrices[train], active)

    def objective(raw, stats=False):
        length = np.exp(raw.reshape(2, 16))
        step = length / length.sum(axis=1, keepdims=True)
        table = np.column_stack((np.zeros(2), np.cumsum(step, axis=1)))
        if stats:
            return table
        loss, grad = evaluate(table)
        ds = np.cumsum(grad[:, 1:][:, ::-1], axis=1)[:, ::-1]
        dx = step * (ds - (ds * step).sum(axis=1, keepdims=True))
        return loss + 0.00004 * raw.dot(raw), dx.ravel() + 0.00008 * raw

    result = minimize(
        objective,
        np.zeros(32),
        method="L-BFGS-B",
        jac=True,
        bounds=[(-1.35, 1.35)] * 32,
        options={"maxiter": steps},
    )
    table = objective(result.x, True).round(5)
    test, original = system(skin, data["bones"], matrices[hold])
    report = {
        "train": [summary(base), summary(evaluate(table, True))],
        "held_out": [summary(original), summary(test(table, True))],
        "transfer": table.tolist(),
    }
    (folder / "plisse.json").write_text(json.dumps(report, indent=2) + "\n")
    print(report)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("folder", type=Path)
    cli.add_argument("--steps", type=int, default=72)
    args = cli.parse_args()
    tune(args.folder, args.steps)
