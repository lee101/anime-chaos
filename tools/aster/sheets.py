"""Make labeled contact sheets of the actual sampled ticks for review."""

import argparse
import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, ImageOps


def sheet(folder, name, groups, width=342, cols=4):
    lookup = json.loads((folder / "selected.json").read_text())
    labels = [
        key
        for key in groups.split()
        if (folder / f"pose-{key}.png").exists() and key in lookup
    ]
    if not labels:
        return
    cols = min(cols, len(labels))
    height = round(width * 1.16)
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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    args = parser.parse_args()
    sheet(
        args.folder,
        "extension",
        "reach knee hem elbow shoulder stretch hair rebound support plant stride seam",
    )
    sheet(
        args.folder,
        "actions",
        "left right bite smash tail stomp roar overshoot vesper nacre caldera grip",
    )
    sheet(args.folder, "travel", "idle walking sprint post flex snap", cols=3)
    sheet(args.folder, "limits", "leftmost lift bend hip pinch windup guard spin")
    sheet(
        args.folder,
        "stage",
        "title-vesper title-caldera title-nacre kneel bow roar",
        cols=3,
    )
