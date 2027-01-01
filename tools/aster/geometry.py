"""Surface construction in design coordinates (pixel X from center, down, toward camera)."""

from dataclasses import dataclass, field

import numpy as np
from scipy.interpolate import CubicSpline, PchipInterpolator

GROUND = 1328
SCALE = 720
TAU = 2 * np.pi


def world(points, *, vector=False):
    p = np.asarray(points, dtype=float)
    return (p * [1, -1, 1] + ([0, 0, 0] if vector else [0, GROUND, 0])) / SCALE


def vec(x, y, z):
    return np.stack(np.broadcast_arrays(x, y, z), axis=-1)


def unit(x):
    return x / np.maximum(1e-12, np.linalg.norm(x, axis=-1, keepdims=True))


def smooth(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def bell(x, x0, w):
    return np.exp(-(((x - x0) / w) ** 2))


def mix(a, b, t):
    return a + (b - a) * t


def rings(n, rows):
    u, v = np.meshgrid(np.linspace(0, 1, n + 1), np.linspace(0, 1, rows + 1))
    return u, v


def curve(points, t, method="pchip"):
    points = np.asarray(points)
    keys = np.linspace(0, 1, len(points))
    op = CubicSpline if method == "spline" else PchipInterpolator
    return op(keys, points)(t)


@dataclass
class Patch:
    name: str
    xyz: np.ndarray
    faces: np.ndarray
    tile: str
    uv: np.ndarray
    bones: dict
    tint: np.ndarray
    morphs: dict = field(default_factory=dict)
    smooth_group: str | None = None
    cloth: np.ndarray | None = None
    normals: np.ndarray | None = None

    def deform(self, key, xyz):
        self.morphs[key] = np.broadcast_to(xyz, self.xyz.shape) - self.xyz
        return self


class Model:
    def __init__(self):
        self.parts = []
        self.bones = {}
        self.materials = {}
        self.chains = []
        self.colliders = {}

    def bone(self, name, parent, at, human=False):
        if name in self.bones or (parent is not None and parent not in self.bones):
            raise ValueError(f"Invalid new bone {name}: parent {parent}")
        self.bones[name] = (parent, np.asarray(at, dtype=float), human)

    def grid(
        self,
        name,
        xyz,
        tile,
        skin,
        *,
        uv=None,
        reverse=False,
        cap="",
        tint=1,
        smooth_group=None,
        cloth=None,
        normals=None,
    ):
        points = np.asarray(xyz, dtype=float)
        rows, cols = points.shape[:2]
        idx = np.arange(rows * cols).reshape(rows, cols)
        a, b, c, d = (
            s.ravel() for s in (idx[:-1, :-1], idx[:-1, 1:], idx[1:, :-1], idx[1:, 1:])
        )
        faces = np.vstack([np.c_[a, c, b], np.c_[b, c, d]])
        # For capped loops, first and last column already coincide at the UV seam.
        for end, row in (("s", idx[0, :-1]), ("e", idx[-1, -2::-1])):
            if end in cap:
                faces = np.vstack(
                    [faces, np.c_[np.full(cols - 3, row[0]), row[1:-1], row[2:]]]
                )
        if reverse:
            faces = faces[:, ::-1]
        if uv is None:
            uv = rings(cols - 1, rows - 1)
        if callable(skin):
            skin = skin(*np.moveaxis(points, -1, 0))
        if isinstance(skin, str):
            skin = {skin: 1}
        bones = {
            key: np.broadcast_to(value, (rows, cols)) for key, value in skin.items()
        }
        part = Patch(
            name,
            points,
            faces,
            tile,
            np.stack(np.broadcast_arrays(*uv), axis=-1),
            bones,
            np.broadcast_to(tint, points.shape),
            smooth_group=smooth_group,
            cloth=cloth,
            normals=normals,
        )
        self.parts.append(part)
        return part

    def sweep(
        self,
        name,
        keys,
        tile,
        skin,
        *,
        n=8,
        rows=None,
        normal=(0, 0, 1),
        twist=0,
        cap="se",
        roll=None,
        shape=None,
        **kwargs,
    ):
        """Loft elliptical rings. Keys: x,y,z,half width[,half depth]."""
        keys = np.asarray(keys, dtype=float)
        if rows is None:
            rows = 2 * (len(keys) - 1)
        u, v = rings(n, rows)
        t = v[:, 0]
        centers = curve(keys[:, :3], t, "spline")
        radii = curve(keys[:, 3:], t)
        width, depth = radii[:, 0, None], radii[:, -1, None]
        tangents = unit(np.gradient(centers, axis=0))
        if callable(normal):
            normal = normal(t)
        right = unit(np.cross(tangents, normal))
        if np.any(np.linalg.norm(right, axis=1) < 0.99):
            raise ValueError("Sweep axis singular: " + name)
        forward = np.cross(right, tangents)
        phi = (u - 0.5) * TAU + twist * v
        if roll is not None:
            phi += roll(t)[:, None]
        x, z = np.sin(phi) * width, np.cos(phi) * depth
        if shape is not None:
            x, z = shape(x, z, u, v)
        xyz = (
            centers[:, None, :]
            + right[:, None, :] * x[..., None]
            + forward[:, None, :] * z[..., None]
        )
        return self.grid(name, xyz, tile, skin, cap=cap, **kwargs)

    def jewel(
        self, name, center, radii, tile, skin, *, n=10, rows=6, axes=None, **kwargs
    ):
        u, v = rings(n, rows)
        angle = (u - 0.5) * TAU
        lat = (v - 0.5) * (np.pi - 0.05)
        xyz = (
            vec(np.sin(angle) * np.cos(lat), np.sin(lat), np.cos(angle) * np.cos(lat))
            * radii
        )
        if axes is not None:
            xyz = xyz @ axes
        return self.grid(name, xyz + center, tile, skin, cap="se", **kwargs)


def vertex_normals(positions, faces, weld=True):
    p = positions.reshape(-1, 3)
    a, b, c = (p[col] for col in faces.T)
    tri = np.cross(b - a, c - a)
    # Angle-weighting keeps cap triangles and UV duplicates from pulling seams.
    normal = unit(tri)
    height = np.linalg.norm(tri, axis=1)
    out = np.zeros_like(p)
    for index, u, v in ((0, b - a, c - a), (1, c - b, a - b), (2, a - c, b - c)):
        weight = np.arctan2(height, (u * v).sum(axis=1))
        np.add.at(out, faces[:, index], normal * weight[:, None])
    if weld:
        _, groups = np.unique(
            np.rint(p * 1e7).astype(np.int64), axis=0, return_inverse=True
        )
        grouped = np.zeros_like(p)
        np.add.at(grouped, groups, out)
        out = grouped[groups]
    return unit(out).reshape(positions.shape)
