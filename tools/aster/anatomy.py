"""Articulated hands, shins, ankle straps and the fitted underlayer."""

import numpy as np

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
        0.60 * bell(v, 0.41 + warp, 0.047)
        + 0.27 * bell(v, 0.36 - warp, 0.018)
        + 0.23 * bell(v, 0.95, 0.052),
    )
    streak = bell(u, 0.457 + warp, 0.011 + 0.012 * bell(v, 0.17, 0.11))
    light = smooth(0.46, 0.33, v) + 0.58 * bell(v, 0.594, 0.084)
    base = paint(base, "a58274", 0.29 * streak * light)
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
            share = bell(y, center, radius) * skin[parent]
            skin[side + muscle] = share
            skin[parent] -= share
        return skin

    def sock(name, keys, pigment, rows, **kwargs):
        path = [(s * x, y, z, width, depth) for x, y, z, width, depth in keys]
        m.sweep(side + " " + name, path, pigment, legs, n=24, rows=rows, **kwargs)

    sock(
        "thigh",
        [
            (60, 627, -1, 56, 61),
            (61, 642, 1, 58, 64),
            (62, 667, 4, 57, 61),
            (62, 690, 6, 55.5, 58),
            (62, 701, 7, 53.6, 55),
            (62, 712, 7, 51, 53),
            (62, 731, 7, 50, 52),
        ],
        "skin",
        12,
    )
    sock(
        "shorts",
        [
            (57, 562, 0, 17, 19),
            (58, 581, -1, 39, 41),
            (59, 604, -3, 49, 51),
            (60, 626, -1, 58, 63),
            (61, 644, 1, 60, 66),
        ],
        "midnight",
        12,
    )
    sock(
        "thigh-high",
        [
            (62, 703, 7, 54, 56),
            (62, 723, 8, 52, 54),
            (61, 760, 9, 46.5, 51),
            (58, 799, 10, 40, 45),
            (53, 839, 13, 34, 38),
            (50, 864, 14, 32.5, 35.5),
            (49, 882, 16, 34, 36.5),
            (48, 899, 13, 32.5, 36),
            (48, 918, 5, 32.75, 36),
            (49, 947, -6, 34.5, 39),
            (50, 976, -11, 35.5, 41),
            (50, 1000, -13, 34, 38),
            (48, 1034, -14, 31, 33),
            (45, 1086, -15, 24, 27),
            (43, 1134, -17, 18.7, 21),
            (43, 1156, -17, 18.3, 21),
            (43, 1186, -16, 19, 22),
        ],
        "smoke",
        51,
    )
    sock(
        "welt",
        [
            (62, 701, 7, 54, 56),
            (62, 704, 7, 55, 57),
            (62, 716, 8, 54, 56),
            (62, 725, 8, 53.5, 55),
            (62, 735, 8, 52, 54),
        ],
        "onyx",
        8,
    )
    for y, r in [(706, 55), (722, 54), (731, 53)]:
        sock(
            "seam",
            [(62, y, 7, r + 0.5, r + 2.5), (62, y + 2, 7, r + 0.4, r + 2.4)],
            "patent",
            1,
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
            (1300, 53, 31, 21, 83),
            (1305, 76, 28, 17, 90),
            (1308, 91, 20, 13, 90),
            (1310, 99, 9, 8, 90),
            (1310, 101, 1, 1, 90),
        ],
        "onyx",
        32,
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
    shoe(
        "sole",
        [
            (1315, 60, 29, 42, 0),
            (1321, 60, 29.5, 42, 0),
            (1325, 60, 28, 40, 0),
            (1328, 60, 26, 38, 0),
        ],
        "carmine",
        5,
    )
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
        [(435, 290, -1, 19, 19), (443, 290, -1, 18, 18), (465, 290, -1, 16, 18)],
        "onyx",
    )
    for k, x in enumerate([437, 458]):
        r = 19 - 1.6 * k
        glove("braid", [(x, 290, -1, r + 0.5, 20), (x + 3, 290, -1, r, 20)], "gold")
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
                    (hand, a - 8, a + 8),
                    (names[0], b - 9, b + 7),
                    (names[1], c - 6, c + 6),
                    (names[2], 0, 0),
                ],
            )

        m.sweep(side + finger, path, "patent", articulate, n=10, rows=17)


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
