"""Articulated hands, shins, ankle straps and the fitted underlayer."""

import numpy as np
from scipy.interpolate import PchipInterpolator

from .geometry import TAU, bell, curve, mix, rings, smooth, vec
from .palette import canvas, paint, rgb, tile
from .rig import FINGERS, SIDES, finger_names, weights


def stockings(m):
    u, v = canvas(256, 512)
    warp = 0.004 * np.sin(u * TAU * 2.5 + 1.7 * v)
    base = paint(
        rgb("1a1521"), "352935", 0.64 * bell(u, 0.43, 0.21) + 0.26 * bell(u, 0.74, 0.16)
    )
    base = paint(
        base,
        "080914",
        0.44 * bell(v, 0.417 + warp, 0.052)
        + 0.23 * bell(v, 0.342 - warp, 0.024)
        + 0.23 * bell(v, 0.95, 0.052),
    )
    streak = bell(u, 0.457 + warp, 0.011 + 0.012 * bell(v, 0.17, 0.11))
    light = smooth(0.46, 0.33, v) + 0.58 * bell(v, 0.594, 0.084)
    base = paint(base, "a58274", 0.29 * streak * light)
    base = paint(
        base,
        "b09391",
        0.17 * bell(v, 0.372 + 0.014 * np.cos(TAU * u), 0.033) * bell(u, 0.485, 0.062),
    )
    base = paint(base, "18101c", 0.72 * bell(v, 0, 0.075))
    base = paint(base, "674751", 0.28 * bell(u, 0.013, 0.006))
    tile(m, "smoke", base, "sock")


def leg(m, s, side):
    thigh = side + "UpperLeg"
    shin = side + "LowerLeg"
    ankle = side + "Foot"

    def legs(x, y, z):
        skin = weights(
            y,
            [
                (thigh, 793, 899),
                (side + "Knee", 869, 974),
                (shin, 1138, 1193),
                (ankle, 0, 0),
            ],
        )
        for parent, muscle, center, radius in [
            (thigh, "Quad", 743, 85),
            (shin, "Calf", 991, 71),
        ]:
            anchor = smooth(887, 805, y) if parent == thigh else smooth(886, 969, y)
            share = bell(y, center, radius) * skin[parent] * anchor
            skin[side + muscle] = share
            skin[parent] -= share
        return skin

    def sock(name, keys, pigment, rows, cap=""):
        # Horizontal stations keep the cuff and the leg coaxial. Tilting
        # each ring with the centerline creates creases behind the knee.
        u, v = rings(32, rows)
        levels = np.array(keys)
        stations = levels[:, 1]
        t = np.interp(v, np.linspace(0, 1, len(stations)), stations)
        cx, y, cz, width, depth = np.moveaxis(
            PchipInterpolator(stations, levels)(t), -1, 0
        )
        a = (u - 0.5) * TAU
        dx = np.sin(a)
        dz = np.cos(a)
        x = cx * s + width * dx
        z = cz + depth * dz
        if name == "thigh-high":
            kneecap = bell(y, 882, 20) * np.maximum(dz, 0) ** 5
            tendon = bell(y, 915, 18) * np.maximum(dz, 0) ** 3
            hollow = bell(y, 870, 22) * np.maximum(-dz, 0) ** 3
            z += 2.95 * kneecap - 1.54 * tendon + 3.1 * hollow
            inner = np.maximum(-s * dx, 0) ** 2
            outer = np.maximum(s * dx, 0) ** 2
            x += dx * (
                2.7 * bell(y, 835, 24) * inner
                + 2.9 * bell(y, 963, 41) * inner
                + 2.57 * bell(y, 984, 45) * outer
                - 1.4 * bell(y, 926, 22) * inner
            )
        m.grid(side + " " + name, vec(x, y, z), pigment, legs, cap=cap)

    sock(
        "thigh",
        [
            (60, 627, -1, 56, 61),
            (61, 642, 1, 58, 64),
            (62, 667, 4, 57, 61),
            (62, 689, 6, 56, 58.5),
            (62, 696, 6.5, 55.25, 57.4),
            (62, 701, 7, 53.75, 55.65),
            (62, 708, 7, 52, 54),
        ],
        "skin",
        18,
    )
    sock(
        "shorts",
        [
            (57, 562, 0, 17, 19),
            (58, 581, -1, 39, 41),
            (59, 604, -3, 49, 51),
            (60, 626, -1, 58, 63),
            (61, 644, 1, 60, 66),
            (61, 647, 1.5, 56.75, 62.5),
        ],
        "midnight",
        15,
        cap="s",
    )
    sock(
        "thigh-high",
        [
            (62, 716, 8, 52, 54),
            (62, 729, 8, 51.25, 53.25),
            (62, 736, 8, 51.5, 53.5),
            (61, 760, 9, 46.5, 51),
            (58, 799, 10, 40, 45),
            (53, 839, 13, 34, 38),
            (50, 864, 14, 32.5, 35.5),
            (49, 882, 15, 34, 36),
            (48, 899, 12, 33, 35),
            (48, 918, 5, 32.5, 34),
            (49, 947, -5, 34.5, 38.5),
            (50, 976, -12, 35.5, 42),
            (50, 1000, -14, 34.5, 39.5),
            (48, 1034, -14, 31, 33),
            (45, 1086, -15, 24, 27),
            (43, 1134, -17, 18.7, 21),
            (43, 1156, -17, 18.3, 21),
            (43, 1186, -16, 19, 22),
        ],
        "smoke",
        72,
    )
    sock(
        "welt",
        [
            (62, 700, 7, 53.2, 55.2),
            (62, 701, 7, 54.5, 56.5),
            (62, 704, 7, 55, 57),
            (62, 716, 8, 54.25, 56.25),
            (62, 725, 8, 53.5, 55),
            (62, 732, 8, 52.5, 54.5),
            (62, 734, 8, 51, 53),
        ],
        "onyx",
        12,
    )
    for y, z, r in [(706, 7.25, 55), (726, 8, 53.5)]:
        sock(
            "seam",
            [
                (62, y, z, r - 0.3, r + 1.7),
                (62, y + 0.8, z, r + 0.4, r + 2.4),
                (62, y + 2.1, z, r + 0.38, r + 2.38),
                (62, y + 3, z, r - 0.5, r + 1.5),
            ],
            "patent",
            3,
        )

    # Cross section follows the angle of the instep and levels out beneath the toes.
    def shoe(name, keys, color, rows=12, opening=False):
        u, v = rings(24, rows)
        a = TAU * (u - 0.5)

        def last(t, pad):
            y, z, width, depth, tilt = np.moveaxis(curve(keys, t), -1, 0)
            q = np.radians(tilt)
            x = (43 + smooth(-17, 98, z) * 9) * s + (width + pad) * np.sin(a)
            r = (depth + pad) * np.cos(a)
            return vec(x, y - np.sin(q) * r, z + np.cos(q) * r)

        if opening:
            # A dark stocking across the instep, outlined by the curved
            # edge of the lacquered pump. Share a last with the shoe.
            opening = (
                0.262
                + 0.322 * smooth(-0.51, 0.96, np.cos(a))
                - 0.028 * bell(a, 0, 0.25)
            )
            inner = last(v * 0.651, -0.7)
            m.grid(
                side + " instep",
                inner,
                "smoke",
                ankle,
                uv=(u, 0.87 + 0.13 * v),
                cap="se",
            )
            shell = last(mix(opening, 1, v), 0)
            m.grid(side + " " + name, shell, color, ankle, cap="e")
            for pigment, offset, r in [("onyx", 0, 1.8), ("antique", 0.012, 0.69)]:
                edge = last(opening + offset, 0.6)[0]
                m.sweep(
                    side + " piping",
                    np.column_stack([edge, np.full(len(edge), r)]),
                    pigment,
                    ankle,
                    rows=36,
                    normal=(0, 1, 0.23),
                    n=6,
                )
        else:
            m.grid(side + " " + name, last(v, 0), color, ankle, cap="se")

    shoe(
        "pump",
        [
            (1150, -17, 19, 22, 0),
            (1172, -19, 20, 24, 5),
            (1198, -21, 23, 31, 11),
            (1217, -18, 24, 36, 11),
            (1239, -9, 24, 32, 28),
            (1264, 9, 25, 27, 42),
            (1290, 33, 29, 23, 64),
            (1300, 53, 31.5, 21, 83),
            (1304, 76, 29.5, 18, 90),
            (1308, 91, 21.5, 13.5, 90),
            (1311, 99, 12, 9, 90),
            (1312, 102, 1, 1, 90),
        ],
        "onyx",
        40,
        opening=True,
    )
    shoe(
        "strap",
        [
            (1148, -17, 20, 23, 0),
            (1151, -17, 21, 24, 0),
            (1161, -18, 22, 25, 3),
            (1165, -18, 21, 25, 3),
        ],
        "patent",
        5,
    )
    shoe(
        "heel",
        [
            (1220, -37, 18, 18, 0),
            (1247, -40, 13, 14, 0),
            (1282, -42, 8, 8.5, 0),
            (1319, -41, 6.8, 6.8, 0),
        ],
        "onyx",
        8,
    )
    shoe(
        "ferrule",
        [(1318, -41, 7, 7, 0), (1326, -41, 8.3, 8.3, 0), (1328, -41, 8, 8, 0)],
        "gold",
        3,
    )
    # Follow the downward rake of the instep instead of floating the
    # platform just below the toe. The last four rows are the contact hull
    # also used by the runtime planted-foot solver.
    u, v = rings(32, 8)
    a = (u - 0.5) * TAU
    y, width, depth = np.moveaxis(
        curve(
            [
                (1303, 22, 35),
                (1309, 25.8, 39.5),
                (1313.8, 28.3, 41.5),
                (1316, 29, 42),
                (1318.4, 29.5, 42),
                (1321.921, 29.4, 41.856),
                (1324.299, 28.4, 40.464),
                (1326.31, 27.15, 39.2),
                (1328, 26, 38),
            ],
            v,
        ),
        -1,
        0,
    )
    cx = 43 + smooth(-17, 98, 60) * 9
    z = 60 + depth * np.cos(a)
    x = s * cx + width * np.sin(a)
    y -= 7 * smooth(47, 21, z) * smooth(0.65, 0.06, v)
    tint = 0.57 + 0.43 * bell(v, 0.57, 0.14) - 0.28 * smooth(0.81, 1, v)
    tint *= 0.13 + 0.87 * smooth(0.48, 0.63, v)
    m.grid(side + " sole", vec(x, y, z), "satin", ankle, cap="se", tint=tint[..., None])
    m.jewel(side + " buckle", (s * 56, 1157, 1), (8, 8, 4), "gold", ankle)
    m.jewel(side + " inlay", (s * 56, 1157, 4), (4.6, 5, 2), "onyx", ankle)


def hand(m, s, side):
    hand = side + "Hand"
    forearm = side + "Radius"

    def palm(x, y, z):
        return weights(abs(x), [(forearm, 452, 479), (hand, 0, 0)])

    def glove(name, keys, pigment, n=12):
        path = [(s * x, y, z, r, d) for x, y, z, r, d in keys]
        m.sweep(side + " " + name, path, pigment, palm, n=n, rows=2 * (len(path) - 1))

    glove(
        "glove",
        [
            (437, 290, -2, 16, 16),
            (457, 290, -1, 15, 16),
            (477, 290, -1, 12, 18),
            (491, 290, 0, 11, 22),
            (504, 290, 0, 9, 21),
            (513, 290, 1, 7, 15),
            (518, 290, 3, 5, 8),
        ],
        "patent",
        18,
    )
    glove(
        "cuff",
        [
            (433.4, 290, -1.6, 14, 13.7),
            (435, 290, -1.5, 16.4, 16.2),
            (439, 290, -1.3, 17.8, 17.7),
            (445, 290, -1, 16.95, 17.3),
            (454, 290, -1, 16.3, 17.35),
            (463, 290, -1, 15, 17.8),
            (467, 290, -1, 13, 16.75),
        ],
        "onyx",
        n=24,
    )
    for k, x in enumerate([437, 458]):
        r = 17.85 - 1.33 * k
        glove(
            "braid",
            [
                (x - 0.9, 290, -1, r - 0.9, r - 0.6),
                (x, 290, -1, r + 0.45, r + 1.2),
                (x + 2, 290, -1, r + 0.3, r + 1.35),
                (x + 3, 290, -1, r - 1, r - 0.4),
            ],
            "gold",
            n=24,
        )
    m.jewel(side + " wrist setting", (s * 452, 274, 6), (8, 4, 7), "champagne", forearm)
    m.jewel(side + " wrist stone", (s * 452, 271, 6), (5, 3, 4.7), "ruby", forearm)
    # Three darts run over the back of each glove. Stay on the palm side
    # of the knuckle hinges so they do not stretch into the finger gaps.
    for i in (-1, 0, 1):
        m.sweep(
            side + " dart",
            [
                (s * 465, 275.65, i * 4 - 0.7, 0.39),
                (s * 475, 277.8 + i * i * 0.47, i * 6, 0.96),
                (s * 489, 278.4 + i * i * 0.91, i * 8, 1.13),
                (s * 502, 280.45 + i * i * 0.97, i * 9, 0.63),
                (s * (508 - 2 * i * i), 281.4 + i * i * 1.26, i * 10, 0.25),
            ],
            "piping",
            palm,
            n=6,
            rows=12,
        )

    for finger, keys in FINGERS.items():
        names = finger_names(side, finger)
        start, middle, distal, tip = np.asarray(keys, float)
        d = middle - start
        r = {"Thumb": 7.8, "Index": 5.2, "Middle": 5.5, "Ring": 5, "Little": 4.5}[
            finger
        ]
        path = [
            (*p, r * size, r * 0.93 * size)
            for p, size in [
                (start - 0.33 * d, 0.96),
                (start, 1.074),
                (start + d * 0.62, 0.888),
                (middle, 0.96),
                (middle * 0.44 + distal * 0.56, 0.78),
                (distal, 0.828),
                (distal * 0.38 + tip * 0.62, 0.721),
                (distal * 0.11 + tip * 0.89, 0.54),
                (tip, 0.21),
            ]
        ]
        path = np.array(path)
        path[:, 0] *= s

        def articulate(x, y, z, names=names, keys=keys):
            a, b, c, _ = np.asarray(keys)[:, 0]
            return weights(
                abs(x),
                [
                    (hand, a - 10, a + 10),
                    (names[0], b - 12, b + 10.7),
                    (names[1], c - 8.2, c + 8.6),
                    (names[2], 0, 0),
                ],
            )

        m.sweep(side + finger, path, "patent", articulate, n=12, rows=24)


def limbs(m):
    stockings(m)
    m.sweep(
        "Lined shorts",
        [
            (0, 495, -3, 57, 42),
            (0, 542, -4, 87, 62),
            (0, 575, -5, 99, 68),
            (0, 601, -4, 97, 65),
            (0, 622, -2, 71, 49),
        ],
        "midnight",
        "hips",
        n=40,
    )
    for s, side in SIDES:
        leg(m, s, side)
        hand(m, s, side)
