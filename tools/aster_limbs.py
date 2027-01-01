"""Bilateral modeling in the 720 x 1080 orthographic camera's pixel space."""

import numpy as np
import trimesh
from scipy.interpolate import PchipInterpolator

SKIN = (252, 209, 187)
VELVET = (41, 37, 56)
LEATHER = (28, 24, 39)
GOLD = (244, 183, 81)
RUBY = (183, 16, 47)


def tailor(model):
    x, y, z = (model.vertices * [524, -524, 524] + [0, 1017, 0]).T
    # Preserve the forearm to the cuff and hide the old lower edge inside the skirt.
    model.update_faces(
        (y[model.faces] < 477).all(1)
        & ~((y > 440) & (abs(x) > 114))[model.faces].any(1)
    )
    model.remove_unreferenced_vertices()
    x, y, z = (model.vertices * [524, -524, 524] + [0, 1017, 0]).T
    # Taper the pronounced profile break while preserving the front projection.
    model.vertices[:, 2] -= (
        np.exp(-(((y - 306) / 29) ** 2)) * np.clip((z - 69) / 32, 0, 1) * 9 / 524
    )
    parts = {}
    for side in (-1, 1):
        label = "L" if side > 0 else "R"

        def put(name, mesh, color, side=side, label=label):
            if mesh.vertices[:, 0].max() < 110:
                height = mesh.vertices[:, 1]
                # Bring the feet in underneath the hips without joining the knees.
                mesh.vertices[:, 0] -= np.interp(
                    height, [500, 670, 750, 881], [0, 19, 21, 31]
                )
                mesh.vertices[:, 0] += np.maximum(mesh.vertices[:, 2] + 24, 0) * 0.075
            mesh.vertices = (mesh.vertices * [side, -1, 1] + [0, 1017, 0]) / 524
            if side > 0:
                mesh.invert()
            # glTF color factors are linear, unlike the concept palette.
            linear = ((np.array(color) / 255 + 0.055) / 1.055) ** 2.4
            mesh.visual = trimesh.visual.TextureVisuals(
                material=trimesh.visual.material.PBRMaterial(
                    name=name,
                    baseColorFactor=np.r_[linear, 1.0],
                    metallicFactor=0.86 if color == GOLD else 0,
                    roughnessFactor=0.25 if color in (GOLD, LEATHER, VELVET) else 0.68,
                )
            )
            parts[label + " " + name] = mesh

        def sweep(name, sections, color, hand=False):
            # Tilt the cross-section along the instep, or outward along the wrist.
            keys = np.arange(len(sections))
            x, y, z, r, d, angle = PchipInterpolator(keys, sections)(
                np.linspace(0, keys[-1], 4 * keys[-1] + 1)
            ).T[:, :, None]
            a = np.linspace(0, np.pi * 2, 40, endpoint=False)
            u, v = r * np.sin(a), d * np.cos(a)
            c, s = np.cos(np.radians(angle)), np.sin(np.radians(angle))
            xyz = (
                (x + u * c, y - u * s, z + v) if hand else (x + u, y - v * s, z + v * c)
            )
            grid = np.stack(xyz, axis=2).reshape(-1, 3)
            idx = np.arange(len(grid)).reshape(-1, 40)
            j = np.roll(idx, -1, axis=1)
            a, b, c, d = [v.flatten() for v in (idx[:-1], j[:-1], idx[1:], j[1:])]
            triangles = np.vstack([np.c_[a, b, c], np.c_[b, d, c]])
            for row in (idx[0, ::-1], idx[-1]):
                triangles = np.vstack(
                    [triangles, np.c_[np.full(38, row[0]), row[1:-1], row[2:]]]
                )
            mesh = trimesh.Trimesh(grid, triangles, process=False)
            if mesh.volume < 0:
                mesh.invert()
            put(name, mesh, color)

        def oval(name, center, radii, color):
            m = trimesh.creation.icosphere(subdivisions=2)
            m.vertices = m.vertices * radii + center
            put(name, m, color)

        sweep(
            "Thigh",
            [
                (43, 439, 22, 36, 39, 0),
                (46, 491, 22, 45, 47, 0),
                (47, 521, 22, 43, 44, 0),
                (48, 552, 22, 38, 39, 0),
            ],
            SKIN,
        )
        sweep(
            "Stocking",
            [
                (47, 531, 22, 42, 44, 0),
                (48, 559, 23, 40, 42, 0),
                (50, 619, 24, 30, 34, 0),
                (51, 655, 24, 25, 29, 0),
                (51, 675, 24, 24, 27, 0),
                (52, 700, 11, 25, 27, 0),
                (54, 738, -1, 28, 31, 0),
                (55, 765, -7, 26, 30, 0),
                (56, 820, -17, 19, 23, 0),
                (57, 872, -25, 14, 17, 0),
                (57, 897, -28, 14, 17, 0),
            ],
            VELVET,
        )
        sweep(
            "Welt",
            [
                (47, 528, 22, 43, 45, 0),
                (47, 534, 22, 43, 45, 0),
                (48, 544, 23, 42, 44, 0),
            ],
            LEATHER,
        )
        sweep(
            "Ankle boot",
            [
                (57, 875, -25, 14, 17, 0),
                (57, 885, -27, 15, 19, 0),
                (57, 906, -31, 17, 25, 8),
                (57, 926, -27, 20, 32, 16),
                (57, 947, -13, 20, 28, 38),
                (57, 974, 9, 22, 21, 47),
                (57, 994, 32, 24, 18, 80),
                (57, 998, 55, 21, 14, 90),
                (57, 1001, 73, 6, 8, 90),
            ],
            LEATHER,
        )
        sweep(
            "Heel",
            [
                (57, 937, -46, 13, 14, 0),
                (57, 965, -50, 7, 8, 0),
                (57, 1009, -52, 4, 5, 0),
                (57, 1016, -52, 5, 6, 0),
            ],
            LEATHER,
        )
        sweep("Heel cap", [(57, 1009, -52, 5, 6, 0), (57, 1016, -52, 5, 6, 0)], GOLD)
        sweep(
            "Sole",
            [
                (57, 1004, 41, 22, 30, 0),
                (57, 1012, 41, 22, 31, 0),
                (57, 1016, 41, 20, 30, 0),
            ],
            LEATHER,
        )
        sweep(
            "Ankle strap",
            [(57, 877, -26, 16, 20, 0), (57, 885, -27, 17, 21, 0)],
            LEATHER,
        )
        oval("Buckle", (66, 881, -10), (6, 6, 3), GOLD)
        oval("Buckle inset", (66, 881, -8), (3, 4, 2), LEATHER)
        sweep(
            "Glove",
            [
                (130, 430, 9, 16, 17, 37),
                (143, 447, 9, 14, 15, 40),
                (154, 460, 10, 16, 13, 48),
                (173, 473, 12, 18, 9, 59),
                (181, 477, 12, 15, 8, 60),
            ],
            LEATHER,
            True,
        )
        sweep(
            "Cuff",
            [(132, 431, 9, 17, 18, 37), (139, 441, 9, 17, 18, 37)],
            LEATHER,
            True,
        )
        sweep(
            "Braid", [(134, 434, 9, 18, 19, 37), (136, 437, 9, 18, 19, 37)], GOLD, True
        )
        oval("Cuff ruby", (136, 436, 27), (4, 5, 3), RUBY)
        for k in range(4):
            start = np.array([166 + 4 * k, 479 - 7 * k, 12])
            end = start + [23 + 8 * np.sin(k), 16 - 3 * k, 2]
            sweep(
                "Digit " + str(k),
                [
                    (*start, 4.7, 6, 60),
                    (*(start * 0.45 + end * 0.55 + [0, 0, 2]), 3.8, 4.6, 64),
                    (*end, 3, 3.5, 68),
                    (*(end + [2, 1, 0]), 1, 1, 68),
                ],
                LEATHER,
                True,
            )
        sweep(
            "Thumb",
            [
                (155, 460, 16, 7, 7, 15),
                (149, 475, 21, 5, 6, 15),
                (150, 490, 22, 3, 4, 25),
            ],
            LEATHER,
            True,
        )
    return parts
