"""Aster's face: sculpted profile, painted amber irises and a deformable lash line."""

import numpy as np
from scipy.interpolate import PchipInterpolator

from .geometry import TAU, bell, mix, rings, smooth, unit, vec
from .palette import canvas, paint, rgb, tile
from .rig import SIDES

# Height in concept space, half-width, forward extent and nape.
PROFILE = np.array(
    [
        (76, 1, 2, -14),
        (84, 31, 31, -53),
        (104, 54, 54, -80),
        (126, 61.5, 63, -91),
        (152, 62, 67, -94),
        (170, 61, 65.7, -90),
        (183, 57.5, 65, -84),
        (195, 52, 64, -75),
        (205, 44.5, 61.8, -56),
        (215, 35, 61, -32),
        (226, 21, 57.5, 3),
        (233, 11, 57, 24),
        (237, 6, 55, 36),
        (240, 0.6, 50, 48),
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
        bell(x, 0, 5.75) * bell(y, 198, 5.0) * 6.4
        + bell(x, 0, 6.9) * bell(y, 190, 15.5) * 5.8
        + bell(x, 0, 13) * bell(y, 216, 5) * 2.36
        + bell(x, 0, 12) * bell(y, 231, 5.25) * 1.9
        - bell(abs(x), 27, 15) * bell(y, 176, 9) * 1.8
        + bell(abs(x), 31, 15) * bell(y, 190, 8) * 1.8
        - bell(abs(x), 31, 11) * bell(y, 207, 12) * 1.2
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
        rgb("ffe2ce"), "d67d75", 0.36 * (1 - front) + 0.3 * smooth(222, 242, y)
    )
    color = paint(
        color,
        "b94854",
        front
        * (
            0.14 * bell(abs(x), 44, 11) * bell(y, 198, 18)
            + 0.33 * bell(x, 0, 5) * bell(y, 202, 1.4)
        ),
    )
    color = paint(
        color,
        "f06c72",
        front
        * (
            0.23 * bell(abs(x), 35, 15) * bell(y, 193, 7)
            + 0.28 * bell(x, 0, 7) * bell(y, 199, 4)
        ),
    )
    color = paint(
        color,
        "af4848",
        front
        * (
            0.19 * bell(x, 3.6, 2.6) * bell(y, 194, 11)
            + 0.18 * bell(abs(x), 10, 4) * bell(y, 218, 1)
        ),
    )
    color = paint(color, "c44d5f", front * 0.38 * bell(x, 0, 13) * bell(y, 220, 2.8))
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
            + 0.84 * bell(x, -1.6, 3.5) * bell(y, 221, 1.0)
            + 0.3 * bell(x, -1.7, 1.35) * bell(y, 188, 5)
        ),
    )
    tile(m, "porcelain", color, "face")


def eye_curve(u):
    span = np.maximum(0, np.sin(np.pi * np.clip(u, 0, 1)))
    top = 181.7 - 11.1 * u - 5.8 * span**0.87
    bottom = 181.7 - 9.5 * u + 9.95 * span**0.82
    return top, bottom


def eye_paint(m, side, s):
    u, v = canvas(384, 224)
    top, base = eye_curve(u)
    x = (u - 0.455) * 39.2
    y = mix(top, base, v) - 178
    r = np.hypot(x / 9.34, y / 11.65)
    theta = np.arctan2(y, x)
    sclera = paint(
        rgb("fff6eb"),
        "aa687d",
        0.63 * bell(v, 0, 0.34) + 0.32 * smooth(0.29, 0.5, abs(u - 0.5)),
    )
    iris = paint(rgb("761e36"), "ff8d18", smooth(-6, 5, y))
    iris = paint(iris, "ffe278", 0.8 * bell(r, 0.7, 0.2) * smooth(-1, 7, y))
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
    iris = paint(iris, "401529", smooth(0.77, 0.96, r) + 0.7 * smooth(-1, -7, y))
    iris = paint(iris, "280d1d", smooth(0.43, 0.34, np.hypot(x / 7.5, y / 12.5)))
    iris = paint(iris, "ffba32", 0.45 * bell(r, 0.72, 0.21) * smooth(1, 5, y))
    iris = paint(iris, "ffe58d", 0.95 * bell(r, 0.46, 0.05) * smooth(1, 4, y))
    color = paint(sclera, iris, smooth(1.025, 1, r))
    color = paint(color, "441334", 0.43 * smooth(0.37, 0, v))
    for dx, dy, radius in [(-4.2, -2.32, 1.97), (4.2, 3.3, 0.96), (-1.35, -4.65, 0.74)]:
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
        x = 8.5 + 39.2 * u
        top, base = eye_curve(u)
        if key == "blink" or key == "blink" + side.title():
            top = 181 - 8 * u + 5.2 * np.sin(u * np.pi)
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
        thickness = 0.25 + 3.85 * np.sin(0.76 * np.pi * u) ** 0.92 + 0.86 * u
        if key and key.startswith("blink"):
            thickness *= 0.6
        y += (v - 0.79) * thickness
        return vec(x, y, face_z(x, y) + 1.49)

    feature("lashes", "liner", lashes, 28, 2)

    def lower(u, v, key):
        x, y = lid(u, 1, key)
        y += (v - 0.24) * (0.39 + 1.65 * u**5)
        return vec(x, y, face_z(x, y) + 1.22)

    feature("waterline", "brow", lower, 24, 1)

    for k, (reach, rise, width) in enumerate(
        [(12, -6.2, 4.7), (9, -0.7, 3.25), (6, 4.2, 1.6)]
    ):

        def wing(u, v, key, reach=reach, rise=rise, width=width, k=k):
            x = s * (43.9 + reach * u)
            y = 169 + rise * u**1.34 + (v - 0.5) * width * (1 - 0.97 * u) + k * 1.48
            if key and key.startswith("blink"):
                y += 3 - u
            return vec(x, y, face_z(x, y) + 2.4 + 3.2 * u)

        feature("flick" + str(k), "liner", wing, 10, 2)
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
    "neutral": (10.8, 0.32, 1.87),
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
    u, v = canvas(80, 80)
    pigment = paint(
        rgb("581b35"), "ef8082", smooth(0.55, 0.7, v + 0.45 * (u - 0.5) ** 2)
    )
    pigment = paint(pigment, "fff3df", smooth(0.26, 0.14, v + 1.2 * (u - 0.5) ** 2))
    tile(m, "smile", pigment, "lip")

    def profile(u, v, key, layer):
        width, height, arc = MOUTH[key]
        a = u * 2 - 1
        x = a * width
        mid = (
            219
            - arc * a**2
            - (0.68 * a if key == "neutral" else 0)
            - 0.18 * np.sin(4 * a) ** 2
        )
        h = 0.04 + np.sqrt(np.maximum(0, 1 - a**2)) * height
        top = mid - h * 0.36
        if layer == 0:
            y = top + v * h
        elif layer == 1:
            y = top + (v - 0.82) * (0.2 + 1.15 * (1 - a**2))
        else:
            y = top + h + (v - 0.3) * (0.13 + 0.55 * (1 - a**2))
        return vec(x, y, face_z(x, y) + 0.66 + layer * 0.19)

    for layer, tile_id in enumerate(["smile", "mouth", "lip"]):
        u, v = rings(20, 4 if not layer else 1)
        part = m.grid(
            "lip " + str(layer), profile(u, v, "neutral", layer), tile_id, "head"
        )
        for key in MOUTH:
            if key != "neutral":
                part.deform(key, profile(u, v, key, layer))


def portrait(m):
    cheek_map(m)
    u, v = rings(88, 80)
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
    normal = unit(vec(np.sin(a) * 0.9, -(y - 169) / 86, np.cos(a)))
    m.grid("face", vec(x, y, z), "porcelain", "head", cap="se", normals=normal)
    for s, side in SIDES:
        eye(m, s, side)
        m.jewel(
            side + " ear", (s * 57, 186, -3), (9, 16, 8), "skin", "head", n=14, rows=10
        )
        m.jewel(side + " concha", (s * 63, 185, 0.4), (3.8, 10, 5), "warm", "head")
        m.jewel(
            side + " ear stud", (s * 62, 198, 1), (4.3, 4.3, 4.3), "champagne", "head"
        )
        m.jewel(
            side + " drop", (s * 62, 207, 2), (3.2, 6, 3.4), "ruby", "head", n=6, rows=3
        )
    lips(m)
