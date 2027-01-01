"""Validate a complete Aster take and build a private review packet."""

import argparse
import json
import math
import shutil
from pathlib import Path

from . import marks
from .contacts import PAIRS
from .critic import MOTION, ROOT, RUBRIC, judge
from .provenance import sha, verified
from .sheets import LAYOUT, STILLS, montage
from .strain import REGIONS

# Regression budgets in avatar space for this rig and these stress clips.
# The alignment threshold rejects a turned-over face; not a contact test.
LIMITS = {
    "seam-mm": (0, 0.10),
    "sole-error-mm": (0, 0.1),
    "heel-drift-mm": (0, 0.32),
    "kneel-error-mm": (0, 1),
    "shin-penetration-mm": (0, 0.05),
    "stretch": (1, 1.75),
    "compression": (0.29, 1),
    "slew-deg-tick": (0, 18),
}


def need(condition, reason):
    if not condition:
        raise ValueError(reason)


def read(folder, name, take):
    obj = json.loads((folder / name).read_text())
    need(obj["take"] == take, "Stale " + name + ": regenerate on this model and take")
    return obj


def check(audit, contacts, strain):
    count = audit["samples"]
    need(
        count >= 3060 and audit["fps"] == 60 and len(audit["clips"]) >= 23,
        "Incomplete motion suite",
    )
    for data in (contacts, strain):
        need(
            data["frames"] == list(range(count)),
            "Repeat contacts and strain with --every 1",
        )
    hits = contacts["intersections"]
    need(set(hits) == set(PAIRS), "Not all contact pairs were checked")
    for key, events in hits.items():
        need(events == [], "Contact: " + key)
    peaks = audit["extrema"]
    for key, hit in peaks.items():
        need(
            math.isfinite(hit["value"]) and 0 <= hit["sample"] < count,
            "Bad peak: " + key,
        )
    for key, (low, high) in LIMITS.items():
        v = peaks[key]["value"]
        need(low <= v <= high, f"Motion regression: {key} {v} outside {low}..{high}")
    for key in REGIONS:
        region = strain["regions"][key]
        for stat, low, high in (
            ("alignment", 0, 1.001),
            ("area_min", 0.20, 1.01),
            ("min", 0.245, 1.01),
            ("max", 0.99, 1.82),
        ):
            v = region[stat]["value"]
            need(low < v <= high, f"Deformation regression: {key} {stat} = {v}")


def images(folder, model, take):
    proof = read(folder, "views.json", take)["images"]
    selected = json.loads((folder / "selected.json").read_text())
    frames = json.loads((folder / "motion.json").read_text())["frames"]
    errors = read(folder, "blender-delta.json", take)["deviation_mm"]
    need(all(0 <= e <= 0.1 for e in errors.values()), "Blender mismatch")
    for labels, _ in LAYOUT.values():
        for label in labels.split():
            stem = "pose-" + label
            need(
                proof[stem] == sha(folder / (stem + ".png")), "Changed proof: " + label
            )
            at = selected[label]["sample"]
            need(
                0 <= at < len(frames) and str(at) in errors,
                "No Blender comparison: " + label,
            )
            for key in ("name", "tick"):
                need(selected[label][key] == frames[at][key], "Stale label: " + label)
    for region, keys, _ in [*STILLS.values(), ("bust", ["bust34"], 0)]:
        stills = read(folder, region + "-views.json", model)["images"]
        for key in keys:
            need(
                stills[key] == sha(folder / (key + ".png")), "Changed portrait: " + key
            )
    montage(folder)
    shutil.copyfile(ROOT / "docs/aster/design.webp", folder / "design.webp")
    return max(errors.values()), len(errors) - 1


def review(folder, visual=False, gameplay=False, remote=False, check_studio=False):
    folder = folder.resolve()
    need(folder.is_relative_to(ROOT / "aireport"), "Use an ignored run under aireport/")
    need(not gameplay or visual, "Use --visual with --gameplay")
    need(not remote or visual, "Review the image packet with --visual first")
    audit = verified(folder)
    take = audit["take"]
    model = sha(folder / "aster.glb")
    contacts = read(folder, "contacts.json", take)
    strain = read(folder, "strain.json", take)
    check(audit, contacts, strain)
    table = marks.index(folder, audit, model)
    marks.write(folder, table)
    if check_studio:
        public = json.loads((ROOT / "src/studio/peaks.json").read_text())
        marks.check(folder, table, public)
    details = [
        "# Aster | motion review",
        "",
        "Model SHA-256: `" + model + "`  ",
        "Take: `" + take + "`",
        "",
        (
            f"{audit['samples']} ticks at {audit['fps']} Hz in {len(audit['clips'])} stress clips. "
            f"No intersections detected in {len(PAIRS)} targeted surface pairs. "
            f"No reversal flags in {len(REGIONS)} sampled regions. This is not an all-pairs guarantee."
        ),
        "",
        "## Peak poses",
        "",
        "Metric | Peak | Clip | Tick | Region",
        "--- | ---: | --- | ---: | ---",
    ]
    for key, entry in audit["extrema"].items():
        details.append(
            f"{key} | {entry['value']:.5f} | {entry['clip']} | {entry['tick']} | {entry.get('part', '')}"
        )
    details.extend(
        [
            "",
            "## Principal stretch",
            "",
            "Region | Min | Max | Worst alignment | Clip | Tick",
            "--- | ---: | ---: | ---: | --- | ---:",
        ]
    )
    for key, r in strain["regions"].items():
        hit = r["alignment"]
        details.append(
            f"{key} | {r['min']['value']:.3f} | {r['max']['value']:.3f} | {hit['value']:.3f} | {hit['clip']} | {hit['tick']}"
        )
    details.extend(
        [
            "",
            (
                "Avatar-space units before the 34x world transform. Degree and distance "
                "values are magnitudes, edge and face stretches are ratios. See audit.json, "
                "strain.json and contacts.json for sample IDs, coordinates and coverage."
            ),
        ]
    )
    names = list(MOTION)
    rubric = RUBRIC
    if visual:
        worst, n = images(folder, model, take)
        details.extend(
            [
                "",
                f"Blender vs runtime: {n} poses plus bind. Worst deviation {worst:.6f} mm.",
                "",
            ]
        )
        if gameplay:
            rubric += " Assess live.jpg and gameplay.jpg separately for in-game readability and lighting."
            names.extend(("live.jpg", "gameplay.jpg"))
            details.extend(
                [
                    "Game captures are manually supplied, not verified against the model hash.",
                    "",
                ]
            )
        for file in [*names, "actions.jpg", "travel.jpg", "limits.jpg"]:
            need((folder / file).is_file(), "Missing " + file)
            details.append(f"![{file}]({file})")
        (folder / "rubric.txt").write_text(rubric + "\n")
        details.extend(["", "## Visual review", "", rubric, ""])
    (folder / "review.md").write_text("\n".join(details) + "\n")
    print(details[5])
    print("Inspect", folder / "review.md")
    if remote:
        judge(folder, names, rubric)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    cli.add_argument("folder", type=Path)
    cli.add_argument(
        "--check-studio", action="store_true", help="check published motion marks"
    )
    cli.add_argument(
        "--visual", action="store_true", help="require a complete Blender proof set"
    )
    cli.add_argument(
        "--gameplay",
        action="store_true",
        help="include manually supplied live.jpg and gameplay.jpg",
    )
    cli.add_argument(
        "--send-to-helium",
        action="store_true",
        help="authorize sharing reviewed stills with agy; may use quota",
    )
    args = cli.parse_args()
    review(
        args.folder, args.visual, args.gameplay, args.send_to_helium, args.check_studio
    )
