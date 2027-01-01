"""Aster's face: sculpted profile, painted amber irises and a deformable lash line."""

import numpy as np
from scipy.interpolate import PchipInterpolator

from .geometry import TAU, bell, mix, rings, smooth, unit, vec
from .palette import canvas, paint, rgb, tile
from .rig import SIDES, chain

# Height in concept space, half-width, forward extent and nape.
PROFILE = np.array(
    [
        (76, 1, 2, -14),
        (84, 31, 31, -53),
        (104, 54, 54, -80),
        (126, 61.5, 63, -91),
        (152, 62, 67, -94),
        (170, 61, 65.7, -90),
        (183, 57.2, 65, -84),
        (195, 51.1, 64.6, -75),
        (205, 42.75, 63.25, -56),
        (215, 31.75, 62.2, -32),
        (226, 17.8, 58.55, 3),
        (233, 9.4, 56.45, 24),
        (237, 4.76, 54, 36),
        (239, 2.18, 52.4, 42),
        (240, 0.7, 49.3, 47),
    ]
)
profile = PchipInterpolator(PROFILE[:, 0], PROFILE[:, 1:])


def shape(x, y):
    w, front, back = np.moveaxis(profile(np.clip(y, 76, 240)), -1, 0)
    cosine = np.sqrt(np.maximum(0, 1 - (x / w) ** 2))
    # Broad cheek planes, flatter across the eyes than the round back of the head.
    return (front + back) / 2 + (front - back) / 2 * cosine * (
        1 + 0.265 * (1 - cosine**2)
    )


def relief(x, y):
    return (
        bell(x, 0, 5.24) * bell(y, 198.5, 5.4) * 5.46
        + bell(x, 0, 6.6) * bell(y, 190, 15.5) * 5.2
        + bell(x, 0, 13) * bell(y, 216.8, 5.9) * 2.94
        + bell(x, 0, 7.4) * bell(y, 220.4, 2.36) * 1.44
        + bell(x, 0, 12) * bell(y, 231, 5.25) * 1.9
        - bell(abs(x), 27, 15) * bell(y, 176, 9) * 1.8
        + bell(abs(x), 30, 18) * bell(y, 192, 13) * 2.55
        - bell(abs(x), 31, 12) * bell(y, 207, 14) * 0.66
    )


def face_z(x, y):
    return shape(x, y) + relief(x, y)


def cheek_map(m):
    u, v = canvas(824, 512)
    y = 76 + 164 * v
    a = (u - 0.5) * TAU
    x = profile(y)[..., 0] * np.sin(a)
    front = smooth(0.1, 0.8, np.cos(a))
    color = paint(
        rgb("ffdec9"), "c46167", 0.4 * (1 - front) + 0.31 * smooth(222, 242, y)
    )
    hairline = 165 - 7 * bell(abs(x), 29, 14) + 1.87 * np.sin(x * 0.26)
    color = paint(color, "c96368", front * 0.29 * smooth(6, -5, y - hairline))
    color = paint(color, "fff2df", front * 0.32 * bell(x, -7, 21) * bell(y, 193, 18))
    color = paint(
        color,
        "b94854",
        front
        * (
            0.18 * bell(abs(x), 44, 11) * bell(y, 198, 18)
            + 0.36 * bell(x, 0, 3.68) * bell(y, 201.8, 1.32)
            + 0.19 * bell(x, 0, 5.1) * bell(y, 225.5, 1.7)
        ),
    )
    color = paint(
        color,
        "f06c72",
        front
        * (
            0.32 * bell(abs(x), 35, 16) * bell(y, 193.5, 7.8)
            + 0.42 * bell(x, 0, 5) * bell(y, 199, 3.83)
        ),
    )
    color = paint(
        color,
        "af4848",
        front
        * (
            0.26 * bell(x, 3.25, 2.1) * bell(y, 194, 9)
            + 0.18 * bell(abs(x), 10, 4) * bell(y, 218, 1)
        ),
    )
    mouth = 219.4 - 0.61 * bell(abs(x), 4.3, 2.5)
    color = paint(color, "c45d67", front * 0.29 * bell(x, 0, 10.2) * bell(y, mouth, 4))
    color = paint(
        color, "dd5360", front * 0.52 * bell(x, 0, 8.6) * bell(y, 220.4, 2.35)
    )
    color = paint(
        color, "8b3249", front * 0.33 * bell(abs(x), 3.5, 1.6) * bell(y, 201.5, 0.66)
    )
    color = paint(
        color, "f97b7c", front * 0.18 * bell(abs(x), 33, 16) * bell(y, 186, 8)
    )
    # Broken reflected light on the upper cheek, just outside the lower lashes.
    for i in (-1, 0, 1):
        color = paint(
            color,
            "f13749",
            front
            * 0.18
            * bell(abs(x) + 0.46 * (y - 194), 36 + 2.7 * i, 0.38)
            * bell(y, 194, 1.95),
        )
    color = paint(
        color,
        "9a3157",
        front * 0.56 * bell(abs(x), 32, 19) * bell(y, 175 - 0.17 * abs(x), 6),
    )
    color = paint(color, "822142", front * 0.2 * bell(abs(x), 39, 10) * bell(y, 177, 7))
    color = paint(
        color,
        "fffae7",
        front
        * (
            0.89 * bell(x, -1, 1.6) * bell(y, 196.5, 0.92)
            + 0.41 * bell(abs(x), 36, 3.7) * bell(y, 191, 1.0)
            + 0.92 * bell(x, -1.75, 3.6) * bell(y, 221.55, 0.85)
            + 0.68 * bell(x, 2.07, 0.98) * bell(y, 221.1, 0.73)
            + 0.3 * bell(x, -1.7, 1.35) * bell(y, 188, 5)
        ),
    )
    tile(m, "porcelain", color, "face")


def eye_curve(u):
    span = np.maximum(0, np.sin(np.pi * np.clip(u, 0, 1)))
    top = 181.9 - 10.52 * u - 6.64 * span**1.09
    bottom = 181.9 - 9.48 * u + 9.78 * span**0.86
    return top, bottom


def eye_paint(m, side, s):
    u, v = canvas(384, 224)
    top, base = eye_curve(u)
    x = (u - 0.445) * 36.5
    y = mix(top, base, v) - 178.4
    r = np.hypot(x / 10.34, y / 12.33)
    theta = np.arctan2(y, x)
    sclera = paint(
        rgb("ffefe6"),
        "af6571",
        0.67 * bell(v, 0, 0.39) + 0.41 * smooth(0.21, 0.5, abs(u - 0.5)),
    )
    iris = paint(rgb("791327"), "ff8e17", smooth(-4.4, 4.85, y))
    iris = paint(iris, "ffef81", 0.91 * bell(r, 0.7, 0.24) * smooth(-1, 6, y))
    iris = paint(
        iris,
        "ffe796",
        0.54
        * bell(r, 0.65, 0.21)
        * np.maximum(0, np.sin(theta * 21 + np.sin(8 * theta))) ** 6,
    )
    iris = paint(
        iris,
        "ae4013",
        0.33
        * bell(r, 0.68, 0.21)
        * np.maximum(0, np.sin(theta * 37 + 0.23 * np.sin(4 * theta))) ** 5,
    )
    iris = paint(iris, "481327", smooth(0.79, 0.98, r) + 0.62 * smooth(-1, -7, y))
    iris = paint(iris, "1d0827", smooth(0.475, 0.395, np.hypot(x / 7.44, y / 13.1)))
    iris = paint(iris, "ffba32", 0.45 * bell(r, 0.72, 0.21) * smooth(1, 5, y))
    iris = paint(iris, "ffe58d", 0.95 * bell(r, 0.46, 0.05) * smooth(1, 4, y))
    color = paint(sclera, iris, smooth(1.025, 1, r))
    color = paint(color, "441334", 0.49 * smooth(0.34, 0, v))
    color = paint(
        color, "dca4ff", 0.47 * bell(y, -4 + 0.27 * x * s, 1.1) * bell(r, 0.55, 0.27)
    )
    color = paint(
        color, "fff6bc", 0.9 * bell(y, 6.9 - 0.12 * x * s, 0.55) * bell(x, 0, 4.3)
    )
    glow = np.abs((x - 4.75 * s) / 1.55) ** 0.63 + np.abs((y - 3.2) / 2.42) ** 0.63
    color = paint(color, "fffddb", smooth(1.15, 0.82, glow))
    for dx, dy, radius in [
        (-4.93, -2.8, 2.26),
        (-2.35, -5.41, 1),
        (6.7, 4.1, 0.94),
        (1.0, -0.8, 0.4),
    ]:
        color = paint(
            color,
            "fffaf1",
            smooth(radius + 0.28, radius - 0.1, np.hypot(x - dx * s, y - dy)),
        )
    tile(m, side + " iris", color, "eye")


def eye(m, s, side):
    eye_paint(m, side, s)

    # Each expression moves the eyeliner and sclera together.
    def lid(u, v, key):
        x = 10 + 36.5 * u
        top, base = eye_curve(u)
        if key == "blink" or key == "blink" + side.title():
            top = 181.7 - 8 * u + 6.35 * np.sin(u * np.pi)
            base = top + 0.04
        elif key == "happy":
            base -= 3.7 * np.sin(u * np.pi)
            top -= 1.1 * np.sin(u * np.pi)
        elif key == "angry":
            top += 3 * (1 - u) * np.sin(u * np.pi)
        elif key == "sad":
            top -= 2.6 * (1 - u) * np.sin(u * np.pi)
        elif key == "surprised":
            top -= 3.3 * np.sin(u * np.pi)
            base += 1.65 * np.sin(u * np.pi)
        return s * x, mix(top, base, v)

    def feature(name, tile_id, fn, cols, rows):
        u, v = rings(cols, rows)
        part = m.grid(side + " " + name, fn(u, v, None), tile_id, "head", reverse=s < 0)
        for key in (
            "blink",
            "blink" + side.title(),
            "happy",
            "angry",
            "sad",
            "surprised",
        ):
            part.deform(key, fn(u, v, key))
        return part

    def eyeball(u, v, key):
        x, y = lid(u, v, key)
        depth = 0.88 + 1.65 * np.sin(u * np.pi) * np.sin(v * np.pi)
        if key and key.startswith("blink"):
            depth = 0.65
        return vec(x, y, face_z(x, y) + depth)

    surface = feature("eye", side + " iris", eyeball, 28, 12)
    u, v = rings(28, 12)
    for name, horizontal, vertical in [
        ("lookLeft", 1, 0),
        ("lookRight", -1, 0),
        ("lookUp", 0, -1),
        ("lookDown", 0, 1),
    ]:
        shift = horizontal * s * 0.112 * np.sin(np.pi * u)
        vertical_offset = vertical * 0.154 * np.sin(np.pi * v)
        surface.deform(name, eyeball(u + shift, v + vertical_offset, None))

    def lashes(u, v, key):
        x, y = lid(u, 0, key)
        thickness = 0.21 + 3.97 * np.sin(0.73 * np.pi * u) ** 1.09 + 1.44 * u
        if key and key.startswith("blink"):
            thickness *= 0.58
        y += (v - 0.79) * thickness
        return vec(x, y, face_z(x, y) + 1.49)

    feature("lashes", "liner", lashes, 28, 2)

    def lower(u, v, key):
        x, y = lid(u, 1, key)
        y += (v - 0.24) * (0.39 + 1.65 * u**5)
        return vec(x, y, face_z(x, y) + 1.22)

    feature("waterline", "brow", lower, 24, 1)

    for k, (reach, rise, width) in enumerate(
        [(12.4, -7.9, 4.6), (10.2, -2.1, 3.6), (6.1, 3.3, 1.84)]
    ):

        def wing(u, v, key, reach=reach, rise=rise, width=width, k=k):
            x = s * (42.5 + reach * u)
            y = 169.8 + rise * u**1.34 + (v - 0.5) * width * (1 - 0.97 * u) + k * 1.48
            if key and key.startswith("blink"):
                y += 3 - u
            return vec(x, y, face_z(x, y) + 2.4 + 3.2 * u)

        feature("flick" + str(k), "liner", wing, 10, 2)
    for i in range(3):

        def fan(u, v, key, i=i):
            q = 0.65 + 0.091 * i
            x, y = lid(q, 0, key)
            x = x + s * (u * (1.87 + i * 1.28) + (v - 0.5) * (1 - 0.98 * u) * 2.32)
            length = (
                (6.0 + 1.43 * i) if not key or not key.startswith("blink") else -3.7
            )
            y = y - u * (length - 0.62 * bell(u, 0.4, 0.21)) + (v - 0.5) * 0.84
            return vec(x, y, face_z(x, y) + 1.87 + 1.4 * u)

        feature("lash fan " + str(i), "liner", fan, 6, 1)
    for i in range(3):

        def accent(u, v, key, i=i):
            x, y = lid(0.78 + 0.049 * i, 1, key)
            x = x + s * (u * (1.8 + i * 0.22) + (v - 0.5) * (1 - u) * 0.88)
            y = y + u * (1.7 - i * 0.29)
            return vec(x, y, face_z(x, y) + 1.64)

        feature("lash tip" + str(i), "liner", accent, 4, 1)
    u, v = rings(20, 1)

    def arch(key):
        x = s * (9.5 + 35 * u)
        y = 163 - 7.4 * np.sin(np.pi * 0.78 * u) - 1.9 * u
        if key == "angry":
            y += 5.6 * (1 - u) - 1.92 * u
        if key == "sad":
            y -= 6 * (1 - u) - 3 * u
        if key == "happy":
            y -= 1.5
        if key == "surprised":
            y -= 6
        y += (v - 0.5) * (0.14 + 3.6 * np.sin(np.pi * (u**0.68)) ** 0.7)
        return vec(x, y, face_z(x, y) + 1)

    brow = m.grid(side + " brow", arch(None), "brow", "head", reverse=s < 0)
    for key in ["angry", "happy", "sad", "surprised"]:
        brow.deform(key, arch(key))

    def crease(u, v, key):
        x, y = lid(0.08 + 0.81 * u, 0, key)
        y = y - 6.1 - 0.92 * np.sin(u * np.pi) + v * 0.61
        return vec(x, y, face_z(x, y) + 0.68)

    feature("eyelid", "ear", crease, 22, 1)


MOUTH = {
    "neutral": (11.12, 0.45, 1.98),
    "aa": (11.8, 13.5, 0.1),
    "ih": (12, 4, 0.4),
    "ou": (5, 6, 0.1),
    "ee": (13, 6, 1),
    "oh": (7, 11, 0),
    "happy": (13.8, 2.7, 5.4),
    "angry": (9, 0.3, -1.2),
    "sad": (8, 0.22, -2.6),
    "surprised": (5, 5, 0.3),
    "relaxed": (8, 0.22, 2.3),
}


def lips(m):
    u, v = canvas(128, 96)
    edge = (2 * u - 1) ** 2
    pigment = paint(
        rgb("340b2a"), "88203b", 0.91 * bell(v, 0.81, 0.23) * (1 - 0.64 * edge)
    )
    tile(m, "smile", pigment, "lip")
    pearl = paint(rgb("ffeedc"), "bc758f", 0.45 * (1 - v) + 0.44 * edge)
    pearl = paint(pearl, "fffaf2", 0.54 * bell(v, 0.8, 0.21) * bell(u, 0.5, 0.34))
    tile(m, "pearl", pearl, "lip")
    pink = paint(rgb("a53151"), "fa9296", bell(v, 0.61, 0.64) * (1 - 0.84 * edge))
    pink = paint(pink, "fff3c9", 0.63 * bell(v, 0.41, 0.073) * bell(u, 0.39, 0.108))
    tile(m, "rose", pink, "lip")

    def profile(u, v, key, layer):
        width, height, arc = MOUTH[key]
        a = u * 2 - 1
        if layer >= 3:
            a *= 0.925 if layer == 3 else 0.878
        x = a * width
        mid = (
            219
            - arc * a**2
            - (0.81 * a if key == "neutral" else 0)
            - 0.32 * np.sin(4 * a) ** 2
        )
        h = 0.04 + np.sqrt(np.maximum(0, 1 - a**2)) * height
        top = mid - h * 0.36
        if layer == 0:
            y = top + v * h
        elif layer == 1:
            y = top + (v - 0.82) * (0.24 + 0.86 * (1 - a**2))
        elif layer == 2:
            y = top + h + (v - 0.3) * (0.16 + 1.1 * (1 - a**2))
        else:
            # Let the teeth and tongue slide behind the closed lip in the
            # neutral shape. Both shapes follow every viseme and expression.
            visible = smooth(0.92, 2.41, height)
            inset = 0.44 - 0.32 * a**2
            if layer == 3:
                y = top + h * v * (0.058 + 0.178 * inset / 0.44)
            else:
                y = top + h * (0.94 - (1 - v) * inset)
            depth = 0.17 + visible * (0.72 + 0.18 * np.sin(np.pi * v) * (1 - a**2))
            return vec(x, y, face_z(x, y) + depth)
        bow = np.sin(np.pi * v) * (1 - a**2) * (0.34 if layer else 0)
        return vec(x, y, face_z(x, y) + 0.61 + layer * 0.19 + bow)

    for layer, tile_id in enumerate(["smile", "mouth", "lip", "pearl", "rose"]):
        u, v = rings(26, 5 if layer in (0, 3, 4) else 2)
        part = m.grid(
            "lip " + str(layer), profile(u, v, "neutral", layer), tile_id, "head"
        )
        for key in MOUTH:
            if key != "neutral":
                part.deform(key, profile(u, v, key, layer))


def portrait(m):
    cheek_map(m)
    u, v = rings(96, 90)
    a = (u - 0.5) * TAU
    y = 76 + 164 * v
    w, front, back = np.moveaxis(profile(y), -1, 0)
    x = w * np.sin(a)
    z = np.where(
        np.cos(a) >= 0,
        face_z(x, y),
        (front + back) / 2 + (front - back) / 2 * np.cos(a),
    )
    # Deliberately soften facial normals over cheeks to keep the toon shadow continuous.
    normal = unit(
        vec(
            np.sin(a) * (0.84 + 0.11 * bell(y, 200, 11)),
            -(y - 169) / 86 + 0.11 * bell(y, 193, 12),
            np.cos(a),
        )
    )
    m.grid("face", vec(x, y, z), "porcelain", "head", cap="se", normals=normal)
    for s, side in SIDES:
        eye(m, s, side)
        m.jewel(
            side + " ear", (s * 57, 186, -3), (9, 16, 8), "skin", "head", n=14, rows=10
        )
        m.jewel(side + " concha", (s * 63, 185, 0.4), (3.8, 10, 5), "ear", "head")
        helix = [
            (62, 193, -1, 0.6),
            (65.5, 188, -5, 1.75),
            (64.7, 180, -5, 1.7),
            (63.5, 175, -1, 1.58),
            (64.5, 180, 3.7, 1.3),
            (66, 187, 3, 0.48),
        ]
        m.sweep(
            side + " helix",
            [(s * x, h, d, r) for x, h, d, r in helix],
            "skin",
            "head",
            normal=(1, 0, 0),
            n=8,
            rows=16,
        )
        chain(
            m,
            side + "Earring",
            "head",
            [(s * 62, 198, 1), (s * 63, 214, 2)],
            4.3,
            0.42,
            1,
            [],
        )
        drop = side + "Earring0"
        m.sweep(
            side + " clasp",
            [(s * 62, 198, 1, 0.83), (s * 63, 207, 2, 0.99)],
            "gold",
            drop,
            n=8,
            rows=2,
        )
        m.jewel(
            side + " ear stud", (s * 62, 198, 1), (4.3, 4.3, 4.3), "champagne", "head"
        )
        m.jewel(
            side + " drop", (s * 63, 209, 2), (3.1, 6, 3.3), "ruby", drop, n=6, rows=4
        )
        m.jewel(
            side + " seed",
            (s * 63, 215, 2),
            (1.14, 1.29, 1.24),
            "champagne",
            drop,
            n=7,
            rows=4,
        )
        m.jewel(
            side + " earring flare",
            (s * 65.2, 207.5, 4),
            (0.82, 1.03, 0.67),
            "ivory",
            drop,
            n=6,
            rows=3,
        )
    lips(m)
