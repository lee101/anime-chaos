"""Celestial costume, replacement body and secondary rig for Mio v2."""

import struct
from math import cos, hypot, sin, tau

ink = (0.034, 0.018, 0.086)
plum = (0.22, 0.033, 0.18)
violet = (0.35, 0.11, 0.52)
rose = (0.89, 0.075, 0.31)
pink = (1, 0.32, 0.53)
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
    # Keep the source face and all nine sparse morphs in the same local frame.
    first, end, scale = 653, 1342, 0.737
    faces[:] = [tuple(i - first for i in f) for f in faces if first <= min(f) and max(f) < end]
    for field in arrays[:-1]:
        field[:] = field[first:end]
    for i, (x, y, z) in enumerate(pos):
        pos[i] = (x * scale, 1.61 + (y - 1.627) * scale, z * scale - 0.0132)
        if 1160 <= i + first < 1167 or 1299 <= i + first < 1306:
            colors[i] = (1, 0.51, 0.45)
            # Seat the cheek tint against the curved face instead of a flat decal.
            depth = 0.093 + 0.15 * (1 - (x / 0.207) ** 2 - ((y - 1.627) / 0.185) ** 2) ** 0.5
            pos[i] = (x * scale, pos[i][1], (depth + 0.002) * scale - 0.0132)
        if 1028 <= i + first:
            normals[i] = (0, 0, 1)
    remapped = set()
    for i, acc in enumerate(doc["accessors"][7:]):
        sparse = acc["sparse"]
        k = sparse["indices"]["bufferView"]
        if k not in remapped:
            remapped.add(k)
            chunks[k] = b"".join(struct.pack("<H", j - first) for j, in struct.iter_unpack("<H", chunks[k]))
        if i % 2 == 0:
            v = sparse["values"]["bufferView"]
            chunks[v] = b"".join(struct.pack("<f", x * scale) for x, in struct.iter_unpack("<f", chunks[v]))
            axes = list(zip(*struct.iter_unpack("<3f", chunks[v])))
            for key, bound in [("min", min), ("max", max)]:
                acc[key] = [bound(0, *axis) for axis in axes]

    springs = []
    doc["extensionsUsed"].append("VRMC_springBone")
    doc["extensions"]["VRMC_springBone"] = {"specVersion": "1.0", "springs": springs}

    def chain(name, parent, base, points, stiffness):
        nodes = []
        for i, p in enumerate(points):
            node = len(doc["nodes"])
            doc["nodes"][parent].setdefault("children", []).append(node)
            doc["nodes"].append({"name": name + str(i), "translation": sub(p, base)})
            doc["skins"][0]["joints"].append(node)
            chunks[6] += struct.pack("<16f", 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, *sub((0, 0, 0), p), 1)
            doc["accessors"][6]["count"] += 1
            nodes.append({"node": node, "stiffness": stiffness, "dragForce": 0.48, "hitRadius": 0.025})
            parent, base = node, p
        springs.append({"name": name, "joints": nodes})
        return len(doc["skins"][0]["joints"]) - len(points)

    def surface(n, rows, shape, color, bone):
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

    # Velvet coat, fitted waist and pearl standing collar.
    tube(
        [
            (0, y, 0, w, d)
            for y, w, d in [
                (1.42, 0.063, 0.06),
                (1.38, 0.177, 0.094),
                (1.34, 0.232, 0.106),
                (1.29, 0.204, 0.132),
                (1.22, 0.189, 0.139),
                (1.13, 0.158, 0.117),
                (1.05, 0.147, 0.11),
                (0.97, 0.167, 0.136),
                (0.89, 0.18, 0.15),
            ]
        ],
        lambda a, j: mix(ink, plum, 0.45 + 0.45 * cos(4 * a)),
        lambda a, j: (2, 0, max(0, (j - 4) / 4)),
        40,
    )
    oval(0, 1.45, 0, 0.062, 0.132, 0.068, skin, 3)
    band(1.39, 0.062, 0.082, 0.079, pearl, 3)
    band(1.438, 0.008, 0.083, 0.08, gold, 3)
    band(0.96, 0.075, 0.181, 0.15, ink, 0)
    for y in (0.965, 1.023):
        band(y, 0.008, 0.182, 0.151, gold, 0)
    star(0, 1, 0.16, 0.036, 0)
    for y, z in [(1.08, 0.116), (1.14, 0.124), (1.2, 0.141)]:
        oval(0, y, z, 0.01, 0.01, 0.009, gold, 2)

    # Three nested hems share the same angular pleat phase.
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

        surface(128, len(rows), hem, fabric, 0)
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

    def cape(a, j):
        t = [0, 0.18, 0.65, 0.82, 0.9, 1][j]
        return (
            (0.077 + 0.158 * t) * sin(a),
            1.425 - t * (0.108 + 0.039 * cos(4 * a) + 0.035 * (1 - cos(a))),
            (0.08 + 0.077 * t) * cos(a),
        )

    surface(64, 6, cape, lambda a, j: [pearl, pearl, pink, gold, plum, plum][j], 2)
    star(0, 1.229, -0.165, 0.048, 2, -1)
    oval(0, 1.337, -0.151, 0.029, 0.032, 0.026, gold, 2)
    bow = chain("Ribbon", 2, (0, 1.26, 0), [(0, 1.36, 0.154), (0, 1.21, 0.19)], 3)
    oval(0, 1.342, 0.163, 0.042, 0.045, 0.025, gold, bow)
    oval(0, 1.342, 0.181, 0.028, 0.033, 0.016, ice, bow)
    for s in (-1, 1):
        oval(0.074 * s, 1.351, 0.138, 0.066, 0.047, 0.032, rose, bow)
        tube(
            [
                (0.04 * s, 1.34, 0.137, 0.03, 0.013),
                (0.071 * s, 1.265, 0.152, 0.029, 0.012),
                (0.112 * s, 1.18, 0.157, 0.042, 0.01),
                (0.137 * s, 1.145, 0.159, 0.003, 0.002),
            ],
            pink,
            bow,
        )
        oval(0.083 * s, 1.348, 0.169, 0.032, 0.005, 0.004, plum, bow, 12)
        oval(0.074 * s, 1.351, -0.142, 0.07, 0.044, 0.026, rose, 2)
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
                0.157 - 0.063 * t * t + 0.04 * sin(2.6 * t),
                0.009,
                0.009,
                0.009,
                gold,
                0,
                8,
            )

    # Tapered sleeves, five individual glove digits, stockings and shaped boots.
    for s, arm, leg in [(1, 6, 13), (-1, 10, 16)]:
        oval(0.245 * s, 1.34, 0, 0.099, 0.1, 0.096, plum, arm)
        for start, stop, r, endr, c, b in [
            (0.245, 0.357, 0.094, 0.085, plum, arm),
            (0.35, 0.374, 0.088, 0.085, gold, arm),
            (0.323, 0.334, 0.09, 0.088, pink, arm),
            (0.374, 0.555, 0.079, 0.055, ink, arm),
            (0.54, 0.763, 0.055, 0.045, ink, arm + 1),
            (0.66, 0.79, 0.057, 0.082, rose, arm + 1),
            (0.77, 0.793, 0.082, 0.083, gold, arm + 1),
            (0.793, 0.815, 0.083, 0.06, pearl, arm + 1),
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
        oval(x, 0.673, 0, 0.092, 0.31, 0.097, ink, leg)
        oval(x, 0.448, 0, 0.064, 0.082, 0.068, ink, leg + 1)
        tube(
            [
                (x, y, 0.013, w, d)
                for y, w, d in [
                    (0.463, 0.065, 0.066),
                    (0.392, 0.079, 0.08),
                    (0.31, 0.076, 0.081),
                    (0.18, 0.056, 0.063),
                    (0.074, 0.059, 0.07),
                ]
            ],
            plum,
            leg + 1,
            24,
        )
        for y, w, d, c in [
            (0.39, 0.085, 0.088, gold),
            (0.366, 0.084, 0.087, rose),
            (0.159, 0.064, 0.074, gold),
        ]:
            band(y, 0.017, w, d, c, leg + 1, x, 0.013)
        oval(x, 0.082, 0.076, 0.076, 0.075, 0.139, ink, leg + 2, 24)
        oval(x, 0.062, 0.147, 0.077, 0.051, 0.084, plum, leg + 2, 24)
        band(0.009, 0.03, 0.08, 0.15, ink, leg + 2, x, 0.079)
        band(0.035, 0.009, 0.081, 0.151, gold, leg + 2, x, 0.079)
        oval(x, 0.016, 0.079, 0.08, 0.015, 0.15, ink, leg + 2, 24)
        for i in range(3):
            oval(x, 0.212 + 0.051 * i, 0.096, 0.043, 0.006, 0.005, pink, leg + 1, 12)
        star(x, 0.388, 0.112, 0.024, leg + 1)
        star(x, 0.381, -0.08, 0.022, leg + 1, -1)

    # Cap and swept bangs follow the head; the locks have graduated highlights.
    oval(0, 1.593, 0.149, 0.007, 0.009, 0.008, skin, 4, 12)

    def hair(a, j):
        return mix(rose, pink, 0.41 + 0.26 * cos(a * 5) + 0.13 * cos(a * 11))

    def cap(a, j):
        t = 0.02 + (1.07 + 0.96 * min(1, max(0, (1 - cos(a)) * 2))) * j / 16
        return 0.17 * sin(t) * sin(a), 1.626 + 0.177 * cos(t), 0.173 * sin(t) * cos(a) - 0.004

    surface(64, 17, cap, hair, 4)
    for i in range(-4, 5):
        x = 0.032 * i
        z = 0.156 - 0.049 * (i / 4) ** 2
        tip = 1.668 + 0.017 * sin(i * 1.8) - 0.012 * abs(i) / 4
        tube(
            [
                (x * 0.57, 1.794, 0.039, 0.012, 0.014),
                (x * 0.79 - 0.019, 1.761, z * 0.81, 0.036, 0.026),
                (x - 0.014, 1.73, z, 0.032, 0.016),
                (x, 1.703, z + 0.007, 0.03, 0.014),
                (x + 0.013, 1.686, z + 0.006, 0.018, 0.011),
                (x + 0.03, tip, z, 0.001, 0.001),
            ],
            hair,
            4,
        )
        oval(x - 0.007, 1.716 + 0.004 * cos(i), z + 0.02, 0.011, 0.003, 0.002, (1, 0.54, 0.65), 4, 8)
    for s in (1, -1):
        tube(
            [
                (0.133 * s, 1.73, 0.055, 0.033, 0.026),
                (0.15 * s, 1.652, 0.082, 0.031, 0.025),
                (0.146 * s, 1.538, 0.083, 0.026, 0.019),
                (0.128 * s, 1.449, 0.1, 0.002, 0.002),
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
                (0.18 * s, 1.71, -0.06),
                (0.302 * s, 1.453, -0.215),
                (0.33 * s, 1.19, -0.264),
                (0.44 * s, 0.93, -0.28),
            ],
            1.2,
        )
        for k in (-1, 0, 1):

            def lock(a, j, k=k, s=s):
                t = j / 24
                w = (0.002 + 0.057 * sin((t**0.56) * tau / 2)) * (1 if k == 0 else 0.7)
                x = 0.17 + 0.16 * (1 - (1 - t) ** 5) + 0.054 * sin(7 * t + k * 0.6) + 0.105 * t**7 + k * 0.04
                return (
                    s * x + w * sin(a),
                    1.71 - 0.795 * t + 0.105 * abs(k) * t,
                    -0.045 - 0.256 * (1 - (1 - t) ** 4) + 0.04 * sin(7 * t + k) + w * cos(a),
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
        oval(0.078 * s, 0.998, -0.194, 0.017, 0.027, 0.067, ink, 0, 12)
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
        b = joints[i][0]
        if 5 <= b <= 12:
            pos[i] = (0.87 * x, 1.34 + 0.84 * (y - 1.34), 0.84 * z)
        elif b == 4 and i >= end - first:
            pos[i] = (1.1 * x, 1.61 + 1.1 * (y - 1.62), 1.1 * z)
    for i in range(5, 13):
        doc["nodes"][i]["translation"][0] *= 0.87
        matrices = bytearray(chunks[6])
        offset = 64 * i + 48
        struct.pack_into("<f", matrices, offset, 0.87 * struct.unpack_from("<f", matrices, offset)[0])
        chunks[6] = bytes(matrices)
