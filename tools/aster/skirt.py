"""Pressed panels, a bound hem, anchored double swags, and a shared deformation field."""

import numpy as np
from scipy.interpolate import PchipInterpolator

from .geometry import TAU, bell, mix, rings, smooth, vec
from .palette import canvas, paint, rgb, tile
from .rig import SIDES, skirt_weights
from .tailor import bottom, panel

WIDTH = PchipInterpolator([0, 0.15, 0.32, 0.5, 0.75, 1], [58, 86, 118, 139, 161, 177])
DEPTH = PchipInterpolator([0, 0.15, 0.32, 0.5, 0.75, 1], [46, 61, 91, 116, 143, 161])


def skirt_xyz(a, t, pad=0):
    k = abs((a / TAU * 10 + 0.5) % 1 - 0.5)
    fold = np.interp(
        k,
        [0, 0.15, 0.30, 0.34, 0.38, 0.42, 0.5],
        [0.55, 0.53, 0.42, 0.22, -0.56, -1, -1],
    )
    offset = fold * (1 + 13 * t**1.5) + pad
    hem = 643 + 32 * np.cos(a) ** 2
    y = mix(bottom(a) - 1, hem, t) + 4.5 * t * fold
    distance = (y - 478) / (hem - 478)
    flare = smooth(0, 0.22, t)
    root = panel(a, 1, -1.2)
    x = mix(root[..., 0], WIDTH(distance) * np.sin(a), flare)
    z = mix(root[..., 2], DEPTH(distance) * np.cos(a) - 3, flare)
    return vec(x + offset * np.sin(a), y, z + offset * np.cos(a))


def sash(m):
    u, v = canvas(1280, 512)
    x = abs((u * 10 + 0.5) % 1 - 0.5)
    glow = np.interp(
        x,
        [0, 0.17, 0.31, 0.35, 0.39, 0.44, 0.5],
        [0.97, 0.91, 1, 0.83, 0.38, 0.23, 0.2],
    )
    pull = bell(v, 0.47 + 0.28 * np.sin(TAU * x), 0.094) * (1 - smooth(0.1, 0.5, x))
    canvas_color = paint(rgb("70051e"), "eb0f2d", glow)
    canvas_color = paint(
        canvas_color, "3c041d", 0.46 * pull + 0.24 * bell(x, 0.37, 0.01)
    )
    canvas_color = paint(canvas_color, "ff624a", 0.45 * bell(x, 0.29, 0.015))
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
    sash(m)
    u, v = rings(240, 18)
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
