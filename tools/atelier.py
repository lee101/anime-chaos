"""Celestial costume, replacement body and secondary rig for Mio v2."""

import struct
from math import atan2, cos, hypot, sin, tau

from portrait import portrait

ink = (0.034, 0.018, 0.086)
plum = (0.14, 0.025, 0.14)
violet = (0.35, 0.11, 0.52)
rose = (0.72, 0.044, 0.223)
pink = (1, 0.35, 0.52)
pearl = (1, 0.83, 0.79)
gold = (1, 0.56, 0.13)
ice = (0.14, 0.89, 0.9)
skin = (1, 0.694, 0.53)


def mix(a, b, t):
    return tuple(x + (y - x) * t for x, y in zip(a, b))


def sub(a, b):
    return tuple(x - y for x, y in zip(a, b))


def normal(u, v):
    n = [u[i - 2] * v[i - 1] - u[i - 1] * v[i - 2] for i in range(3)]
    return tuple(x / hypot(*n) for x in n)


def dress(doc, chunks, arrays, panel, star):
    pos, normals, colors, joints, weights, faces = arrays
    springs = []
    doc["extensionsUsed"].append("VRMC_springBone")
    doc["extensions"]["VRMC_springBone"] = {"specVersion": "1.0", "springs": springs}

    def chain(name, parent, base, points, stiffness):
        nodes = []
        for i, p in enumerate(points):
            node = len(doc["nodes"])
            doc["nodes"][parent].setdefault("children", []).append(node)
            doc["nodes"].append({"name": name + str(i), "translation": list(sub(p, base))})
            doc["skins"][0]["joints"].append(node)
            chunks[6] += struct.pack("<16f", 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, *sub((0, 0, 0), p), 1)
            doc["accessors"][6]["count"] += 1
            nodes.append({"node": node, "stiffness": stiffness, "dragForce": 0.48, "hitRadius": 0.025})
            parent, base = node, p
        springs.append({"name": name, "joints": nodes})
        return len(doc["skins"][0]["joints"]) - len(points)

    def surface(n, rows, shape, color, bone, close=True):
        start = len(pos)
        for j in range(rows):
            for i in range(n):
                a = tau * i / n
                pos.append(shape(a, j))
                colors.append(color(a, j) if callable(color) else color)
                b = bone(a, j) if callable(bone) else bone
                u, v, w = b if isinstance(b, tuple) else (b, 0, 0)
                joints.append((u if w < 1 else 0, v if w else 0, 0, 0))
                weights.append((1 - w, w, 0, 0))
        for j in range(rows):
            for i in range(n):
                k = start + j * n + i
                r = start + j * n + (i + 1) % n
                across = sub(pos[r], pos[start + j * n + (i - 1) % n])
                up = sub(pos[k - n if j else k], pos[k + n if j < rows - 1 else k])
                normals.append(normal(across, up))
                if j < rows - 1:
                    faces.extend([(k, k + n, r), (r, k + n, r + n)])

        if close:
            bottom = start + (rows - 1) * n
            for i in range(1, n - 1):
                faces.extend([(start, start + i, start + i + 1), (bottom, bottom + i + 1, bottom + i)])

    def tube(path, color, bone, n=16, horizontal=0):
        def shape(a, j):
            x, y, z, w, d = path[j]
            if horizontal:
                return x, y + horizontal * w * sin(a), z + d * cos(a)
            return x + w * sin(a), y, z + d * cos(a)

        surface(n, len(path), shape, color, bone)

    def oval(x, y, z, w, h, d, color, bone, n=16):
        path = []
        for i in range(11):
            a = 0.008 + (tau / 2 - 0.016) * i / 10
            path.append((x, y + h * cos(a), z, w * sin(a), d * sin(a)))
        tube(path, color, bone, n)

    def band(y, h, w, d, color, bone, x=0, z=0):
        tube([(x, y + h, z, w, d), (x, y, z, w, d)], color, bone, 32)

    portrait(doc, chunks, arrays, surface, mix)
    for s in (-1, 1):
        oval(0.102 * s, 1.568, 0.003, 0.015, 0.028, 0.015, skin, 4)
        oval(0.107 * s, 1.541, 0.016, 0.009, 0.012, 0.01, gold, 4)
        oval(0.107 * s, 1.518, 0.016, 0.006, 0.016, 0.007, ice, 4)

    # Velvet coat, fitted waist and pearl standing collar.
    tube(
        [
            (0, y, 0.027 * sin((1.39 - y) * 13) if 1.04 < y < 1.39 else 0, w, d)
            for y, w, d in [
                (1.42, 0.063, 0.06),
                (1.38, 0.177, 0.094),
                (1.34, 0.232, 0.106),
                (1.29, 0.204, 0.132),
                (1.22, 0.189, 0.139),
                (1.13, 0.158, 0.117),
                (1.05, 0.138, 0.11),
                (0.97, 0.167, 0.136),
                (0.89, 0.18, 0.15),
            ]
        ],
        lambda a, j: mix(ink, plum, 0.45 + 0.45 * cos(4 * a)),
        lambda a, j: (2, 0, max(0, (j - 4) / 4)),
        40,
    )
    for sign in (-1, 1):
        oval(0.193 * sign, 1.329, 0, 0.064, 0.064, 0.067, plum, 2)
    oval(0, 1.45, 0, 0.056, 0.115, 0.058, skin, 3)
    band(1.39, 0.062, 0.066, 0.063, pearl, 3)
    band(1.438, 0.008, 0.067, 0.064, gold, 3)
    band(0.96, 0.075, 0.181, 0.15, ink, 0)
    for y in (0.965, 1.023):
        band(y, 0.008, 0.182, 0.151, gold, 0)
    star(0, 1, 0.16, 0.036, 0)
    for y, z in [(1.08, 0.1), (1.14, 0.123), (1.2, 0.15)]:
        oval(0, y, z, 0.01, 0.01, 0.009, gold, 2)

    # Three nested hems share the same angular pleat phase.
    skirt_start = len(pos)
    for length, width, base, trim in [
        (0.39, 0.378, ink, pearl),
        (0.363, 0.393, violet, ice),
        (0.331, 0.407, rose, gold),
    ]:
        rows = [0, 0.18, 0.44, 0.69, 0.84, 0.91, 0.936, 0.95, 0.99, 1]

        def hem(a, j, rows=rows, width=width, length=length):
            t = rows[j]
            r = 0.179 + (width - 0.179) * t + 0.021 * cos(16 * a) * t
            return r * sin(a), 0.97 - length * t + 0.011 * t * cos(8 * a), r * 0.86 * cos(a)

        def fabric(a, j, trim=trim, base=base, rows=rows):
            if j in (5, 6):
                return trim
            if j >= 8:
                return pearl if base == rose else trim
            return mix(ink, base, (0.63 + 0.34 * cos(16 * a)) * (0.5 + 0.5 * rows[j]))

        surface(128, len(rows), hem, fabric, 0, close=False)
        if base == ink:
            for i in range(128):
                panel([hem(tau * i / 128, 9), (0, 0.665, 0), hem(tau * (i + 1) / 128, 9)], ink, 0)
    for i in range(16):
        a = tau * i / 16
        oval(0.387 * sin(a), 0.698 + 0.01 * cos(8 * a), 0.332 * cos(a), 0.009, 0.012, 0.009, gold, 0, 8)
        for j in range(1, 5):
            b = a + tau * j / 80
            t = 0.785 - 0.053 * sin(tau * j / 10)
            r = 0.18 + 0.228 * t + 0.021 * cos(16 * b) * t
            oval(
                r * sin(b),
                0.97 - t * 0.331 + 0.011 * t * cos(8 * b),
                r * 0.86 * cos(b),
                0.004,
                0.005,
                0.004,
                pearl,
                0,
                6,
            )

    skirt_end = len(pos)

    def cape(a, j):
        t = [0, 0.18, 0.65, 0.82, 0.9, 1][j]
        return (
            (0.077 + 0.158 * t) * sin(a),
            1.425 - t * (0.108 + 0.039 * cos(4 * a) + 0.035 * (1 - cos(a))),
            (0.08 + 0.077 * t) * cos(a),
        )

    surface(64, 6, cape, lambda a, j: [plum, violet, pink, gold, plum, plum][j], 2, close=False)
    star(0, 1.229, -0.165, 0.048, 2, -1)
    oval(0, 1.337, -0.151, 0.029, 0.032, 0.026, gold, 2)
    bow = chain("Ribbon", 2, (0, 1.26, 0), [(0, 1.36, 0.154), (0, 1.21, 0.19)], 3)
    oval(0, 1.342, 0.163, 0.039, 0.042, 0.025, gold, bow)
    oval(0, 1.342, 0.181, 0.028, 0.033, 0.016, ice, bow)
    for s in (-1, 1):
        for side, anchor in [(1, bow), (-1, 2)]:
            tube(
                [
                    (s * 0.018, 1.34, 0.15 * side, 0.009, 0.007),
                    (s * 0.045, 1.34, 0.153 * side, 0.017, 0.01),
                    (s * 0.105, 1.355, 0.142 * side, 0.038, 0.016),
                    (s * 0.132, 1.36, 0.136 * side, 0.042, 0.018),
                    (s * 0.139, 1.36, 0.134 * side, 0.035, 0.012),
                ],
                rose,
                anchor,
                20,
                s,
            )
        tube(
            [
                (0.04 * s, 1.34, 0.137, 0.03, 0.013),
                (0.071 * s, 1.265, 0.196, 0.029, 0.012),
                (0.112 * s, 1.18, 0.19, 0.042, 0.01),
                (0.137 * s, 1.145, 0.159, 0.003, 0.002),
            ],
            pink,
            bow,
        )
        tube(
            [
                (0.026 * s, 1.34, -0.147, 0.025, 0.012),
                (0.066 * s, 1.245, -0.16, 0.026, 0.009),
                (0.102 * s, 1.126, -0.139, 0.037, 0.009),
                (0.125 * s, 1.091, -0.134, 0.002, 0.002),
            ],
            rose,
            2,
        )
        for i in range(10):
            t = i / 9
            oval(
                s * (0.016 + 0.146 * t),
                1.01 - 0.081 * sin(t * 2.6),
                0.16 - 0.056 * t * t + 0.041 * sin(2.6 * t),
                0.009,
                0.009,
                0.009,
                gold,
                0,
                8,
            )

    # Tapered sleeves, five individual glove digits, stockings and shaped boots.
    for s, arm, leg in [(1, 6, 13), (-1, 10, 16)]:
        tube(
            [
                (s * 0.166, 1.34, 0, 0.013, 0.014),
                (s * 0.174, 1.34, 0, 0.039, 0.042),
                (s * 0.194, 1.34, 0, 0.062, 0.067),
                (s * 0.211, 1.34, 0, 0.075, 0.078),
                (s * 0.234, 1.34, 0, 0.085, 0.085),
                (s * 0.282, 1.34, 0, 0.088, 0.088),
                (s * 0.35, 1.34, 0, 0.084, 0.084),
            ],
            plum,
            arm,
            24,
            s,
        )
        oval(0.56 * s, 1.34, 0, 0.065, 0.057, 0.057, ink, arm + 1)
        oval(0.835 * s, 1.34, 0, 0.048, 0.048, 0.045, ink, arm + 2)
        for start, stop, r, endr, c, b in [
            (0.35, 0.374, 0.088, 0.085, gold, arm),
            (0.323, 0.334, 0.09, 0.088, pink, arm),
            (0.374, 0.555, 0.079, 0.055, ink, arm),
            (0.54, 0.763, 0.055, 0.045, ink, arm + 1),
            (0.66, 0.79, 0.057, 0.061, rose, arm + 1),
            (0.77, 0.793, 0.062, 0.063, gold, arm + 1),
            (0.793, 0.815, 0.063, 0.052, pearl, arm + 1),
            (0.784, 0.866, 0.047, 0.042, ink, arm + 1),
        ]:
            tube([(s * start, 1.34, 0, r, r), (s * stop, 1.34, 0, endr, endr)], c, b, 20, s)
        oval(0.88 * s, 1.34, 0, 0.063, 0.046, 0.033, ink, arm + 2)
        for k in range(4):
            oval(
                (0.935 - 0.006 * abs(k - 1)) * s,
                1.309 + k * 0.021,
                0.003,
                0.048 - 0.006 * abs(k - 1),
                0.012,
                0.014,
                ink,
                arm + 2,
                10,
            )
        oval(0.892 * s, 1.319, 0.037, 0.042, 0.018, 0.018, ink, arm + 2)
        x = 0.15 * s
        # One continuous stocking-to-boot surface. The knee weights fade out
        # before the cuff so the thigh cannot rotate through a separate boot.
        rings = [
            (0.93, 0.08, 0.089, ink, 0),
            (0.78, 0.105, 0.111, ink, 0),
            (0.61, 0.093, 0.091, ink, 0),
            (0.524, 0.069, 0.075, ink, 0.05),
            (0.477, 0.064, 0.069, ink, 0.32),
            (0.454, 0.063, 0.069, ink, 0.6),
            (0.427, 0.063, 0.065, ink, 0.95),
            (0.403, 0.062, 0.062, ink, 1),
            (0.399, 0.074, 0.073, gold, 1),
            (0.387, 0.074, 0.074, gold, 1),
            (0.382, 0.072, 0.074, rose, 1),
            (0.369, 0.071, 0.073, rose, 1),
            (0.365, 0.071, 0.073, plum, 1),
            (0.321, 0.074, 0.079, plum, 1),
            (0.272, 0.07, 0.074, plum, 1),
            (0.194, 0.051, 0.057, plum, 1),
            (0.165, 0.05, 0.056, gold, 1),
            (0.155, 0.051, 0.056, gold, 1),
            (0.148, 0.05, 0.055, plum, 1),
            (0.133, 0.049, 0.054, plum, 1),
        ]
        tube(
            [(x, y, 0.011 * blend, w, d) for y, w, d, c, blend in rings],
            lambda a, j, r=rings: r[j][3],
            lambda a, j, r=rings, b=leg: (b, b + 1, r[j][4]),
            32,
        )
        # Fit the heel, instep, toe box, piping and outsole on the same last.
        last = [
            (0.138, 0.011, 0.049, 0.054, plum, 0),
            (0.111, 0.015, 0.053, 0.063, plum, 0.2),
            (0.089, 0.03, 0.054, 0.079, plum, 0.58),
            (0.074, 0.047, 0.057, 0.098, plum, 0.85),
            (0.062, 0.064, 0.06, 0.117, plum, 1),
            (0.052, 0.074, 0.062, 0.129, plum, 1),
            (0.035, 0.077, 0.064, 0.131, ink, 1),
            (0.031, 0.077, 0.064, 0.131, gold, 1),
            (0.026, 0.077, 0.064, 0.131, gold, 1),
            (0.024, 0.077, 0.064, 0.131, ink, 1),
            (0.005, 0.077, 0.062, 0.129, ink, 1),
            (0.002, 0.077, 0.057, 0.123, ink, 1),
        ]
        tube(
            [(x, y, z, w, d) for y, z, w, d, c, blend in last],
            lambda a, j, r=last: r[j][4],
            lambda a, j, r=last, b=leg + 1: (b, b + 1, r[j][5]),
            32,
        )
        star(x, 0.385, 0.09, 0.019, leg + 1)
        star(x, 0.385, -0.067, 0.019, leg + 1, -1)

    # Cap and swept bangs follow the head; the locks have graduated highlights.
    hair_start = len(pos)

    def hair(a, j):
        return mix(rose, pink, 0.34 + 0.13 * cos(3 * a) + 0.07 * cos(9 * a) + 0.16 * sin(j * 0.29))

    def cap(a, j):
        t = 0.02 + (1.07 + 1.21 * min(1, max(0, (1 - cos(a)) * 2))) * j / 16
        return 0.17 * sin(t) * sin(a), 1.626 + 0.177 * cos(t), 0.173 * sin(t) * cos(a) - 0.004

    surface(64, 17, cap, hair, 4)
    for i in range(-8, 9):
        x, z = sin(i * 0.19), -cos(i * 0.19)
        tube(
            [
                (x * 0.115, 1.755, z * 0.118, 0.025, 0.022),
                (x * 0.163 + 0.012 * z, 1.68, z * 0.166, 0.031, 0.026),
                (x * 0.161, 1.568, z * 0.172, 0.033, 0.027),
                (x * 0.136 - 0.018 * z, 1.49, z * 0.149, 0.024, 0.019),
                (x * 0.128 + 0.014 * sin(i * 2), 1.415 + 0.027 * cos(i * 2.8), z * 0.114, 0.001, 0.002),
            ],
            hair,
            4,
            12,
        )
    for i in range(-5, 6):
        x = 0.026 * i
        sweep = 0.022 if i >= -1 else -0.023
        tip = 1.67 + 0.019 * sin(i * 1.44) - 0.069 * (abs(i) / 5) ** 4
        locks = []
        for j in range(20):
            t = j / 19
            arch = t * t * (3 - 2 * t)
            lateral = x * 0.38 - 0.031 + (x * 0.62 + 0.031 + sweep) * arch + sweep * 0.28 * sin(t * tau)
            depth = (0.171 - 0.055 * (i / 5) ** 2) * sin(t * 1.78)
            width = 0.001 + 0.027 * (1 - t * t) ** 0.78
            locks.append((lateral, 1.788 - (1.788 - tip) * t * t, depth, width, 0.001 + 0.018 * (1 - t * t)))
        tube(locks, hair, 4, 12)

    for s in (1, -1):
        tube(
            [
                (0.133 * s, 1.73, 0.055, 0.033, 0.026),
                (0.15 * s, 1.652, 0.082, 0.031, 0.025),
                (0.146 * s, 1.538, 0.083, 0.026, 0.019),
                (0.136 * s, 1.465, 0.107, 0.016, 0.012),
                (0.149 * s, 1.414, 0.084, 0.002, 0.002),
            ],
            hair,
            4,
        )
        oval(0.167 * s, 1.705, -0.025, 0.056, 0.058, 0.056, plum, 4)
        oval(0.167 * s, 1.705, 0.009, 0.042, 0.044, 0.019, gold, 4)
        oval(0.167 * s, 1.705, 0.017, 0.035, 0.037, 0.017, ice, 4)
        star(0.181 * s, 1.714, 0.036, 0.046, 4)
        star(0.181 * s, 1.714, -0.09, 0.041, 4, -1)
        star(0.144 * s, 1.636, 0.109, 0.019, 4)
        oval(0.215 * s, 1.696, -0.067, 0.042, 0.044, 0.043, rose, 4)
        chain_id = chain(
            "TailL" if s == 1 else "TailR",
            4,
            (0, 1.61, 0),
            [
                (0.14 * s, 1.686, -0.05),
                (0.302 * s, 1.453, -0.215),
                (0.33 * s, 1.19, -0.264),
                (0.32 * s, 0.93, -0.28),
            ],
            1.2,
        )
        for k in (-1, 0, 1):

            def lock(a, j, k=k, s=s):
                t = j / 24
                w = (0.001 + 0.052 * sin((t**0.56) * tau / 2)) * (1 if k == 0 else 0.7)
                fan = min(1, 5 * t)
                x = (
                    0.144
                    + 0.15 * (1 - (1 - t) ** 5)
                    + fan * (0.044 * sin(8 * t + k * 0.6) + k * 0.035)
                    - 0.05 * t**4
                )
                return (
                    s * x + w * sin(a),
                    1.68 - 0.765 * t + 0.105 * abs(k) * t,
                    -0.045 - 0.256 * (1 - (1 - t) ** 4) + 0.04 * sin(7 * t + k) * fan + w * cos(a),
                )

            def sheen(a, j, k=k):
                c = mix(rose, pink, 0.52 + 0.41 * cos(4 * a + k))
                return mix(c, mix(violet, ice, max(0, (j - 20) / 4)), (j / 24) ** 2)

            def bind(a, j, chain_id=chain_id):
                t = min(1.999, j / 9)
                b = chain_id + int(t)
                return b, b + 1, t - int(t)

            surface(16, 25, lock, sheen, bind)

    # A hinged field journal sits on a short strap behind the belt.
    for s in (-1, 1):
        oval(0.066 * s, 0.996, -0.17, 0.018, 0.026, 0.042, ink, 0, 12)
    book = chain("Journal", 0, (0, 0.9, 0), [(0, 1.02, -0.18), (0, 0.81, -0.32)], 4)
    for z, w, h, d, c in [
        (-0.258, 0.121, 0.101, 0.032, pearl),
        (-0.294, 0.131, 0.111, 0.008, ink),
        (-0.222, 0.131, 0.111, 0.008, ink),
        (-0.305, 0.113, 0.096, 0.004, gold),
        (-0.311, 0.106, 0.088, 0.004, plum),
    ]:
        y = 0.929
        corners = [(w * i, y + h * j, z + d * k) for i in (-1, 1) for j in (-1, 1) for k in (-1, 1)]
        for face in [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]:
            panel([corners[i] for i in face], c, book)
    oval(0.12, 0.93, -0.257, 0.018, 0.115, 0.05, plum, book)
    for z in (-0.271, -0.26, -0.249):
        panel(
            [(-0.122, 0.838, z), (-0.122, 1.021, z), (-0.122, 1.021, z + 0.002), (-0.122, 0.838, z + 0.002)],
            gold,
            book,
        )
    star(0, 0.932, -0.324, 0.054, book, -1)
    for s in (-1, 1):
        for t in (-1, 1):
            star(0.086 * s, 0.929 + 0.068 * t, -0.318, 0.012, book, -1)
    # Rebase the arm pivots and inverse binds together with the shorter sleeves.
    for i, (x, y, z) in enumerate(pos):
        b = joints[i][0] or joints[i][1]
        if 5 <= b <= 12:
            pos[i] = (0.84 * x, 1.34 + 0.68 * (y - 1.34), 0.68 * z)
        elif b == 4 and i >= hair_start:
            pos[i] = (0.765 * x, 1.606 + 0.84 * (y - 1.62), 0.815 * z)
        elif 13 <= b <= 18:
            s = 1 if b < 16 else -1
            pos[i] = (
                0.107 * s + (0.68 + 0.1 * min(1, max(0, (y - 0.42) / 0.12))) * (x - 0.15 * s),
                y,
                0.72 * z,
            )
        elif b >= 29:
            pos[i] = (0.57 * x, 0.972 + 0.63 * (y - 0.929), -0.19 + 0.53 * (z + 0.258))
        elif b == 19:
            pos[i] = (0.69 * x, 1.319 + 0.8 * (y - 1.34), 0.133 + 0.7 * (z - 0.137))
        elif b in (0, 1, 2, 3):
            pos[i] = (x * 0.85, y, z * 0.88)
    for i in range(5, 19):
        doc["nodes"][i]["translation"][0] *= 0.84 if i < 13 else 0.107 / 0.15
        matrices = bytearray(chunks[6])
        offset = 64 * i + 48
        struct.pack_into(
            "<f",
            matrices,
            offset,
            (0.84 if i < 13 else 0.107 / 0.15) * struct.unpack_from("<f", matrices, offset)[0],
        )
        chunks[6] = bytes(matrices)

    # Other VRM viewers use these spring chains. The WebGPU player instead
    # integrates the denser, coupled fabric grid on the simulation clock.
    spring = doc["extensions"]["VRMC_springBone"]
    spring["colliders"] = [
        {"node": bone, "shape": {"capsule": {"offset": [0, 0, 0], "tail": [0, -0.38, 0], "radius": 0.078}}}
        for bone in [13, 16]
    ] + [{"node": 2, "shape": {"capsule": {"offset": [0, 0.07, 0], "tail": [0, -0.22, 0], "radius": 0.158}}}]
    spring["colliderGroups"] = [{"name": "Legs", "colliders": [0, 1]}, {"name": "Coat", "colliders": [2]}]
    for tail in springs[1:3]:
        tail["colliderGroups"] = [1]
    sectors = 12
    first = len(doc["skins"][0]["joints"])
    for sector in range(sectors):
        a = sector * tau / sectors
        chain(
            f"Hem{sector:02d}_",
            0,
            (0, 0.9, 0),
            [
                (0.148 * sin(a), 0.963, 0.134 * cos(a)),
                (0.237 * sin(a), 0.79, 0.212 * cos(a)),
                (0.336 * sin(a), 0.604, 0.298 * cos(a)),
            ],
            3.4,
        )
        springs[-1]["colliderGroups"] = [0]
    for i in range(skirt_start, skirt_end):
        x, y, z = pos[i]
        if y >= 0.964 or hypot(x, z) < 0.1:
            continue
        phase = (atan2(x, z / 0.89) * sectors / tau + sectors) % sectors
        k = int(phase)
        f = phase - k
        t = max(0, min(1, (0.92 - y) / 0.24))
        a, b = first + 3 * k, first + 3 * ((k + 1) % sectors)
        w = ((1 - t) * (1 - f), (1 - t) * f, t * (1 - f), t * f)
        joints[i] = tuple(j if share > 1e-7 else 0 for j, share in zip((a, b, a + 1, b + 1), w))
        weights[i] = tuple(share if share > 1e-7 else 0 for share in w)

    # Add length above the ankles, preserving the local frames of accessories
    # and expression deltas. Derive joint translations from the new bind poses.
    def height(y):
        return y + 0.155 * max(0, min(1, (y - 0.14) / 0.72))

    for i, (x, y, z) in enumerate(pos):
        pos[i] = x, height(y), z
    matrices = bytearray(chunks[6])
    parents = {child: i for i, node in enumerate(doc["nodes"]) for child in node.get("children", [])}
    levels = {None: 0.0}
    for i, node in enumerate(doc["skins"][0]["joints"]):
        offset = 64 * i + 52
        levels[node] = height(-struct.unpack_from("<f", matrices, offset)[0])
        struct.pack_into("<f", matrices, offset, -levels[node])
        doc["nodes"][node]["translation"][1] = levels[node] - levels[parents.get(node)]
    chunks[6] = bytes(matrices)
