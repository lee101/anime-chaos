"""Layered indigo locks with a shared longitudinal grain and separate motion chains."""

import numpy as np

from .geometry import TAU, bell, mix, rings, smooth, vec
from .palette import canvas, paint, rgb, tile
from .rig import SIDES, chain, weights


def comb(u, v):
    """Polar flow around the pony tie, shared by the bun sculpt and its grain."""
    a = (u - 0.5) * TAU
    front = smooth(-0.28, 0.57, np.cos(a))
    end = mix(
        2.63 + 0.067 * np.cos(a * 9) + 0.043 * np.sin(a * 15),
        1.29 + 0.057 * np.cos(6 * a),
        front,
    )
    lat = 0.02 + v * end
    x, y, z = np.sin(a) * np.sin(lat), -np.cos(lat), np.cos(a) * np.sin(lat)
    # Change basis on the ellipsoid, so short strands at the back curve
    # continuously into the longer strands pulled from the temples.
    pole = -0.8 * y - 0.6 * z
    azimuth = np.arctan2(0.8 * z - 0.6 * y, x)
    pull = (
        azimuth
        + 0.17 * pole
        + (
            0.057 * np.sin(4 * azimuth + 2.1 * pole)
            + 0.031 * np.sin(7 * azimuth - 3.1 * pole)
        )
    )
    taper = smooth(0.985, 0.74, abs(pole)) * smooth(0.02, 0.5, lat)
    return x, y, z, front, pole, pull, taper


LOCKS = {
    "fringe": (0.473, "24234b", "998ec9"),
    "temple": (0.411, "1b1a40", "8274aa"),
    "fall": (0.38, "242447", "776da5"),
    "plum": (0.53, "2e2345", "995e8b"),
    "night": (0.384, "171631", "53497c"),
    "tuft": (0.423, "211d41", "756eab"),
}


def gloss(part):
    # Place one combed highlight across neighboring locks of different
    # lengths. Warp only the UV distance along each strand; the cross-grain
    # tangent, roots, tips and animated silhouettes stay intact.
    if part.tile not in LOCKS or part.name.startswith("Loop"):
        return
    x, y, z = np.moveaxis(part.xyz, -1, 0)
    pony = part.name.startswith("Pony lock")
    if pony:
        target = 184 + 0.28 * (x - 97) + 0.12 * (z + 140)
    else:
        target = 127.4 - 0.0029 * x * x + 0.032 * x + 0.12 * (z - 61)
    v = part.uv[..., 1]
    y0 = y - target
    cross = (y0[1:] > 0) & (y0[:-1] <= 0)
    j = np.arange(y0.shape[1])
    i = cross.argmax(axis=0)
    t = -y0[i, j] / np.maximum(1e-6, y0[i + 1, j] - y0[i, j])
    at = np.clip((i + t) / (len(y0) - 1), 0.17, 0.85)
    shine = LOCKS[part.tile][0]
    at = np.where(cross.any(axis=0), at, shine)
    ratio = (1 - at) * shine / (at * (1 - shine))
    v[:] = v * ratio / (1 + v * (ratio - 1))


def silk(m):
    for key, (shine, base, glint) in LOCKS.items():
        u, v = canvas(128, 384)
        sheen = 0.63 + 0.37 * np.cos(TAU * (u - 0.5) * 2)
        shaft = v - 0.008 * np.cos(4 * np.pi * u)
        ink = paint(rgb("0c0c20"), base, 0.18 + 0.82 * sheen)
        ink = paint(ink, "443978", 0.22 * smooth(0.52, 1, v))
        ink = paint(ink, "060918", 0.5 * smooth(0.81, 1, v) + 0.28 * bell(v, 0, 0.2))
        fibers = np.maximum(0, np.sin(106 * u + 2 * np.sin(10 * v + 20 * u))) ** 14
        ink = paint(ink, glint, 0.061 * fibers * sheen * bell(v, 0.4, 0.4))
        broken = np.clip(0.73 + 0.28 * np.cos(29 * u) + 0.12 * np.sin(87 * u), 0, 1)
        feather = abs(shaft - shine + 0.003 * np.sin(22 * u)) - 0.003 - 0.0106 * broken
        band = smooth(0.003, -0.002, feather) * (0.22 + 0.415 * broken)
        ink = paint(
            ink,
            glint,
            (
                0.074 * bell(shaft, shine, 0.076)
                + band
                + 0.076 * bell(shaft, shine + 0.024, 0.029) * fibers
            )
            * sheen,
        )
        ink = paint(
            ink, "dfbfee", 0.26 * bell(shaft, shine - 0.02, 0.004) * sheen * broken**4
        )
        if key in ("fringe", "temple", "tuft"):
            glimmer = smooth(0.005, -0.003, abs(shaft - shine + 0.012) - 0.007 * broken)
            ink = paint(ink, "c7a1d8", 0.27 * glimmer * sheen * broken)
        edge = (0.48 + 0.42 * bell(v, shine, 0.2)) * bell(
            u, 0.393, 0.006
        ) + 0.24 * bell(u, 0.6, 0.012)
        tile(m, key, paint(ink, glint, 0.31 * edge), "hair")
    u, v = canvas(512, 256)
    _, _, _, _, pole, w, taper = comb(u, v)
    ridges = (
        0.43 * np.cos(19 * w)
        + 0.32 * np.cos(26 * w + 1.2)
        + 0.25 * np.cos(45 * w + 0.44)
    )
    fiber = np.maximum(0, np.cos(97 * w + np.sin(56 * w + pole))) ** 7
    light = 0.45 + taper * (0.36 * ridges + 0.21 * fiber + 0.14 * np.sin(76 * w))
    base = paint(rgb("0c0b22"), "37305b", light)
    glint = bell(pole + 0.052 * np.sin(11 * w), 0.42, 0.16)
    base = paint(base, "867ab6", taper * glint * (0.15 + 0.21 * fiber + 0.12 * ridges))
    base = paint(base, "121026", 0.83 * smooth(0.77, 1, v))
    tile(m, "crown", base, "hair")


def fringe(m):
    for s, side in SIDES:
        chain(
            m,
            side + "Fringe",
            "head",
            [(s * 15, 113, 67), (s * 13, 165, 73)],
            6.2,
            0.68,
            4,
            ["head"],
        )

    def fringe_skin(x, y, z):
        lift = smooth(107, 157, y)
        split = smooth(-9, 9, x)
        return {
            "head": 1 - lift,
            "leftFringe0": lift * split,
            "rightFringe0": lift * (1 - split),
        }

    groups = [
        (
            "night",
            [
                (1, 75, 34, 6, 3),
                (-18, 88, 61, 19, 10),
                (-30, 117, 70, 19, 9),
                (-38, 149, 62, 11, 7),
                (-31, 161, 61, 0.3, 0.25),
            ],
        ),
        (
            "fringe",
            [
                (4, 74, 43, 4, 3),
                (8, 98, 71, 17.5, 8),
                (10, 127, 77, 15.2, 7),
                (7, 149, 75, 10.4, 5),
                (0.4, 168, 70, 0.28, 0.2),
            ],
        ),
        (
            "temple",
            [
                (-2, 75, 41, 6, 3),
                (-12, 96, 71, 15, 8),
                (-17, 122, 76, 13, 7),
                (-15, 151, 72, 8.3, 6),
                (-5.7, 165, 69, 0.25, 0.22),
            ],
        ),
        (
            "tuft",
            [
                (11, 80, 50, 4, 3),
                (27, 94, 61, 10, 6),
                (32, 121, 68, 10, 8),
                (43, 147, 61, 9, 5),
                (51, 162, 52, 0.25, 0.17),
            ],
        ),
        (
            "night",
            [
                (13, 89, 60, 2, 1),
                (21, 107, 76, 4, 3),
                (17, 138, 78, 5, 4),
                (12, 158, 73, 2.6, 1.7),
                (8, 165, 70, 0.2, 0.2),
            ],
        ),
        (
            "tuft",
            [
                (-2, 78, 53, 2, 1),
                (-16, 105, 77, 4, 3),
                (-24, 138, 74, 3, 2),
                (-23, 152, 71, 0.1, 0.18),
            ],
        ),
        (
            "temple",
            [
                (2, 78, 49, 2, 1),
                (-4, 91, 73, 2.2, 1.6),
                (-5, 118, 82, 1.7, 1.2),
                (-2, 151, 81, 1.3, 0.78),
                (-6, 162, 78, 0.11, 0.11),
            ],
        ),
        (
            "fringe",
            [
                (31, 113, 64, 2, 1),
                (39, 131, 65, 1.9, 1.1),
                (39, 151, 66, 1.1, 0.88),
                (33, 161, 63, 0.11, 0.11),
            ],
        ),
    ]
    groups.extend(
        [
            (
                "temple",
                [
                    (2, 76, 43, 3, 2),
                    (0, 103, 70, 7, 4),
                    (-4, 134, 69, 7, 3),
                    (-1, 158, 70, 2, 1),
                    (-2, 166, 69, 0.16, 0.09),
                ],
            ),
            (
                "tuft",
                [
                    (-5, 77, 41, 2, 1),
                    (-15, 88, 66, 1.9, 1),
                    (-24, 101, 75, 1.7, 1),
                    (-31, 132, 76, 1, 0.64),
                    (-28, 163, 67, 0.13, 0.1),
                ],
            ),
            (
                "tuft",
                [
                    (5, 80, 48, 1, 1),
                    (14, 99, 78, 1.3, 1),
                    (17, 131, 85, 1.2, 0.72),
                    (15, 156, 80, 0.8, 0.53),
                    (4, 172, 72, 0.14, 0.1),
                ],
            ),
            (
                "temple",
                [
                    (-20, 86, 37, 2, 1),
                    (-47, 100, 52, 2.1, 1.6),
                    (-65, 126, 41, 1.65, 1.14),
                    (-77, 135, 34, 1, 0.6),
                    (-86, 132, 27, 0.12, 0.12),
                ],
            ),
        ]
    )
    for i, (pigment, path) in enumerate(groups):
        m.sweep(
            f"Bang {i}",
            path,
            pigment,
            fringe_skin,
            rows=28 if i < 4 else 20,
            n=16 if i < 4 else 10,
        )
    for i, keys in enumerate(
        [
            [
                (-7, 87, 64, 1.3),
                (-19, 101, 72, 2.4),
                (-23, 127, 78, 2.3),
                (-21, 149, 76, 1.42),
                (-14, 164, 66, 0.14),
            ],
            [
                (4, 83, 59, 1.1),
                (7, 101, 79, 2.6),
                (4, 134, 83, 2.13),
                (-1, 151, 79, 1.13),
                (-3.5, 163, 72, 0.15),
            ],
            [
                (19, 94, 60, 1.6),
                (26, 108, 74, 2.65),
                (29, 128, 79, 2.1),
                (27, 144, 73, 1.1),
                (20, 156, 69, 0.23),
            ],
            [
                (-9, 86, 59, 1.7),
                (-31, 104, 69, 3.1),
                (-39, 123, 71, 2.2),
                (-42, 142, 65, 1.47),
                (-39, 153, 61, 0.16),
            ],
        ]
    ):
        m.sweep(
            f"Split {i}",
            keys,
            "fringe" if i % 2 else "night",
            fringe_skin,
            n=8,
            rows=20,
        )
    for s, side in SIDES:
        groups = [
            (
                "fringe",
                [
                    (6, 74, 32, 6, 3),
                    (31, 92, 50, 16, 10),
                    (50, 125, 47, 17, 11),
                    (60, 166, 37, 11, 8),
                    (53, 192, 42, 6, 5),
                    (38, 206, 51, 0.3, 0.2),
                ],
            ),
            (
                "temple",
                [
                    (27, 89, 27, 5, 4),
                    (52, 111, 37, 14, 11),
                    (63, 145, 30, 13, 11),
                    (61, 189, 33, 10, 7),
                    (53, 209, 42, 6, 4),
                    (41, 217, 46, 0.22, 0.3),
                ],
            ),
            (
                "night",
                [
                    (38, 96, 17, 4, 4),
                    (60, 116, 19, 11, 7),
                    (69, 151, 18, 8, 8),
                    (70, 180, 19, 4, 3),
                    (61, 195, 23, 0.15, 0.16),
                ],
            ),
            (
                "temple",
                [
                    (57, 144, 25, 9, 6),
                    (56, 183, 28, 10, 7),
                    (58.5, 221, 32, 8.8, 5.2),
                    (55, 249, 47, 6.91, 3.8),
                    (45.2, 273, 58, 4.93, 3.29),
                    (32.7, 282, 62, 2.75, 1.84),
                    (22.2, 280, 65, 0.18, 0.15),
                ],
            ),
            (
                "tuft",
                [
                    (55, 152, 24, 4, 4),
                    (65, 190, 24, 3.8, 2.8),
                    (64.4, 226, 30, 4.3, 2.6),
                    (57, 260, 54, 3.13, 2),
                    (44, 279, 63, 2.07, 1.1),
                    (31, 288, 66, 0.15, 0.15),
                ],
            ),
            (
                "temple",
                [
                    (53, 123, 51, 3, 2),
                    (66, 145, 41, 3, 1.75),
                    (65, 183, 41, 2.1, 1.4),
                    (52, 196, 49, 1.9, 1),
                    (44, 194, 55, 0.13, 0.12),
                ],
            ),
            (
                "night",
                [
                    (46, 104, 40, 3, 1),
                    (64, 113, 29, 2, 1.75),
                    (78, 133, 22, 1.55, 0.85),
                    (82, 160, 17, 0.74, 0.57),
                    (76, 178, 17, 0.12, 0.1),
                ],
            ),
            (
                "fringe",
                [
                    (54, 173, 29, 2.1, 1.3),
                    (52, 194, 37, 2.48, 1.29),
                    (53, 222, 40, 2.05, 1.3),
                    (49, 247, 49, 1.41, 1.1),
                    (38, 265, 60, 0.92, 0.73),
                    (36, 274, 64, 0.12, 0.11),
                ],
            ),
            (
                "plum",
                [
                    (63, 183, 32, 1.9, 1.5),
                    (68, 210, 30, 1.89, 1.35),
                    (65, 235, 35, 1.42, 1.13),
                    (52, 257, 56, 1.05, 0.86),
                    (45, 263, 61, 0.1, 0.12),
                ],
            ),
        ]
        for k, (pigment, keys) in enumerate(groups):
            name = side + " lock " + str(k)
            path = [(x * s, y, z, w, d) for x, y, z, w, d in keys]
            if k in (3, 4, 7, 8):
                path = [
                    (
                        x + 4.33 * smooth(197, 284, y),
                        y + 3.87 * s * smooth(213, 284, y),
                        z,
                        w,
                        d,
                    )
                    for x, y, z, w, d in path
                ]
            if k < 3:
                skin = "head"
            else:
                skin = lambda x, y, z, side=side: weights(
                    y,
                    [
                        ("head", 179, 209),
                        (side + "Curl0", 213, 252),
                        (side + "Curl1", 0, 0),
                    ],
                )
            m.sweep(
                name,
                path,
                pigment,
                skin,
                n=10,
                rows=22,
                twist=0.66 * s if k in (3, 4) else 0,
            )
        chain(
            m,
            side + "Curl",
            "head",
            [(s * 58, 183, 29), (s * 56, 237, 41), (s * 32, 282, 76)],
            3.7,
            0.56,
            4,
            [],
        )
        # Separate tapered locks break up the hairline as it turns behind
        # the ear; the short edge ends inside the mass, not in a flat ring.
        for k, keys in enumerate(
            [
                [
                    (52, 122, -54, 7, 4),
                    (64, 157, -45, 9, 5),
                    (57, 187, -47, 7, 5),
                    (44, 210, -52, 5, 4),
                    (27, 222, -51, 0.15, 0.15),
                ],
                [
                    (45, 147, -68, 5, 3),
                    (53, 180, -68, 7, 4),
                    (40, 205, -65, 4, 3),
                    (33, 224, -52, 2, 2),
                    (35, 234, -43, 0.15, 0.15),
                ],
                [
                    (57, 147, -48, 4, 2),
                    (67, 171, -31, 3, 2),
                    (59, 199, -41, 2.4, 1.7),
                    (52, 213, -38, 1, 0.7),
                    (44, 218, -25, 0.12, 0.12),
                ],
            ]
        ):
            m.sweep(
                side + " nape " + str(k),
                [(s * x, y, z, w, d) for x, y, z, w, d in keys],
                "temple" if k != 1 else "night",
                "head",
                n=9,
                rows=14,
            )


def pony(m):
    contacts = [
        "upperChest",
        "spine",
        "leftUpperArm",
        "rightUpperArm",
        "leftLowerArm",
        "rightLowerArm",
    ]
    path = np.array(
        [
            (12, 69, -68),
            (66, 104, -109),
            (98, 202, -150),
            (175, 281, -165),
            (208, 357, -159),
            (183, 430, -142),
        ]
    )
    chain(m, "Pony", "head", path, 1.85, 0.43, 19, contacts)
    chain(m, "Veil", "Pony0", path[1:] + [9, 0, -12], 1.48, 0.39, 13, contacts)
    chain(m, "Fan", "Pony0", path[1:] + [12, 0, 14], 2.13, 0.47, 12, contacts)

    def tail_skin(x, y, z, group):
        links = [
            "Pony" + str(i + 1) if group == "Pony" else group + str(i) for i in range(4)
        ]
        binding = weights(
            y,
            [
                ("Pony0", 91, 148),
                (links[0], 167, 224),
                (links[1], 236, 320),
                (links[2], 308, 391),
                (links[3], 0, 0),
            ],
        )
        # Paint the root by distance from the elastic. A vertical ramp
        # would pinch the outer arc as it loops back over the crown.
        near = np.sqrt((x - 10) ** 2 + (0.9 * (y - 67)) ** 2 + (z + 64) ** 2)
        hold = (1 - smooth(6, 63, near)) * binding["Pony0"]
        binding["head"] = hold
        binding["Pony0"] -= hold
        return binding

    locks = [
        (
            "night",
            [
                (1, 67, -55, 15, 12),
                (29, 43, -103, 31, 29),
                (66, 72, -124, 29, 31),
                (75, 144, -138, 29, 24),
                (94, 228, -158, 28, 24),
                (143, 262, -169, 28, 22),
                (196, 298, -154, 24, 22),
                (199, 359, -143, 16, 13),
                (162, 395, -135, 11, 9),
                (146, 386, -137, 0.25, 0.25),
            ],
        ),
        (
            "fall",
            [
                (6, 71, -60, 16, 16),
                (40, 42, -78, 25, 24),
                (74, 69, -93, 27, 24),
                (84, 149, -101, 32, 23),
                (111, 213, -108, 26, 18),
                (163, 256, -111, 21, 18),
                (219, 299, -112, 22, 20),
                (229, 348, -115, 17, 17),
                (212, 392, -109, 12, 10),
                (187, 428, -112, 8, 5),
                (200, 446, -117, 0.15, 0.16),
            ],
        ),
        (
            "temple",
            [
                (2, 66, -63, 14, 12),
                (28, 38, -84, 21, 19),
                (54, 66, -91, 22, 20),
                (61, 147, -100, 23, 20),
                (77, 211, -106, 20, 16),
                (112, 256, -120, 12, 11),
                (165, 284, -119, 8, 6),
                (194, 319, -116, 0.22, 0.16),
            ],
        ),
        (
            "tuft",
            [
                (5, 58, -68, 11, 8),
                (33, 31, -88, 14, 9),
                (68, 53, -96, 19, 14),
                (88, 104, -116, 16, 11),
                (108, 187, -139, 15, 13),
                (145, 226, -148, 11, 10),
                (189, 270, -143, 9, 8),
                (197, 305, -137, 4, 4),
                (186, 332, -130, 0.15, 0.12),
            ],
        ),
        (
            "plum",
            [
                (37, 45, -109, 8, 7),
                (73, 86, -139, 13, 8),
                (101, 158, -141, 11, 9),
                (123, 225, -146, 9, 8),
                (192, 271, -156, 11, 7),
                (218, 317, -158, 12, 9),
                (201, 380, -145, 11, 10),
                (176, 410, -124, 6, 5),
                (194, 441, -104, 0.2, 0.2),
            ],
        ),
        (
            "night",
            [
                (37, 40, -97, 5, 4),
                (76, 71, -105, 7, 5),
                (111, 149, -102, 5, 4),
                (150, 203, -100, 5, 4),
                (213, 242, -95, 4, 4),
                (238, 286, -96, 3, 3),
                (221, 324, -103, 0.1, 0.12),
            ],
        ),
        (
            "temple",
            [
                (113, 226, -124, 7, 5),
                (163, 250, -101, 10, 7),
                (217, 274, -97, 7, 5),
                (253, 320, -96, 6, 5),
                (246, 361, -94, 4, 3),
                (216, 391, -108, 0.2, 0.12),
            ],
        ),
    ]
    locks.extend(
        [
            (
                "fringe",
                [
                    (14, 57, -93, 3, 2),
                    (76, 68, -101, 5, 3),
                    (119, 158, -123, 4, 3),
                    (155, 217, -129, 3.2, 2),
                    (228, 268, -140, 2.5, 2),
                    (240, 314, -141, 1.8, 1),
                    (221, 337, -141, 0.13, 0.15),
                ],
            ),
            (
                "tuft",
                [
                    (61, 89, -129, 5, 3),
                    (72, 159, -149, 8, 5),
                    (77, 218, -153, 6, 4),
                    (115, 260, -165, 5, 4),
                    (182, 291, -160, 5, 3),
                    (173, 323, -168, 4, 2),
                    (136, 328, -161, 2, 1),
                    (121, 313, -160, 0.16, 0.11),
                ],
            ),
            (
                "plum",
                [
                    (148, 260, -164, 8, 5),
                    (192, 281, -168, 9, 5),
                    (210, 323, -164, 9, 6),
                    (189, 368, -152, 8, 4.5),
                    (177, 425, -132, 5, 4),
                    (195, 450, -128, 3, 2),
                    (219, 446, -122, 0.2, 0.1),
                ],
            ),
            (
                "temple",
                [
                    (106, 168, -117, 2, 2),
                    (137, 211, -124, 3, 1.5),
                    (211, 262, -109, 4, 2),
                    (242, 313, -111, 3, 2),
                    (221, 370, -108, 2, 2),
                    (220, 406, -115, 1.7, 1.3),
                    (238, 416, -117, 0.1, 0.1),
                ],
            ),
        ]
    )
    groups = [
        "Veil",
        "Pony",
        "Pony",
        "Pony",
        "Veil",
        "Fan",
        "Fan",
        "Fan",
        "Veil",
        "Veil",
        "Fan",
    ]
    for k, (color, points) in enumerate(locks):

        def deform(x, y, z, group=groups[k]):
            return tail_skin(x, y, z, group)

        sculpt = []
        for x, y, z, r, d in points:
            depth = z - 31 * smooth(70, 172, y)
            height = y + 11 * bell(y, 53, 41)
            taper = mix(0.738, 1, smooth(49, 145, y))
            x = x * (1 - 0.083 * bell(y, 72, 63))
            sculpt.append((x, height, depth, r * taper, d * taper))
        m.sweep(
            "Pony lock " + str(k),
            sculpt,
            color,
            deform,
            n=12 if k < 7 else 8,
            rows=5 * (len(points) - 1),
            twist=0.46,
        )
    for i, x in enumerate([-14, -2, 12]):
        m.sweep(
            f"Loop {i}",
            [
                (x, 86, -46, 11, 9),
                (x + 3, 56, -54, 11, 11),
                (x + 12, 40, -66, 12, 9),
                (x + 26, 40, -84, 10, 8),
                (x + 36, 61, -100, 9, 7),
            ],
            "tuft",
            "head",
            normal=(1, 0, 0),
            n=12,
            rows=18,
        )


def upsweep(m):
    u, v = rings(96, 44)
    x, y, z, front, _, w, taper = comb(u, v)
    r = 1 + (0.011 * np.cos(19 * w) + 0.006 * np.cos(26 * w + 1.2)) * taper
    edge = 1 - smooth(0.74, 1, v) * mix(0.12, 0.27, front)
    m.grid(
        "hairline",
        vec(71 * x * r * edge, 150 + 85 * y * r, 97 * z * r * edge - 14),
        "crown",
        "head",
        cap="s",
    )
    m.sweep(
        "Knot",
        [
            (1, 87, -55, 17, 18),
            (6, 74, -65, 23, 22),
            (10, 66, -74, 24, 21),
            (16, 55, -90, 17, 19),
        ],
        "night",
        "head",
        normal=(1, 0, 0),
        n=18,
        rows=12,
    )


def coronet(m):
    # A backed circlet seats the stone on the hairline; the asymmetric moon
    # arcs toward the tied side of the ponytail.
    band = np.array(
        [
            (0, 65, 43),
            (15, 66, 37),
            (29, 70, 25),
            (36.5, 76, 3),
            (36, 75, -18),
            (29, 71, -36),
            (16, 64, -47),
            (0, 62, -49),
        ],
        dtype=float,
    )
    for s, _ in SIDES:
        centers = band * [s, 1, 1]
        for drop, material, w, d in [
            (0, "antique", 2.8, 5.1),
            (-4.0, "gold", 2.4, 1.48),
            (3.6, "champagne", 2.1, 1.12),
        ]:
            m.sweep(
                "Circlet",
                [(*p, w, d) for p in centers + [0, drop, 0]],
                material,
                "head",
                normal=(0, 1, 0),
                rows=25,
                n=8,
            )

        def path(keys, s=s):
            return [(x * s, y, z, *r) for x, y, z, *r in keys]

        for i in range(2):
            m.sweep(
                "Feather",
                path(
                    [
                        (6, 65 + i * 3, 44, 1.65, 1.6),
                        (17, 60 + i * 5, 40, 2.48, 1.55),
                        (26 + i * 4, 52 + i * 7, 34, 2.43 - i * 0.65, 1.23),
                        (34 + i * 5, 49 + i * 9, 26, 1.45 - i * 0.35, 0.92),
                        (41 + i * 5, 51 + i * 10, 12, 0.14, 0.1),
                    ]
                ),
                "gold" if i == 0 else "champagne",
                "head",
                rows=15,
            )
        m.sweep(
            "Tiara bezel",
            path(
                [
                    (0, 48, 45, 2.3),
                    (6, 54, 46, 2.2),
                    (13.3, 61, 46, 2.55),
                    (7.2, 67, 47, 2.25),
                    (0, 74, 48, 1.86),
                ]
            ),
            "gold",
            "head",
            rows=14,
            n=8,
        )
        m.sweep(
            "Bezel catch",
            path(
                [
                    (0, 48, 47, 0.38),
                    (6, 54, 48, 0.86),
                    (13.3, 61, 48, 0.72),
                    (7.2, 67, 49, 0.65),
                    (0, 74, 50, 0.32),
                ]
            ),
            "champagne",
            "head",
            rows=12,
            n=6,
        )
        m.jewel("Crest pearl", (s * 18, 64, 42), (2.21, 2.25, 2.3), "ruby", "head")
        m.jewel("Temple rivet", (s * 37, 73, 14), (2.35, 2.8, 3.2), "gold", "head")

    moon = [
        (5, 58, 36, 2.7, 1.9),
        (9, 47, 29, 3.95, 2.3),
        (18, 38, 21, 3.18, 1.94),
        (30, 33, 9, 1.96, 1.28),
        (41, 33, -7, 0.17, 0.15),
    ]
    m.sweep("Crescent", moon, "gold", "head", n=12, rows=21)
    m.sweep(
        "Moonlight",
        [(x, y - 1.3, z + d * 0.93, w * 0.34, 0.47) for x, y, z, w, d in moon],
        "champagne",
        "head",
        n=6,
        rows=16,
    )
    m.jewel(
        "Tiara stone", (0, 61, 47), (10.6, 11.7, 6.3), "garnet", "head", n=6, rows=4
    )
    m.jewel(
        "Stone light", (-3.2, 57, 53), (1.54, 2.06, 0.62), "ivory", "head", n=6, rows=4
    )
    m.jewel(
        "Stone fire", (2.7, 65.4, 52.7), (2.84, 2.43, 0.76), "ruby", "head", n=6, rows=3
    )


def hair(m):
    start = len(m.parts)
    silk(m)
    upsweep(m)
    fringe(m)
    pony(m)
    for part in m.parts[start:]:
        gloss(part)
    coronet(m)
