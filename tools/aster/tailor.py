"""Connected shoulder-to-neck topology, joint folds and the shaped panels of the bodice."""

import numpy as np
from scipy.interpolate import CubicSpline, PchipInterpolator
from scipy.ndimage import gaussian_filter1d

from .geometry import TAU, bell, mix, rings, smooth, vec
from .palette import canvas, paint, rgb, tile
from .rig import SIDES, chain, trunk, weights

# Height, lateral extent, sternum, back.
TORSO = np.array(
    [
        (202, 23, 17, -41),
        (227, 26, 19, -42),
        (245, 26, 20, -42),
        (257, 34, 24, -46),
        (266, 58, 32, -52),
        (271, 79, 38, -55),
        (280, 92, 42, -58),
        (295, 93, 46, -61),
        (321, 85, 52, -61),
        (347, 84, 55, -59),
        (368, 87, 58, -57),
        (396, 80, 56, -55),
        (417, 70, 51, -54),
        (450, 60, 49, -52),
        (466, 58, 48, -52),
        (479, 61, 49, -56),
        (507, 82, 57, -65),
        (537, 100, 70, -73),
        (575, 114, 86, -83),
    ]
)
contour = PchipInterpolator(TORSO[:, 0], TORSO[:, 1:])
support = PchipInterpolator(
    [202, 288, 309, 329, 344, 355, 366, 372, 381, 390, 398, 407, 417, 436, 575],
    [0, 0, 12, 32, 45, 49.2, 51, 51.4, 50, 46, 40, 24, 9, 0, 0],
)


def neckline(a):
    a = np.abs(a)
    return np.interp(
        a,
        [0, 0.11, 0.24, 0.43, 0.63, 0.77, 0.92, 1.1, 1.34, 1.65, 2.06, 2.63, np.pi],
        [389, 370, 355, 341, 330, 328, 330, 338, 352, 357, 365, 372, 388],
    )


def bottom(a):
    return (
        506
        + 65 * np.maximum(0, 1 - abs(a) / 1.5)
        + 34 * np.maximum(0, 1 - (np.pi - abs(a)) / 1.43)
    )


def clavicle(x):
    return 285 - 10 * smooth(3, 65, abs(x)) + 2 * bell(abs(x), 60, 12)


def torso(a, y, offset=0):
    width, front, back = np.moveaxis(contour(y), -1, 0)
    facing = np.cos(a)
    x = (width + offset) * np.sin(a)
    z = (front + back) / 2 + ((front - back) / 2 + offset) * facing
    x0 = abs(x)
    # A smooth upper slope, separate supported volumes, and a rounded underbust.
    depth = support(y) * (0.865 + 0.278 * bell(x0, 43, 32))
    depth *= smooth(0.07, 0.72, facing) * (1 - 0.32 * bell(x, 0, 11) * bell(y, 350, 48))
    z += depth
    z += (
        4.1 * bell(x0, 39, 31) * bell(y, clavicle(x), 7)
        - 2.2 * bell(x0, 0, 9) * bell(y, 282, 12)
        + 2.3 * bell(x0, 11 + 0.42 * (274 - y), 5.5) * bell(y, 267, 21)
    ) * smooth(0.22, 0.77, facing)
    z += 4.6 * bell(x0, 0, 13) * bell(y, 334, 75) * smooth(0.2, -1, facing)
    z -= (
        5.1
        * bell(x0, 46 + 0.13 * (306 - y), 25)
        * bell(y, 310, 47)
        * smooth(-0.08, -0.73, facing)
    )
    slope = 4.6 * smooth(34, 85, x0) * bell(y, 264, 26)
    return vec(x, y + slope, z)


def complexion(x, y, z):
    front = smooth(-5, 36, z)
    shoulder = bell(abs(x), 39, 32)
    crease = clavicle(x) - y
    light = front * (
        0.12 * bell(crease, 0, 2.9) * shoulder
        + 0.075 * bell(abs(x), 37, 25) * bell(y, 319, 10)
    )
    shade = front * (
        0.19 * bell(crease, 6, 4.5) * shoulder
        + 0.16 * bell(crease, -6, 6) * shoulder
        + 0.24 * bell(x, 0, 9) * bell(y, 282, 7)
        + 0.28 * bell(x, 0, 15) * bell(y, 352, 32)
        + 0.38 * bell(x, 0, 4) * bell(y, 366, 23)
        + 0.19 * bell(abs(x), 35, 29) * bell(y, 343, 17)
    )
    shade += 0.32 * bell(y, 252, 19) + 0.28 * bell(abs(x), 82, 16) * bell(y, 322, 19)
    shade += smooth(257, 306, y) * 0.14 * bell(x, 0, 7) * smooth(-19, -49, z)
    shade += (
        0.12
        * bell(abs(x), 28 + 0.12 * (310 - y), 6)
        * bell(y, 315, 28)
        * smooth(-22, -50, z)
    )
    return np.clip(
        vec(
            1 + light - 0.23 * shade,
            0.95 + light - 0.68 * shade,
            0.95 + light - 0.62 * shade,
        ),
        0,
        1,
    )


def torso_weights(x, y, z):
    ws = trunk(x, y, z)
    support = 0.74 * smooth(292, 354, y) * smooth(418, 379, y) * smooth(36, 99, z)
    for k in ws:
        ws[k] *= 1 - support
    left = smooth(-16, 16, x)
    tip = 0.61 * smooth(69, 97, z) * smooth(8, 26, abs(x))
    for label, portion in [("BustL", left), ("BustR", 1 - left)]:
        ws[label + "0"] = support * portion * (1 - tip)
        ws[label + "1"] = support * portion * tip
    sleeve = (
        smooth(29, 76, abs(x))
        * smooth(246, 270, y)
        * smooth(343, 306, y)
        * smooth(36, 17, z)
    )
    for k in ws:
        ws[k] *= 1 - sleeve
    for s, side in SIDES:
        base = (s * x > 0) * sleeve
        socket = smooth(47, 112, s * x)
        ws[side + "Shoulder"] = base * (1 - socket)
        ws[side + "Deltoid"] = base * socket
    return ws


def shoulder_skin(m):
    # Each opening has a shared boundary loop with the corresponding arm.
    n = 96
    side_width = 8
    top = 13
    bottom_row = top + 8
    y = np.r_[
        np.linspace(203, 233, 4), np.linspace(238, 267, 9), np.linspace(271, 321, 9)
    ]
    a = (np.linspace(0, 1, n + 1) - 0.5) * TAU
    levels = np.vstack(
        [
            np.broadcast_to(y[:, None], (len(y), n + 1)),
            mix(321, neckline(a) + 1, np.linspace(0, 1, 20)[1:, None]),
        ]
    )
    points = torso(a, levels)
    fields = torso_weights(*np.moveaxis(points, -1, 0))
    body = m.grid(
        "Neck and clavicles",
        points,
        "skin",
        fields,
        smooth_group="skin",
        tint=complexion(*np.moveaxis(points, -1, 0)),
    )
    indices = np.arange(points.shape[0] * (n + 1)).reshape(points.shape[:2])
    for s, side in SIDES:
        center = n // 2 + s * n // 4
        first = center - s * side_width
        last = center + s * side_width
        opening = indices[
            top : bottom_row + 1, min(first, last) : max(first, last) + 1
        ].flatten()
        body.faces = body.faces[~np.isin(body.faces, opening).all(axis=1)]
        border = np.r_[
            indices[top:bottom_row, last],
            indices[bottom_row, last:first:-s],
            indices[bottom_row:top:-1, first],
            indices[top, first : last + s : s],
        ]
        start = points.reshape(-1, 3)[border]
        origin = {k: v.ravel()[border] for k, v in fields.items()}
        arm(m, side, s, start, origin)
    used, remap = np.unique(body.faces, return_inverse=True)
    body.faces = remap.reshape(-1, 3)
    body.xyz = body.xyz.reshape(-1, 3)[used]
    body.uv = body.uv.reshape(-1, 2)[used]
    body.tint = body.tint.reshape(-1, 3)[used]
    body.bones = {k: v.ravel()[used] for k, v in body.bones.items()}


def arm(m, side, s, start, origin):
    a = (
        np.interp(np.arange(49), [0, 8, 24, 32, 48], [-1.25, -0.75, -0.25, 0.25, 0.75])
        * np.pi
    )
    dy, dz = -np.sin(a), np.cos(a)
    rows = [start]
    sections = [
        # axial position, center Y,Z, radii
        (107, 298, -8, 27, 29),
        (121, 298, -8, 29.25, 31.25),
        (138, 296, -8, 28, 29.5),
        (158, 294, -8, 26, 27),
        (179, 292, -6, 24, 25.7),
        (196, 292, -5, 24.5, 26),
        (213, 292, -5, 24.3, 25),
        (230, 293, -6, 23, 23),
        (251, 292, -8, 21, 21),
        (269, 291, -10, 19, 19),
        (280, 290, -11, 18, 18),
        (286, 290, -11, 18, 18),
        (290, 290, -11, 19.5, 19),
        (295, 290, -10, 19, 19),
        (302, 290, -8, 18.5, 19),
        (313, 290, -5, 21, 21),
        (330, 290, -4, 23, 22.5),
        (351, 290, -3, 22, 21),
        (377, 290, -3, 19, 17.5),
        (402, 290, -3, 16.5, 15),
        (429, 290, -2, 14, 13),
        (452, 290, -1, 12.5, 12),
        (469, 290, -1, 13, 12),
    ]
    for x, y, z, w, d in sections:
        fullness = bell(x, 191, 44) * np.maximum(0, dz) ** 2
        p = vec(
            s * x,
            y + w * dy - 2.2 * bell(x, 134, 28) * np.maximum(0, -dy),
            z + d * dz + 1.9 * fullness - 1.5 * bell(x, 289, 7) * np.maximum(0, dz),
        )
        if x == 107:
            rows.append(mix(start, p, 0.5) + vec(0, np.minimum(0, dy) * 1.6, 0))
        rows.append(p)
    points = np.array(rows)
    # Smooth the sleeve transition in arc length, holding the shared ring
    # still. Additional stations guard the silhouette under extreme rotation.
    arc = np.r_[
        0, np.cumsum(np.linalg.norm(np.diff(points, axis=0), axis=-1).mean(axis=1))
    ]
    smooth_points = gaussian_filter1d(points, 0.65, axis=0, mode="nearest")
    smooth_points[[0, -1]] = points[[0, -1]]
    sample_arc = np.sort(np.r_[arc, (arc[1:] + arc[:-1]) * 0.5])
    points = CubicSpline(arc, smooth_points, axis=0, bc_type="natural")(sample_arc)
    x, y, z = np.moveaxis(points, -1, 0)
    a = abs(x)
    channels = weights(
        a,
        [
            (side + "Shoulder", 47, 112),
            (side + "Deltoid", 87, 170),
            (side + "UpperArm", 223, 306),
            (side + "Elbow", 274, 359),
            (side + "LowerArm", 310, 382),
            (side + "Pronation", 364, 438),
            (side + "Radius", 449, 478),
            (side + "Hand", 0, 0),
        ],
    )
    bicep = bell(a, 202, 54) * channels[side + "UpperArm"]
    channels[side + "UpperArm"] -= bicep
    channels[side + "Bicep"] = bicep
    fade = smooth(0, 43, sample_arc[:, None])
    for key in dict.fromkeys([*channels, *origin]):
        channels[key] = np.broadcast_to(
            mix(origin.get(key, 0), channels.get(key, 0), fade), x.shape
        )
    warmth = 0.23 * bell(a, 288, 18) * smooth(-8, 13, z) + 0.1 * bell(
        a, 267, 37
    ) * smooth(-8, -20, z)
    warmth += 0.32 * bell(a, 94, 38) * smooth(291, 323, y)
    warmth += 0.1 * bell(a, 164, 17) * smooth(292, 314, y)
    glint = 0.099 * bell(a, 124, 26) * bell(y, 268, 8) + 0.03 * bell(a, 333, 34) * bell(
        y, 274, 11
    )
    tint = vec(
        1 + glint - 0.11 * warmth,
        0.99 + glint - 0.88 * warmth,
        0.99 + glint - 0.72 * warmth,
    )
    tint[0] = complexion(x[0], y[0], z[0])
    m.grid(
        side + " arm",
        points,
        "skin",
        channels,
        reverse=s < 0,
        smooth_group="skin",
        tint=np.clip(tint, 0, 1),
    )


def panel(a, t, pad=0):
    y = mix(neckline(a), bottom(a), t)
    return torso(a, y, pad + 2.2)


def embroidery(m):
    u, v = canvas(1024, 512)
    a = abs(u - 0.5) * TAU
    seam = np.minimum(a, np.pi - a)
    # Fine paired brocade stripes follow the princess seams on each panel.
    division = 0.44 + 0.17 * bell(v, 0.55, 0.3) + 0.12 * (1 - v)
    grain = 0.5 + 0.5 * np.sin(a * 145 + np.sin(v * 26))
    fabric = paint(
        rgb("080817"), "2c2231", 0.21 + 0.46 * bell(seam, 1, 0.36) + 0.055 * grain
    )
    fabric = paint(
        fabric,
        "5a4651",
        0.36 * bell(a, 0.67, 0.33) * bell(v, 0.16, 0.1)
        + 0.28 * bell(seam, 0.22, 0.09) * bell(v, 0.42, 0.4),
    )
    fabric = paint(fabric, "050614", 0.8 * bell(v, 0.35, 0.045) * bell(a, 0.58, 0.8))
    fold = bell(v, 0.126 + 0.02 * np.cos(7 * a), 0.033) * bell(a, 0.72, 0.35)
    fold += bell(v, 0.205 + 0.02 * np.cos(12 * a), 0.012) * bell(a, 1.01, 0.21)
    sheen = bell(seam, 0.36 + 0.07 * bell(v, 0.58, 0.22), 0.052) * bell(v, 0.65, 0.27)
    edge = bell(seam, 0.842 + 0.17 * bell(v, 0.55, 0.27), 0.024) * smooth(0.22, 0.46, v)
    sparkle = bell(v, 0.118 + 0.034 * np.sin(8 * a), 0.011) * bell(a, 0.692, 0.145)
    fabric = paint(
        fabric, "dbd8e8", 0.44 * fold + 0.19 * edge + 0.17 * sheen + 0.43 * sparkle
    )
    piping = (
        bell(seam, division, 0.032) + bell(seam, 0, 0.027) + bell(seam, 1.37, 0.048)
    )
    fabric = paint(fabric, "060513", piping)
    fabric = paint(
        fabric, "bc7142", bell(seam, division + 0.025, 0.008) + bell(seam, 0, 0.009)
    )
    fabric = paint(fabric, "6f111e", 0.75 * bell(seam, 1.36, 0.02))
    fabric = paint(fabric, "eaab62", bell(v, 0.065, 0.005) + bell(v, 0.948, 0.006))
    for pos, sign in [(0.144, 1), (0.892, -1)]:
        # Cut-work on the yoke and hem: leaf, stem, amber pin and paired scallops.
        x = seam - 0.85
        y = (v - pos) * sign
        leaf = abs((x + 0.05) / 0.107) + abs((y - 0.145 * x) / 0.028)
        curl = np.hypot((x - 0.105) * 0.51, y + 0.014)
        motif = (abs(leaf - 1) < 0.17) | (abs(curl - 0.043) < 0.006) & (x > -0.02)
        motif |= (abs(y + 0.038 + 0.016 * np.cos(20 * x)) < 0.005) & (abs(x) < 0.262)
        motif |= np.hypot((x + 0.05) * 0.42, y - 0.145 * x) < 0.012
        fabric = paint(fabric, "f0bb79", motif * 1.0)
    tile(m, "corset", fabric, "leather")


def line(m, name, points, width, pigment, skin=torso_weights, n=6):
    path = np.column_stack([points, np.broadcast_to(width, len(points))])
    m.sweep(name, path, pigment, skin, n=n, rows=len(path) - 1, normal=(0, 0.95, 0.31))


def front_detail(x, y, pad):
    a = np.arcsin(np.clip(x / contour(y)[..., 0], -1, 1))
    p = torso(a, y)
    p[..., 2] += pad
    return p


def brooch(m, title, height, size, depth):
    center = front_detail(0, height, depth)[2]
    tilt = 0.27 if height < 300 else -0.32

    def relief(x, y, z):
        return vec(x * size, height + y * size, center + (tilt * y + z) * size)

    def setting(x, y, z):
        return {"upperChest" if height < 300 else "chest": 1}

    m.jewel(
        title + " mount",
        (0, height, center - 6),
        (8.6 * size, 9.8 * size, 9.4 * size),
        "antique",
        setting,
        n=12,
        rows=7,
    )
    # A cut spinel with two stepped bezels. Use the local surface even where
    # the bodice curves away, rather than suspending the whole setting in air.
    for index, (r, z, color) in enumerate(
        [
            (1.12, 0, "antique"),
            (1, 1.8, "gold"),
            (0.8, 3.3, "brass"),
            (0.65, 4.2, "garnet"),
        ]
    ):
        u, v = rings(12, 4)
        a = u * TAU
        radius = np.interp(v, [0, 0.25, 0.5, 0.75, 1], [0.99, 1, 0.93, 0.71, 0.04])
        shape = 1 / (abs(np.sin(a)) + abs(np.cos(a))) ** 0.69
        x = 10.2 * r * shape * radius * np.sin(a)
        y = 13 * r * shape * radius * np.cos(a)
        lift = np.interp(v, [0, 0.25, 0.5, 0.75, 1], [0, 1.8, 2.45, 3.2, 4.8])
        m.grid(
            title + str(index),
            relief(x, y, z + lift),
            color,
            setting,
            cap="e",
            reverse=True,
        )
    m.jewel(
        title + " flare",
        relief(-1.45, -3.35, 8.35),
        (1.28, 1.85, 0.74),
        "ivory",
        setting,
        n=7,
        rows=4,
    )
    for s, _side in SIDES:
        for i in range(2):
            u = np.linspace(0, 1, 12)
            x = 7.5 + u * (12 + 6 * i)
            y = 2.5 - 5 * i - 12 * u - 2 * np.sin(2 * np.pi * u)
            path = relief(x * s, y, 3.7 + 1.7 * np.sin(np.pi * u))
            line(
                m,
                title + " wing",
                path,
                (1.45 - i * 0.34) * size * (1 - 0.78 * u),
                "champagne",
                setting,
            )
        curve = np.array(
            [(0, 13), (7, 10), (12, 5), (12, -2), (17, 2), (16, 6), (12, 6)]
        )
        line(
            m,
            title + " fleur",
            relief(s * curve[:, 0], curve[:, 1], 4.2),
            1.12 * size,
            "gold",
            setting,
        )


def harness(m, s, side, back):
    # Follow the warped skin patch, sharing exactly its shoulder/bust weights.
    def band(u, v):
        height = mix(255, 365 if back else 339, v)
        angle = 0.54 + 0.32 * smooth(0, 1, v) - 0.15 * bell(v, 0.32, 0.18)
        width = 5.5 + 1.57 * v
        angle += width * np.sin(u * TAU) / contour(height)[..., 0]
        if back:
            angle = np.pi - angle
        return torso(s * angle, height, 1.56 + 1.35 * np.cos(u * TAU))

    u, v = rings(12, 48)
    m.grid(
        side + ("halter back" if back else "halter"),
        band(u, v),
        "onyx",
        torso_weights,
        reverse=bool((s < 0) != back),
        cap="se",
    )
    for u0 in [0.181, 0.819]:
        line(m, side + " strap piping", band(u0, v[:, 0]), 0.53, "antique", n=4)


def bodice(m):
    for s, code in ((1, "L"), (-1, "R")):
        chain(
            m,
            "Bust" + code,
            "upperChest",
            [(s * 37, 352, 42), (s * 37, 366, 93)],
            5,
            0.74,
            8,
            [],
        )
    shoulder_skin(m)
    embroidery(m)
    u, v = rings(112, 38)
    a = (u - 0.5) * TAU
    m.grid("Bodice", panel(a, v), "corset", torso_weights)
    for t, offset, r, color in [
        (0, 1.1, 3.25, "onyx"),
        (0.01, 3.9, 1.85, "champagne"),
        (0.034, 2.5, 1.05, "gold"),
        (0.99, 1.7, 4, "onyx"),
        (0.98, 4.3, 2.5, "gold"),
        (0.956, 3, 1, "champagne"),
    ]:
        line(m, "Bound edge", panel(a[0], t, offset), r, color)
    # High leather neck piece flared into the collarbone.
    u, v = rings(64, 10)
    a = (u - 0.5) * TAU
    y = mix(232 + 11 * bell(a, 0, 0.48), 265 + 12 * bell(a, 0, 0.43), v)
    m.grid("Choker", torso(a, y, 2.5), "patent", torso_weights)
    for row in (0, -1):
        line(m, "Neck trim", torso(a[row], y[row], 3.1), 1.15, "gold")
    for s, side in SIDES:
        for back in (False, True):
            harness(m, s, side, back)
        for k, level in enumerate([424, 469, 512, 542]):
            # Double ram's-horn clasps graduated to the taper of the basque.
            size = [1.22, 0.93, 0.93, 0.77][k]
            horn = np.array(
                [
                    (0, 4),
                    (5, 2),
                    (10, -1),
                    (14, -8),
                    (20, -7),
                    (19, -3),
                    (15, -1),
                    (11, -3),
                    (10, -7),
                    (12, -10),
                ]
            )
            x, y = horn.T * size
            line(
                m,
                f"Scroll {side}{k}",
                front_detail(s * x, y + level, 4.1),
                1.12,
                "gold",
            )
            leaf = np.array([(2, 3.2), (3, -1.2), (1.8, -5.8), (0, -8)])
            x, y = leaf.T * size
            line(
                m,
                f"Leaf {side}{k}",
                front_detail(s * x, y + level, 4.35),
                0.88,
                "champagne",
            )
        for angle in [0.54, 0.9]:
            ts = np.linspace(0.12, 0.918, 32)
            division = angle + 0.17 * bell(ts, 0.55, 0.3) + 0.09 * (1 - ts)
            line(m, "Side boning", panel(s * division, ts, 0.84), 0.94, "brass", n=5)
        for k in range(6):
            edge = 0.205
            t = 0.19 + 0.129 * k
            a = s * (np.pi - edge)
            p = panel(a, t, 1.3)
            m.jewel(
                side + " grommet",
                p,
                (3.15, 3.3, 1.55),
                "gold",
                torso_weights,
                n=9,
                rows=5,
            )
            m.jewel(
                side + " eyelet",
                p + vec(0, 0, -1.08),
                (1.95, 2.01, 1.17),
                "midnight",
                torso_weights,
                n=8,
                rows=5,
            )
        for k in range(5):
            u = np.linspace(0, 1, 9)
            angle = np.pi - 0.205 + 0.41 * u
            t = 0.19 + 0.129 * k + 0.129 * (u if s > 0 else 1 - u)
            rise = (4.7 if s > 0 else 1.72) * np.sin(u * np.pi) ** 1.33
            line(
                m,
                "Corset lacing",
                panel(np.where(angle > np.pi, angle - TAU, angle), t, 1.48 + rise),
                1.42,
                "satin",
            )
    brooch(m, "Necklace ", 267, 0.82, 5.0)
    brooch(m, "Star clasp ", 402, 1.04, 15.0)
    for s, _side in SIDES:
        drop = np.array([(0, 277), (3, 281), (5, 287), (3, 292), (0, 295)])
        line(
            m, "Neck drop", front_detail(s * drop[:, 0], drop[:, 1], 4.1), 0.99, "gold"
        )
    m.jewel(
        "Pendant",
        front_detail(0, 286, 4),
        (2.4, 4.8, 1.5),
        "ruby",
        torso_weights,
        n=7,
        rows=5,
    )
