"""Articulated hands, shins, ankle straps and the fitted underlayer."""

import numpy as np

from .geometry import TAU, bell, rings, smooth, vec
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
    base = paint(
        base, "7c645d", 0.23 * bell(u, 0.458 + warp, 0.023) * bell(v, 0.25, 0.41)
    )
    tile(m, "smoke", base, "sock")


def leg(m, s, side):
    thigh = side + "UpperLeg"
    shin = side + "LowerLeg"
    ankle = side + "Foot"

    def legs(x, y, z):
        skin = weights(
            y,
            [
                (thigh, 801, 881),
                (side + "Knee", 883, 967),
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
            (61, 760, 9, 47, 51),
            (58, 799, 10, 41, 46),
            (53, 839, 13, 35, 39),
            (50, 864, 14, 32.6, 35),
            (49, 882, 16, 33, 35),
            (48, 899, 13, 32, 34),
            (48, 918, 5, 33, 36),
            (49, 947, -6, 36, 40),
            (50, 976, -11, 37, 41),
            (50, 1000, -13, 35, 38),
            (48, 1034, -14, 31, 33),
            (45, 1086, -15, 24, 27),
            (43, 1134, -17, 18.7, 21),
            (43, 1156, -17, 18.3, 21),
            (43, 1186, -16, 19, 22),
        ],
        "smoke",
        37,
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
    def shoe(name, keys, color, rows=12):
        from .geometry import curve

        u, v = rings(24, rows)
        a = TAU * (u - 0.5)
        y, z, width, depth, tilt = np.moveaxis(curve(keys, v), -1, 0)
        q = np.radians(tilt)
        x = (43 + smooth(-17, 98, z) * 9) * s + width * np.sin(a)
        p = vec(x, y - np.sin(q) * depth * np.cos(a), z + np.cos(q) * depth * np.cos(a))
        m.grid(side + " " + name, p, color, ankle, cap="se")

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
        27,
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
            (1220, -37, 17, 18, 0),
            (1247, -40, 11, 13, 0),
            (1282, -42, 6.7, 7.5, 0),
            (1319, -43, 5.5, 6, 0),
        ],
        "onyx",
        8,
    )
    shoe(
        "ferrule",
        [(1318, -43, 6.2, 6.7, 0), (1326, -43, 6.2, 6.7, 0), (1328, -43, 5.6, 6.1, 0)],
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
    forearm = side + "LowerArm"

    def palm(x, y, z):
        return weights(abs(x), [(forearm, 440, 478), (hand, 0, 0)])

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
    m.jewel(side + " wrist setting", (s * 452, 274, 6), (8, 4, 7), "champagne", palm)
    m.jewel(side + " wrist stone", (s * 452, 271, 6), (5, 3, 4.7), "ruby", palm)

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
                (start - 0.29 * d, 0.98),
                (start, 1.06),
                (start + d * 0.65, 0.91),
                (middle, 0.93),
                (distal, 0.805),
                (distal * 0.38 + tip * 0.62, 0.74),
                (tip, 0.38),
            ]
        ]
        path = np.array(path)
        path[:, 0] *= s

        def articulate(x, y, z, names=names, keys=keys):
            a, b, c, _ = np.asarray(keys)[:, 0]
            return weights(
                abs(x),
                [
                    (hand, a - 6, a + 5),
                    (names[0], b - 5, b + 4),
                    (names[1], c - 4, c + 4),
                    (names[2], 0, 0),
                ],
            )

        m.sweep(side + finger, path, "patent", articulate, n=8, rows=11)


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
