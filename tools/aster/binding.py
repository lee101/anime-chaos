"""Smooth, mirrored skin-weight adjustments. No extra runtime joint influences."""

import numpy as np

from .geometry import SCALE, smooth

# Bone clusters, rest-space axial stations (design pixels), kernel radius.
ZONES = {
    "shoulder": (
        "arm",
        ("Deltoid", "UpperArm", "Shoulder"),
        [92, 104, 117, 133, 152],
        17,
    ),
    "elbow": ("arm", ("UpperArm", "LowerArm", "Elbow"), [245, 271, 290, 308, 335], 25),
    "knee": (
        "thigh-high",
        ("UpperLeg", "LowerLeg", "Knee"),
        [819, 849, 876, 901, 935, 964],
        28,
    ),
}


def basis(zone, side, rest, joints, ids):
    """A small axial spline-like field with smooth variation around the limb."""
    part, bones, knots, width = ZONES[zone]
    x, y, z = (rest.astype(float) * [SCALE, -SCALE, SCALE] + [0, 1328, 0]).T
    x = np.abs(x)
    if part == "arm":
        axis = x
        across = (y - 293) / 28
        depth = (z + 8) / 28
        # Do not move the welded shoulder ring or indirectly change glove fits.
        window = smooth(92, 115, x) * smooth(382, 340, x)
    else:
        axis = y
        across = (x - 49) / 38
        depth = (z - 8) / 38
        window = smooth(767, 826, y) * smooth(1040, 982, y)
    kernels = np.exp(-(((axis[:, None] - knots) / width) ** 2)) * window[:, None]
    angles = np.column_stack(
        [np.ones(len(x)), across, depth, across * depth, across**2 - depth**2]
    )
    controls = (kernels[:, :, None] * angles[:, None, :]).reshape(len(x), -1)
    controls[np.abs(controls) < 0.00001] = 0
    # Adjust relative weights within the existing four-joint simplex. Even a
    # large solver step cannot create a new joint or a negative influence.
    selectors = np.stack([joints == ids[side + name] for name in bones], axis=2)
    return controls, selectors


def adjusted(weights, controls, selectors, matrix):
    delta = np.einsum("vkc,vc->vk", selectors, controls @ matrix)
    w = weights * np.exp(np.clip(delta, -8, 8))
    return w / w.sum(axis=1, keepdims=True)


def refine(fields, name, rest, joints, w, ids):
    side, _, part = name.partition(" ")
    if side not in ("left", "right"):
        return w
    for zone, coeff in fields.items():
        if ZONES[zone][0] == part:
            controls, selectors = basis(zone, side, rest, joints, ids)
            w = adjusted(w, controls, selectors, np.asarray(coeff))
    return w.astype("<f4")
