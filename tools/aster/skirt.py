"""Pressed panels, a bound hem, anchored double swags, and a shared deformation field."""

import numpy as np
from scipy.interpolate import PchipInterpolator

from .geometry import TAU, bell, mix, rings, smooth, vec
from .palette import canvas, paint, rgb, tile
from .rig import HEM_ROWS, PANELS, SIDES, chain, skirt_weights
from .tailor import bottom, panel

WIDTH = PchipInterpolator([0, 0.15, 0.32, 0.5, 0.75, 1], [58, 86, 115, 133, 151, 163])
DEPTH = PchipInterpolator([0, 0.15, 0.32, 0.5, 0.75, 1], [46, 61, 84, 102, 113, 119])


def skirt_xyz(a, t, pad=0):
    a = (a + np.pi) % TAU - np.pi
    k = abs((a / TAU * 10 + 0.5) % 1 - 0.5)
    fold = np.interp(
        k,
        [0, 0.15, 0.30, 0.34, 0.38, 0.42, 0.5],
        [0.55, 0.53, 0.42, 0.22, -0.56, -1, -1],
    )
    # Ease pressed pleats into bias-cut scallops. The back hangs lower;
    # vary the set of each fold, not just the color of the trim.
    tuck = bell(k, 0.352, 0.059) * bell(t, 0.317 + np.cos(a * 3) * 0.074, 0.16)
    bias = 4.25 * np.cos(3 * a + 0.73) + 1.7 * np.sin(7 * a + 0.36)
    offset = (
        fold * (1 + (15 + 2.25 * np.cos(3 * a)) * t**1.5)
        + bias * t * t
        - 3 * tuck
        + pad
    )
    hem = 656 + 23 * np.cos(a) ** 2 - 8 * np.cos(a) + 5.7 * np.sin(3 * a + 0.5)
    y = mix(bottom(a) - 1, hem, t) + (5.75 + 2 * np.sin(5 * a)) * t * fold
    y += t**2 * (4.75 * np.cos(10 * a + 0.5 * np.sin(a)) - 1.7 * bias) + 2.3 * tuck
    distance = (y - 478) / (hem - 478)
    flare = smooth(0, 0.22, t)
    root = panel(a, 1, -1.2)
    x = mix(root[..., 0], WIDTH(distance) * np.sin(a), flare)
    z = mix(root[..., 2], DEPTH(distance) * np.cos(a) - 3, flare)
    sweep = (6.2 * np.sin(2 * a + 0.6) + 3.1 * np.sin(5 * a + 0.12)) * t**1.55
    return vec(
        x + offset * np.sin(a) + sweep * np.cos(a),
        y,
        z + offset * np.cos(a) - sweep * np.sin(a),
    )


def sash(m):
    u, v = canvas(1280, 512)
    x = abs((u * 10 + 0.5) % 1 - 0.5)
    glow = np.interp(
        x,
        [0, 0.17, 0.31, 0.35, 0.39, 0.44, 0.5],
        [0.97, 0.91, 1, 0.83, 0.38, 0.23, 0.2],
    )
    pull = bell(v, 0.47 + 0.28 * np.sin(TAU * x), 0.094) * (1 - smooth(0.1, 0.5, x))
    canvas_color = paint(rgb("65051e"), "e80d27", glow)
    canvas_color = paint(
        canvas_color, "3c041d", 0.46 * pull + 0.24 * bell(x, 0.37, 0.01)
    )
    canvas_color = paint(canvas_color, "ff624a", 0.55 * bell(x, 0.29, 0.015))
    strain = v - 0.48 - 0.26 * np.sin(x * TAU)
    canvas_color = paint(
        canvas_color,
        "ff8d78",
        0.41 * bell(strain, 0.128, 0.054) * bell(x, 0.157, 0.087),
    )
    canvas_color = paint(
        canvas_color,
        "49051b",
        0.36 * bell(strain, -0.118, 0.048) * bell(x, 0.247, 0.127),
    )
    canvas_color = paint(canvas_color, "460417", 0.7 * smooth(0.57, 0.23, v))
    canvas_color = paint(canvas_color, "ff9a63", 0.26 * bell(x, 0.345, 0.012))
    scroll = np.hypot((x - 0.241) * 0.87, v - 0.803)
    ribbon = (0.13 * np.cos(12.4 * x + 0.35)) + 0.844
    leaf = ((x - 0.21) / 0.037) ** 2 + ((v - 0.853 - 0.84 * (x - 0.21)) / 0.022) ** 2
    flare = abs(x - 0.115) / 0.028 + abs(v - 0.88) / 0.044
    edge = (
        (abs(v - 0.943) < 0.009) | (abs(v - 0.964) < 0.004) | (abs(x - 0.335) < 0.006)
    )
    motif = ((abs(scroll - 0.052) < 0.008) & (v < 0.816)) | (leaf < 1) | (flare < 1)
    motif |= (abs(v - ribbon) < 0.009) & (x < 0.225) & (x > 0.035) & (v > 0.79)
    motif |= (abs(v - 0.90 - 0.016 * np.sin(31 * x)) < 0.005) & (x < 0.34)
    canvas_color[edge | motif] = [255, 205, 114]
    canvas_color[v > 0.98] = [61, 8, 26]
    tile(m, "vermillion", canvas_color, "silk")


def skirt(m):
    # One control line on the crown and one in the valley of every pleat.
    for i in range(PANELS):
        a = TAU * ((i / PANELS + 0.5) % 1 - 0.5)
        path = [skirt_xyz(a, t) for t in HEM_ROWS]
        chain(
            m,
            f"Hem{i:02d}_",
            "hips",
            path,
            4.25,
            0.59,
            7,
            ["leftUpperLeg", "rightUpperLeg"],
        )
    sash(m)
    u, v = rings(240, 22)
    a = (u - 0.5) * TAU
    m.grid(
        "Crimson pleats", skirt_xyz(a, v), "vermillion", skirt_weights(a, v), cloth=v
    )
    u, v = rings(240, 3)
    for i, (t, pad, reverse) in enumerate(
        [(1 - 0.03 * v, 1 - 5 * v, True), (1 - 0.16 * v, -4, False)]
    ):
        a = (u - 0.5) * TAU
        m.grid(
            f"Folded lining {i}",
            skirt_xyz(a, t, pad),
            "carmine",
            skirt_weights(a, t),
            reverse=reverse,
            cloth=t,
        )
    for s, side in SIDES:
        for back in (False, True):
            base = np.pi if back else 0
            u, v = rings(6, 48)
            a = base + s * (0.405 + 0.92 * v)
            for i, dip in enumerate([0.15, 0.25]):
                t = 0.048 + 4 * v * (1 - v) * dip
                m.grid(
                    side + f" swag {back} {i}",
                    skirt_xyz(
                        a, t + 0.007 * np.cos(TAU * u), 2.1 + 1.3 * np.sin(TAU * u)
                    ),
                    "champagne" if i else "gold",
                    skirt_weights(a, t),
                    cloth=t,
                )
            for angle, depth in [(0.405, 0.048), (1.325, 0.048)]:
                a = base + s * angle
                p = skirt_xyz(a, depth, 2.1)
                for tile_id, size, delta in [("gold", 4.8, 0), ("ruby", 3, 3.1)]:
                    center = p + vec(np.sin(a), 0, np.cos(a)) * delta
                    m.jewel(
                        "Rosette",
                        center,
                        (size, size * 1.15, size),
                        tile_id,
                        skirt_weights(a, depth),
                        n=8,
                        rows=5,
                        cloth=np.full((6, 9), depth),
                    )
