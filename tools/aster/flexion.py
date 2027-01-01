"""Fit compact mirrored joint fields to real in-game skinning. Never auto-promote."""

import argparse
import json
from pathlib import Path

import numpy as np
from scipy.optimize import minimize
from scipy.sparse import csr_matrix

from .audit import Skin, length, motion
from .binding import ZONES, adjusted, basis
from .provenance import verified
from .strain import dot, frame


def axial_barrier(u, v):
    """Bound principal stretch in every direction, not only along mesh edges."""
    p, q, r = dot(u, u), dot(v, v), dot(u, v)
    gap = np.sqrt((p - q) ** 2 + 4 * r * r + 1e-16)
    # Eigenvalues of the 2x2 metric are squared line stretches.
    pinch = np.minimum(0, 0.5 * (p + q - gap) - 0.51**2)
    pull = np.maximum(0, 0.5 * (p + q + gap) - 1.52**2)
    loss = np.mean(12900 * pinch**4 + 217 * pull**4)
    small, big = 51600 * pinch**3, 868 * pull**3
    rotation = (big - small) / gap
    cross = 2 * r * rotation
    du = (big + small + (p - q) * rotation)[..., None] * u + cross[..., None] * v
    dv = (big + small - (p - q) * rotation)[..., None] * v + cross[..., None] * u
    return loss, np.stack([du, dv], axis=1)


def face_barrier(xyz, tri, rotations, weights):
    """Penalize shear and orientation loss between the sampled edges."""
    tri = tri[(tri >= 0).all(axis=1)]
    height, r11, r22, r12 = frame(*(xyz[i] for i in tri.T))
    keep = height >= 0.0006
    a, b, c = tri[keep].T
    r11, r22, r12 = r11[keep], r22[keep], r12[keep]
    # Two rows per face map positions to the push-forward of an
    # orthonormal pair of rest tangents. Keep the reference normal fixed.
    coeff = np.stack([-r11, r11, r11 * 0, -r22 - r12, r12, r22], axis=1)
    op = csr_matrix(
        (
            coeff.ravel(),
            (
                np.repeat(np.arange(2 * len(a)), 3),
                np.repeat(tri[keep], 2, axis=0).ravel(),
            ),
        ),
        shape=(2 * len(a), len(xyz)),
    )
    back = op.T.tocsr()
    tangent_u, tangent_v = (op @ xyz).reshape(-1, 2, 3).transpose(1, 0, 2)
    rest = np.cross(tangent_u, tangent_v)
    rot = np.einsum("fvkdj,vk->vfdj", rotations, weights)
    normal = np.einsum("tfdj,tj->tfd", rot[a] + rot[b] + rot[c], rest)
    normal /= np.maximum(1e-12, length(normal)[..., None])

    def energy(posed):
        u, v = (op @ posed).reshape(len(a), 2, -1, 3).transpose(1, 0, 2, 3)
        da = np.cross(v, normal)
        signed = dot(da, u)
        crush = np.minimum(signed - 0.45, 0)
        shear = dot(u, v)
        skew = np.sign(shear) * np.maximum(0, abs(shear) - 0.39)
        loss = np.mean(850 * crush**4 + 0.028 * shear**2 + 20 * skew**4)
        slope = (3400 * crush**3)[..., None]
        slide = (0.056 * shear + 80 * skew**3)[..., None]
        grad = np.stack(
            [da * slope + v * slide, np.cross(normal, u) * slope + u * slide], axis=1
        )
        directional, slope = axial_barrier(u, v)
        loss += directional
        grad += slope
        return loss, (back @ grad.reshape(len(a) * 2, -1)) / signed.size

    return energy


def subset(data, matrices, bones, side, held_out):
    # Farthest-point sampling in the parent frame avoids optimizing mostly
    # near-identical idle steps. Keep the actual contacts and extremes out.
    indices = np.array([i for i in range(len(matrices)) if i not in held_out])
    driver = [data["bones"].index(side + k) for k in bones]
    pose = matrices[indices][:, driver, :, :3]
    relative = np.einsum("fij,fkjl->fkil", pose[:, 0].transpose(0, 2, 1), pose)
    desc = relative.reshape(len(indices), -1)
    selections = [0]
    distance = np.full(len(desc), np.inf)
    for _ in range(23):
        d = desc - desc[selections[-1]]
        distance = np.minimum(distance, (d * d).sum(axis=1))
        selections.append(int(distance.argmax()))
    return indices[selections]


def section(skin, data, transforms, side, zone):
    part, _, _, _ = ZONES[zone]
    verts = skin.parts[side + " " + part]
    rest = skin.rest[verts].astype(float)
    joints = skin.joints[verts]
    w = skin.w[verts].astype(float)
    ids = {name: i for i, name in enumerate(data["bones"])}
    controls, select = basis(zone, side, rest, joints, ids)
    use = (controls != 0).any(axis=1) & select.any(axis=(1, 2)) & (w[:, 1] > 0)
    local = np.full(len(skin.rest), -1)
    local[verts] = np.arange(len(verts))
    tri = local[skin.triangles]
    tri = tri[np.all(tri >= 0, axis=1)]
    edges = np.vstack([tri[:, [0, 1]], tri[:, [1, 2]], tri[:, [2, 0]]])
    a, b = np.unique(np.sort(edges, axis=1), axis=0).T
    # Doubled stencils discourage sudden kinks hidden by single-edge ratios.
    # Each limb is made of rings with one repeated seam column.
    ring = int(np.flatnonzero(length(rest - rest[0]) < 1e-7)[1]) + 1
    rows = np.arange(len(verts)).reshape(-1, ring)
    a = np.r_[a, rows[:-2].ravel(), rows[:-1, :-1].ravel()]
    b = np.r_[b, rows[2:].ravel(), rows[1:, 1:].ravel()]
    distances = length(rest[a] - rest[b])
    keep = (use[a] | use[b]) & (distances >= 0.0015)
    a, b, d = a[keep], b[keep], distances[keep]
    used, ij = np.unique(np.r_[a, b], return_inverse=True)
    w = w[used]
    controls = controls[used]
    select = select[used]
    edge_rows = np.tile(np.arange(len(a)), 2)
    edges = csr_matrix(
        (np.r_[1 / d, -1 / d], (edge_rows, ij.ravel())), shape=(len(a), len(used))
    )
    reverse = edges.T.tocsr()
    table = np.full(len(verts), -1)
    table[used] = np.arange(len(used))
    tape = table[rows]
    strands = np.stack([tape[:-2], tape[1:-1], tape[2:]], axis=2).reshape(-1, 3)
    strands = strands[(strands >= 0).all(axis=1)]
    xyz = rest[used]
    first, center, last = xyz[strands].transpose(1, 0, 2)
    dlo = 1 / length(center - first)
    dhi = 1 / length(last - center)
    bends = csr_matrix(
        (
            np.column_stack((dlo, -dlo - dhi, dhi)).ravel(),
            (np.repeat(np.arange(len(strands)), 3), strands.ravel()),
        ),
        shape=(len(strands), len(xyz)),
    )
    bend_grad = bends.T.tocsr()
    neutral = length(bends @ xyz)[:, None]
    transforms = transforms[:, joints[used]].astype(float)
    barrier = face_barrier(xyz, table[tri], transforms[..., :3], w)
    points = np.einsum("fvkdj,vj->vkfd", transforms, np.c_[xyz, np.ones(len(xyz))])
    points -= points[:, 0:1].copy()
    base = np.einsum("fvij,vj->vfi", transforms[:, :, 0], np.c_[xyz, np.ones(len(xyz))])
    points = points.reshape(len(xyz), 4, -1)
    base = base.reshape(len(xyz), -1)

    def evaluate(matrix, measure=False):
        weights = adjusted(w, controls, select, matrix)
        posed = base + np.einsum("vk,vkj->vj", weights, points)
        vectors = (edges @ posed).reshape(len(a), -1, 3)
        ratio = length(vectors)
        error = ratio - 1
        if measure:
            return ratio.ravel()
        # A quadratic middle with a steeper barrier for nearly collapsed
        # edges; this cannot reward hiding localized defects in a mean.
        pinch = np.minimum(0.0, ratio - (0.54 if zone == "shoulder" else 0.64))
        pull = np.maximum(0.0, ratio - (1.54 if zone == "shoulder" else 1.43))
        square = error**2
        energy = (
            square * (1 + 2 * square + 3 * square**2) + 3800 * pinch**4 + 5300 * pull**4
        )
        loss = energy.mean()
        grad = (
            2 * error * (1 + 4 * square + 9 * square**2)
            + 15200 * pinch**3
            + 21200 * pull**3
        ) / np.maximum(1e-6, ratio)
        positions = reverse @ (grad[:, :, None] * vectors).reshape(len(a), -1)
        bend = (bends @ posed).reshape(len(strands), -1, 3)
        turn = length(bend)
        kink = np.maximum(0, turn - neutral - 0.078)
        loss += 0.83 * np.mean(kink * kink)
        slope = 1.66 * error.size / kink.size * kink / np.maximum(turn, 0.000001)
        positions += bend_grad @ (slope[:, :, None] * bend).reshape(len(strands), -1)
        penalty, face_grad = barrier(posed)
        loss += penalty
        dw = np.einsum("vj,vkj->vk", positions / error.size + face_grad, points)
        dw += 0.06 * (weights - w) / len(w)
        loss += 0.03 * np.sum((weights - w) ** 2) / len(w)
        logits = weights * (dw - (dw * weights).sum(axis=1, keepdims=True))
        return loss, controls.T @ np.einsum("vk,vkc->vc", logits, select)

    return evaluate


def statistics(ratios):
    d = ratios - 1
    return {
        "min": float(ratios.min()),
        "max": float(ratios.max()),
        "p99_error": float(np.quantile(np.abs(d), 0.99)),
        "rms": float(np.sqrt(np.mean(d * d))),
    }


def solve(skin, data, matrices, hold, zone, steps):
    _, bones, stations, _ = ZONES[zone]
    calibrate = []
    for side in ["left", "right"]:
        train = subset(data, matrices, bones, side, hold)
        calibrate.append(section(skin, data, matrices[train], side, zone))
    shape = (len(stations) * 5, len(bones))

    def objective(x):
        penalty = 0.000014
        loss = penalty * np.dot(x, x)
        grad = 2 * penalty * x
        for evaluate in calibrate:
            l, g = evaluate(x.reshape(shape))
            loss += l
            grad += g.ravel()
        return loss, grad

    zero = np.zeros(shape)
    result = minimize(
        objective,
        zero.ravel(),
        jac=True,
        method="L-BFGS-B",
        options={"maxiter": steps, "ftol": 1e-10},
        bounds=[(-1.4, 1.4)] * zero.size,
    )
    matrix = result.x.reshape(shape).round(5)
    before, after = [], []
    for side in ["left", "right"]:
        validate = section(skin, data, matrices[sorted(hold)], side, zone)
        before.append(validate(zero, True))
        after.append(validate(matrix, True))
    print(
        zone,
        "before",
        statistics(np.concatenate(before)),
        "fitted",
        statistics(np.concatenate(after)),
        flush=True,
    )
    return matrix.tolist()


def calibrate(folder, steps, zones):
    skin = Skin(folder / "aster.glb")
    if skin.doc["asset"].get("extras", {}).get("fittedWeights"):
        raise ValueError("Build with --raw-weights and repeat the audit first.")
    data, _, matrices = motion(folder)
    report = verified(folder)
    hold = set(report["contacts"].values())
    for clip in report["clips"].values():
        hold.update(
            clip[name]["sample"]
            for name in [
                "elbow-deg",
                "knee-deg",
                "shoulder-deg",
                "stretch",
                "compression",
            ]
        )
    out = {}
    for zone in zones:
        out[zone] = solve(skin, data, matrices, hold, zone, steps)
        (folder / "flexion.json").write_text(json.dumps(out, indent=1) + "\n")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("folder", type=Path)
    cli.add_argument("--steps", type=int, default=85)
    cli.add_argument("--zones", nargs="+", choices=list(ZONES), default=list(ZONES))
    args = cli.parse_args()
    calibrate(args.folder, args.steps, args.zones)
