"""Reproject costume embroidery and portrait onto the reconstructed UV atlas."""

import argparse
import itertools
from pathlib import Path

import cv2
import numpy as np
import trimesh
from aster_limbs import tailor
from PIL import Image


def ramp(x, a, b):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def atlas_positions(mesh, size):
    # Rasterize UV face IDs once, then recover surface positions in bounded batches.
    uv = mesh.visual.uv * [size, -size] + [-0.5, size - 0.5]
    triangles = uv[mesh.faces]
    ids = np.zeros((size, size), np.int32)
    for i, triangle in enumerate(np.rint(triangles * 16).astype(np.int32)):
        cv2.fillConvexPoly(ids, triangle, i + 1, shift=4)
    for start in range(0, size, 12):
        j, i = np.nonzero(ids[start : start + 12])
        j += start
        index = ids[j, i] - 1
        a, b, c = triangles[index].transpose(1, 0, 2)
        u, v = (b - a).T
        r, s = (c - a).T
        d, e = (np.column_stack([i, j]) - a).T
        det = u * s - v * r
        det[abs(det) < 1e-9] = 1
        l = np.clip((d * s - e * r) / det, 0, 1)
        m = np.clip((e * u - d * v) / det, 0, 1 - l)
        weights = np.column_stack([1 - l - m, l, m])
        yield j, i, np.einsum("ij,ijk->ik", weights, mesh.vertices[mesh.faces[index]])


def portrait(x, y, z, art):
    # Coordinates in the 720 x 1080 orthographic proof, before hem tailoring.
    center = np.interp(y, [80, 150, 200, 240, 400, 520], [359, 354, 355, 357, 358, 360])
    dx = x - center
    source_y = np.interp(
        y,
        [60, 99, 167, 181, 213, 235, 300, 315, 404, 454, 515],
        [9, 41, 97, 108, 142, 157, 214, 233, 291, 336, 402],
    )
    width = np.interp(
        y,
        [80, 120, 160, 183, 205, 225, 258, 300, 365, 406, 465, 515],
        [0.7, 0.82, 0.79, 0.84, 0.83, 0.76, 0.85, 0.86, 0.87, 0.79, 0.88, 0.89],
    )
    source_x = 245 + dx * width
    rgb = cv2.remap(
        art,
        (source_x * art.shape[0] / 790).astype("f").reshape(-1, 1),
        (source_y * art.shape[0] / 790).astype("f").reshape(-1, 1),
        cv2.INTER_LINEAR,
    )[:, 0]
    edge = np.interp(
        y,
        [64, 107, 145, 181, 211, 223, 247, 295, 357, 402, 468, 518],
        [18, 40, 48, 41, 32, 24, 45, 60, 42, 65, 110, 98],
    )
    weight = ramp(z, 20, 44) * ramp(edge - abs(dx), -1, 7)
    weight *= ramp(y, 58, 77) * ramp(y, 516, 494)
    weight *= ramp(rgb.min(axis=1).astype(float), 242, 208)
    return rgb, weight


def finish(mesh, art):
    mat = mesh.visual.material
    texture = np.array(mat.baseColorTexture.convert("RGB"))
    h, w = texture.shape[:2]
    assert h == w
    for j, i, points in atlas_positions(mesh, w):
        x, y, z = (points * [524, -524, 524] + [360, 1017, 0]).T
        rgb, mix = portrait(x, y, z, art)
        old = texture[j, i].astype(float)
        # Restore a cool violet sheen where the reconstruction crushed hair to black.
        hair = ramp(y, 390, 320) * ramp(old[:, 2] - old[:, 0], 3, 12)
        old += hair[:, None] * [15, 21, 36]
        # Keep the black corset around the flanks, without tinting the arms.
        leather = ramp(y, 250, 310) * ramp(y, 439, 413) * ramp(abs(x - 360), 69, 56)
        leather *= ramp(old[:, 0] - old[:, 2], 70, 35) * ramp(old[:, 0], 185, 120)
        old *= 1 - leather[:, None] * [0.54, 0.46, 0.23]
        crown = ramp(y, 112, 93) * ramp(old[:, 0], 40, 88)
        old += crown[:, None] * [57, 30, -25]
        tights = ramp(y, 519, 543) * ramp(y, 930, 875) * ramp(old[:, 0], 131, 84)
        old += tights[:, None] * [21, 21, 31]
        texture[j, i] = np.clip(old + (rgb - old) * mix[:, None], 0, 255)
    mat.baseColorTexture = Image.fromarray(texture)
    x, y, z = (mesh.vertices * [524, -524, 524] + [360, 1017, 0]).T
    # Follow the empty strip between each forearm and the old skirt.
    gap = np.interp(y, [390, 420, 440, 450, 460, 500], [72, 86, 106, 113, 119, 127])
    inner = ramp(y, 393, 437) * ramp(y, 539, 497) * (abs(x - 360) < gap)
    mesh.vertices[:, 0] *= 1 - 0.29 * inner
    mesh.vertices[:, 2] -= (z - 22) * 0.31 * inner / 524
    mesh.vertices[:, 1] += (
        14 * ramp(y, 449, 497) * ramp(y, 539, 509) * (abs(x - 360) < gap) / 524
    )


def skirt_point(a, t, offset=0):
    # Pressed panels with a narrow recessed return between adjacent faces.
    fold = np.interp(
        np.abs((a * 5 / np.pi + 0.5) % 1 - 0.5),
        [0, 0.25, 0.333, 0.375, 0.417, 0.5],
        [0.6, 0.53, 0.42, 0.21, -0.92, -1],
    )
    notch = np.maximum(0, 1 - np.abs(np.sin(a)) * 1.5) * np.maximum(0, np.cos(a))
    y = 397 + 51 * notch * (1 - t) + 110 * t + 3 * t * fold
    radius = (1 + 10 * t) * fold + offset
    rx = 65 + 62 * t + radius
    rz = 60 + 48 * t + radius
    return (
        np.stack([rx * np.sin(a), 1017 - y, 32 - 12 * t + rz * np.cos(a)], axis=-1)
        / 524
    )


def hip_trim():
    parts = []
    for quadrant in range(4):
        u = np.linspace(0, 1, 55)
        a = quadrant * np.pi / 2 + 0.29 + u * (np.pi / 2 - 0.58)
        for drop in (0.17, 0.31):
            t = 0.085 + drop * 4 * u * (1 - u)
            path = skirt_point(a, t, 2)
            for i, (start, end) in enumerate(itertools.pairwise(path)):
                parts.append(
                    trimesh.creation.cylinder(
                        radius=(0.85 if i % 2 else 1.1) / 524,
                        segment=[start, end],
                        sections=6,
                    )
                )
        for angle in (a[0], a[-1]):
            stud = trimesh.creation.icosphere(subdivisions=1, radius=3.6 / 524)
            stud.apply_translation(skirt_point(angle, 0.085, 2))
            parts.append(stud)
    trim = trimesh.util.concatenate(parts)
    trim.visual = trimesh.visual.TextureVisuals(
        material=trimesh.visual.material.PBRMaterial(
            name="Braid",
            baseColorFactor=[246, 137, 32, 255],
            metallicFactor=0.88,
            roughnessFactor=0.25,
        )
    )
    return trim


def pleats():
    # Independent panel rings so the skirt can be reweighted apart from the thighs.
    n, rows = 240, 32
    t, a = np.mgrid[0 : rows + 1, 0 : n + 1].astype(float)
    t /= rows
    a *= 2 * np.pi / n
    xyz = skirt_point(a, t)
    q = np.arange(a.size).reshape(a.shape)[:-1, :-1].flatten()
    faces = np.vstack(
        [np.stack([q, q + n + 1, q + 1], 1), np.stack([q + 1, q + n + 1, q + n + 2], 1)]
    )
    v, u = np.mgrid[0:512, 0:1280]
    phase = (u % 128) / 128
    light = np.interp(
        abs(phase - 0.5), [0, 0.08, 0.12, 0.16, 0.5], [0.33, 0.41, 0.94, 0.8, 1]
    )
    fabric = (light * (0.78 + 0.22 * v / 512))[:, :, None] * [230, 22, 53]
    piping = (abs(v - 475) < 5) | (abs(v - 486) < 2) | (abs(v - 12) < 4)
    diamond = abs((u + 64) % 128 - 64) / 15 + abs(v - 446) / 24
    x = abs((u + 64) % 128 - 64)
    scroll = np.abs(v - 451 + 13 * np.sin((x - 10) * np.pi / 28)) < 2.5
    leaf = ((x - 26) / 10) ** 2 + ((v - 421 + 0.8 * (x - 26)) / 6) ** 2
    fabric[
        piping
        | ((diamond < 1) & (diamond > 0.66))
        | (scroll & (x > 12) & (x < 47))
        | (leaf < 1)
    ] = [255, 199, 108]
    fabric[(v > 13) & (v < 34)] *= 0.35
    fabric[(v < 8) | (v > 503)] = [71, 10, 32]
    uv = np.stack([a / (2 * np.pi), 1 - t], axis=2).reshape(-1, 2)
    mat = trimesh.visual.material.PBRMaterial(
        baseColorTexture=Image.fromarray(fabric.astype("uint8")),
        doubleSided=True,
        metallicFactor=0,
        roughnessFactor=0.7,
    )
    visual = trimesh.visual.TextureVisuals(uv=uv, material=mat)
    return trimesh.Trimesh(xyz.reshape(-1, 3), faces, visual=visual, process=False)


def diadem():
    parts = {}
    for name, x, y, z, radii, color in (
        ("Filigree", -3, 95, 29, (18, 7, 7), [255, 184, 65, 255]),
        ("Setting", -3, 93, 34, (9, 10, 4), [255, 212, 117, 255]),
        ("Garnet", -3, 93, 37, (6, 7, 4), [187, 9, 49, 255]),
    ):
        gem = trimesh.creation.icosphere(subdivisions=1)
        gem.vertices = (gem.vertices * radii + [x, 1017 - y, z]) / 524
        gem.visual = trimesh.visual.TextureVisuals(
            material=trimesh.visual.material.PBRMaterial(baseColorFactor=color)
        )
        parts[name] = gem
    return parts


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("source", type=Path)
    cli.add_argument("output", type=Path)
    args = cli.parse_args()
    model = trimesh.load_scene(args.source, process=False).to_mesh()
    design = Path(__file__).resolve().parents[1] / "docs/aster/design.webp"
    finish(model, np.array(Image.open(design).convert("RGB")))
    limbs = tailor(model)
    trimesh.Scene(
        {
            "Aster": model,
            "Crimson pleats": pleats(),
            "Hip chains": hip_trim(),
            **diadem(),
            **limbs,
        }
    ).export(str(args.output))
