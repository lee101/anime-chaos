"""T-pose, finger articulations and secondary chains in the same space as the sculpt."""

import numpy as np

from .geometry import TAU, smooth

SIDES = ((1, "left"), (-1, "right"))
PANELS = 16
FINGERS = {
    "Thumb": [(478, 292, 12), (493, 296, 24), (508, 299, 32), (523, 302, 36)],
    "Index": [(511, 290, 14), (534, 290, 15), (548, 292, 16), (561, 296, 17)],
    "Middle": [(515, 290, 4), (541, 291, 4), (558, 294, 4), (572, 299, 4)],
    "Ring": [(512, 290, -7), (536, 292, -8), (551, 296, -9), (563, 302, -10)],
    "Little": [(505, 291, -17), (523, 295, -20), (536, 300, -22), (546, 307, -24)],
}


def finger_names(side, finger):
    keys = (
        ("Metacarpal", "Proximal", "Distal")
        if finger == "Thumb"
        else ("Proximal", "Intermediate", "Distal")
    )
    return [side + finger + key for key in keys]


def weights(y, joints):
    """Partition unity along a longitudinal coordinate with eased joint transitions."""
    channels = {}
    last = 1.0
    for bone, start, end in joints[:-1]:
        next_weight = smooth(start, end, y)
        channels[bone] = last - next_weight
        last = next_weight
    channels[joints[-1][0]] = last
    return channels


def trunk(x, y, z):
    return weights(
        y,
        [
            ("head", 214, 243),
            ("neck", 255, 281),
            ("upperChest", 314, 363),
            ("chest", 392, 448),
            ("spine", 459, 522),
            ("hips", 0, 0),
        ],
    )


def skirt_weights(a, t):
    """Pin the yoke, gradually hand off to adjacent sector bones over the pleats."""
    phase = (a / TAU * PANELS) % PANELS
    out = {"hips": 1 - smooth(0.01, 0.32, t)}
    rows = weights(t, [("0", 0.32, 0.62), ("1", 0.64, 0.94), ("2", 0, 0)])
    for i in range(PANELS):
        dist = np.abs((phase - i + PANELS / 2) % PANELS - PANELS / 2)
        mix = np.maximum(0, 1 - dist) * (1 - out["hips"])
        for key, val in rows.items():
            out[f"Hem{i:02d}_{key}"] = mix * val
    return out


def skeleton(m):
    body = [
        ("hips", None, (0, 557, 0)),
        ("spine", "hips", (0, 476, -4)),
        ("chest", "spine", (0, 404, -8)),
        ("upperChest", "chest", (0, 327, -10)),
        ("neck", "upperChest", (0, 266, -12)),
        ("head", "neck", (0, 215, -8)),
    ]
    for name, parent, position in body:
        m.bone(name, parent, position, True)
    for s, side in SIDES:
        m.bone(side + "Eye", "head", (s * 27, 178, 48), True)
        parent = "upperChest"
        for key, x, y, z in [
            ("Shoulder", 37, 287, -10),
            ("UpperArm", 100, 290, -8),
            ("LowerArm", 290, 290, -11),
            ("Hand", 461, 290, -1),
        ]:
            m.bone(side + key, parent, (s * x, y, z), True)
            parent = side + key
        for finger, path in FINGERS.items():
            parent = side + "Hand"
            for name, (x, y, z) in zip(
                finger_names(side, finger), path[:-1], strict=True
            ):
                m.bone(name, parent, (s * x, y, z), True)
                parent = name
        parent = "hips"
        for key, x, y, z in [
            ("UpperLeg", 58, 606, 0),
            ("LowerLeg", 48, 883, 15),
            ("Foot", 43, 1171, -17),
            ("Toes", 47, 1299, 53),
        ]:
            m.bone(side + key, parent, (s * x, y, z), True)
            parent = side + key
        for key, parent, x, y, z in [
            ("Deltoid", "Shoulder", 100, 290, -8),
            ("Elbow", "UpperArm", 290, 290, -11),
            ("Bicep", "UpperArm", 201, 292, -5),
            ("Quad", "UpperLeg", 60, 750, 8),
            ("Calf", "LowerLeg", 49, 987, -11),
            ("Knee", "UpperLeg", 48, 883, 15),
        ]:
            m.bone(side + key, side + parent, (s * x, y, z))
        m.colliders[side + "UpperLeg"] = ((0, 14, 0), (s * -9, 232, 14), 55)
        m.colliders[side + "UpperArm"] = ((0, 0, 0), (s * 185, 0, 0), 30)
        m.colliders[side + "LowerArm"] = ((0, 0, 0), (s * 175, 0, 10), 23)
    m.colliders["upperChest"] = ((0, -56, 0), (0, 72, 0), 87)
    m.colliders["head"] = ((0, -76, -6), (0, -34, 0), 64)
    m.colliders["spine"] = ((0, -40, 0), (0, 60, 0), 76)
    for i in range(PANELS):
        a = TAU * i / PANELS
        chain(
            m,
            f"Hem{i:02d}_",
            "hips",
            [
                (r * np.sin(a), y, d * np.cos(a))
                for y, r, d in [
                    (510, 90, 79),
                    (560, 126, 100),
                    (616, 154, 122),
                    (673, 179, 145),
                ]
            ],
            3.8,
            0.59,
            7,
            ["leftUpperLeg", "rightUpperLeg"],
        )


def chain(m, name, parent, path, stiffness, drag, radius, contacts):
    names = []
    for i, p in enumerate(path):
        key = name + str(i)
        m.bone(key, parent, p)
        parent = key
        names.append(key)
    m.chains.append((name, names, stiffness, drag, radius, contacts))
