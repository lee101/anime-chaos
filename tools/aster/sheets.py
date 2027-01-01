"""Make labeled contact sheets of the actual sampled ticks for review."""

import argparse
import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps


def sheet(folder, name, groups, width=342, cols=4, aspect=1.16):
    lookup = json.loads((folder / "selected.json").read_text())
    labels = [
        key
        for key in groups.split()
        if (folder / f"pose-{key}.png").exists() and key in lookup
    ]
    if not labels:
        return
    cols = min(cols, len(labels))
    height = round(width * aspect)
    pad = 7
    label_height = 34
    w = width + pad
    h = height + label_height + pad
    bg = (28, 24, 43)
    out = Image.new(
        "RGB", (cols * w + pad, ((len(labels) + cols - 1) // cols) * h + pad), bg
    )
    draw = ImageDraw.Draw(out)
    font = ImageFont.load_default(16)
    for i, key in enumerate(labels):
        cell = lookup[key]
        im = Image.open(folder / f"pose-{key}.png").convert("RGB")
        tile = ImageOps.pad(
            im,
            (width, height),
            method=Image.Resampling.LANCZOS,
            color=im.getpixel((0, 0)),
        )
        x, y = (i % cols) * w + pad, (i // cols) * h + pad
        out.paste(tile, (x, y))
        text = f"{key.upper()}  /  {cell['name']}  ·  f{cell['tick']}  ·  {cell['azimuth']}°"
        draw.text((x + 7, y + height + 8), text, font=font, fill=(247, 234, 215))
    out.save(folder / (name + ".jpg"), quality=95, subsampling=0)


LAYOUT = {
    "extension": (
        "reach knee hem elbow shoulder stretch hair rebound support plant stride seam",
        {},
    ),
    "actions": (
        "left right bite smash tail stomp roar overshoot vesper nacre caldera grip",
        {},
    ),
    "travel": ("idle walking sprint post flex snap", {"cols": 3}),
    "limits": ("leftmost lift bend hip pinch windup guard spin", {}),
    "joints": (
        "collar hinge socket knuckle cloth cuff patella toe blink clasp grasp braid",
        {"width": 376, "aspect": 1},
    ),
    "follow": (
        "backswing scapula knit thigh palm wrist pronation glove instep earring fringe palm-back",
        {"width": 355, "aspect": 1},
    ),
    "stage": ("title-vesper title-caldera title-nacre kneel bow roar", {"cols": 3}),
}
STILLS = {
    "angles": ("body", [f"body{i}" for i in (0, 34, 90, 148, 180, -90, -40, -19)], 336),
    "express": (
        "face",
        ["blink", "surprised", "aa", "angry", "lookLeft", "happy", "sad", "relaxed"],
        336,
    ),
}


def stills(folder, name, keys, width):
    with Image.open(folder / (keys[0] + ".png")) as first:
        height = round(width * first.height / first.width)
    out = Image.new("RGB", (4 * width, 2 * height))
    for i, key in enumerate(keys):
        with Image.open(folder / (key + ".png")) as im:
            tile = ImageOps.pad(
                im.convert("RGB"), (width, height), method=Image.Resampling.LANCZOS
            )
            out.paste(tile, (width * (i % 4), height * (i // 4)))
    out.save(folder / (name + ".jpg"), quality=95, subsampling=0)


def montage(folder):
    for name, (labels, options) in LAYOUT.items():
        sheet(folder, name, labels, **options)
    for name, (_, keys, width) in STILLS.items():
        if all((folder / (key + ".png")).is_file() for key in keys):
            stills(folder, name, keys, width)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    args = parser.parse_args()
    montage(args.folder)
