"""sRGB pigment tiles for the glTF; a single material keeps the avatar one draw."""

import io
from dataclasses import dataclass

import numpy as np
from PIL import Image

# Surface class, perceptual roughness, metallic and relative outline width.
FINISH = {
    "skin": (1, 0.72, 0, 0.54),
    "face": (2, 0.91, 0, 0.42),
    "eye": (3, 0.52, 0, 0),
    "ink": (4, 0.88, 0, 0),
    "hair": (5, 0.56, 0.035, 0.85),
    "silk": (6, 0.53, 0.03, 0.82),
    "leather": (7, 0.27, 0.06, 0.68),
    "metal": (8, 0.28, 0.77, 0.32),
    "crystal": (9, 0.2, 0.23, 0.34),
    "sock": (10, 0.44, 0.02, 0.65),
    "velvet": (11, 0.74, 0, 0.65),
    "lip": (12, 0.46, 0, 0),
}


def rgb(color):
    if isinstance(color, str):
        return np.array(list(bytes.fromhex(color.removeprefix("#"))), dtype=float)
    return np.asarray(color, float)


def paint(base, ink, amount):
    return base + (rgb(ink) - base) * np.clip(amount, 0, 1)[..., None]


def canvas(w, h):
    return np.meshgrid(
        np.linspace(0, 1, w, dtype=np.float32), np.linspace(0, 1, h, dtype=np.float32)
    )


def png(data):
    out = io.BytesIO()
    Image.fromarray(data).save(out, format="PNG", compress_level=6)
    return out.getvalue()


@dataclass
class Tile:
    image: np.ndarray
    finish: str
    origin: tuple[int, int] = (0, 0)

    def coords(self, uv, size):
        h, w = self.image.shape[:2]
        return (self.origin + np.clip(uv, 0, 1) * [w - 1, h - 1] + 0.5) / size


def tile(model, name, color, finish):
    if name in model.materials:
        raise ValueError("Duplicate tile " + name)
    data = rgb(color)
    if data.ndim == 1:
        data = np.broadcast_to(data, (12, 12, 3))
    model.materials[name] = Tile(np.uint8(np.clip(data + 0.5, 0, 255)), finish)


def foundation(model):
    swatches = {
        "skin": ("ffddcc", "skin"),
        "warm": ("e89a88", "skin"),
        "ear": ("da8478", "skin"),
        "nose": ("b66864", "ink"),
        "liner": ("220d1a", "ink"),
        "brow": ("48263f", "ink"),
        "wine": ("670c25", "ink"),
        "ivory": ("ffeed5", "eye"),
        "light": ("fffaff", "eye"),
        "mouth": ("661c38", "ink"),
        "tongue": ("ed7a83", "lip"),
        "lip": ("bc555b", "lip"),
        "rouge": ("ff9891", "lip"),
        "gold": ("ffbd5a", "metal"),
        "champagne": ("ffe099", "metal"),
        "antique": ("b45530", "metal"),
        "brass": ("823a20", "metal"),
        "garnet": ("b10931", "crystal"),
        "ruby": ("f52350", "crystal"),
        "patent": ("221e30", "leather"),
        "midnight": ("151222", "velvet"),
        "onyx": ("13121d", "leather"),
        "piping": ("3b2937", "leather"),
        "black": ("0c0916", "ink"),
        "satin": ("bb0925", "silk"),
        "carmine": ("640b25", "silk"),
        "noir": ("100e24", "hair"),
        "iris": ("282343", "hair"),
        "violet": ("524378", "hair"),
    }
    for name, (value, finish) in swatches.items():
        tile(model, name, value, finish)


def atlas(model, size=2048):
    tiles = sorted(
        model.materials.values(), key=lambda t: t.image.shape[0], reverse=True
    )
    color = np.zeros((size, size, 3), dtype=np.uint8)
    metal = np.zeros_like(color)
    metal[:] = [255, 190, 0]
    margin = 10
    x = y = height = 0
    for t in tiles:
        padded = np.pad(
            t.image, ((margin, margin), (margin, margin), (0, 0)), mode="edge"
        )
        h, w = padded.shape[:2]
        if x + w > size:
            x, y, height = 0, y + height, 0
        if y + h > size or w > size:
            if size >= 4096:
                raise ValueError("Texture atlas overflow")
            return atlas(model, 4096)
        t.origin = (x + margin, y + margin)
        color[y : y + h, x : x + w] = padded
        _, rough, reflect, _ = FINISH[t.finish]
        metal[y : y + h, x : x + w] = [255, round(rough * 255), round(reflect * 255)]
        x += w
        height = max(height, h)
    return size, png(color), png(metal)
