"""Build and independently check the small, public time-series index for Motion Studio."""

import json

import numpy as np

# Leave zero-only penetration and near-zero sole checks in the engineering
# report. Neither has a useful extreme for the interactive viewer.
SKIP = {"sole-error-mm", "shin-penetration-mm"}
LEVELS = "0123456789abcdefghijklmnopqrstuvwxyz"


def trace(series):
    # A 22 px sparkline doesn't need a float per frame. A cell is one tick,
    # base 36, normalized over the move. Don't magnify floating-point noise.
    span = max(float(np.ptp(series)), 0.0005)
    idx = np.rint((series - series.min()) * (35 / span)).astype(int)
    return "".join(LEVELS[n] for n in idx)


def index(folder, audit, model):
    motion = json.loads((folder / "motion.json").read_text())
    bones = set(motion["bones"])
    by_move = {}
    with np.load(folder / "measurements.npz", allow_pickle=False) as data:
        keys = [k for k in audit["extrema"] if k not in SKIP]
        for clip, extrema in audit["clips"].items():
            rows = {}
            ids = [i for i, f in enumerate(motion["frames"]) if f["name"] == clip]
            if [motion["frames"][i]["tick"] for i in ids] != list(range(len(ids))):
                raise ValueError("Expected contiguous ticks in " + clip)
            for key in keys:
                hit = extrema[key]
                values = data[key][ids]
                if not np.isfinite(values).all() or ids[hit["tick"]] != hit["sample"]:
                    raise ValueError("Bad measurement: " + key)
                row = {
                    "tick": hit["tick"],
                    "value": hit["value"],
                    "trace": trace(values),
                }
                if hit.get("part") in bones:
                    row["joint"] = hit["part"]
                rows[key] = row
            by_move[clip] = rows
    return {
        "model": model,
        "peaks": {k: audit["extrema"][k]["clip"] for k in keys},
        "clips": by_move,
    }


def write(folder, table):
    # One measurement per line keeps generated data reviewable in a diff.
    lines = [
        "{",
        '  "model": ' + json.dumps(table["model"]) + ",",
        '  "peaks": '
        + json.dumps(table["peaks"], indent=2).replace("\n", "\n  ")
        + ",",
        '  "clips": {',
    ]
    groups = []
    for name, rows in table["clips"].items():
        body = ",\n".join(
            "      " + json.dumps(key) + ": " + json.dumps(row)
            for key, row in rows.items()
        )
        groups.append("    " + json.dumps(name) + ": {\n" + body + "\n    }")
    lines.extend([",\n".join(groups), "  }", "}", ""])
    (folder / "peaks.json").write_text("\n".join(lines))


def check(folder, table, public):
    """Permit platform rounding/ties, but verify the actual selected tick too."""
    if table["model"] != public["model"] or set(table["peaks"]) != set(public["peaks"]):
        raise ValueError("Stale model or measures in the Studio index")
    if set(table["clips"]) != set(public["clips"]):
        raise ValueError("Wrong clips in the Studio index")

    def tolerance(key):
        return 0.002 if key.endswith(("-mm", "-deg")) else 0.0001

    # A symmetric pose can tie across different moves as well as across
    # ticks. Compare the chosen reading with the freshly measured extreme.
    for key, clip in public["peaks"].items():
        best = table["clips"][table["peaks"][key]][key]["value"]
        if clip not in table["clips"] or abs(
            table["clips"][clip][key]["value"] - best
        ) >= tolerance(key):
            raise ValueError(f"Stale global Studio mark: {key} / {clip}")
    motion = json.loads((folder / "motion.json").read_text())
    errors = []
    with np.load(folder / "measurements.npz", allow_pickle=False) as data:
        for clip, rows in table["clips"].items():
            ids = [i for i, f in enumerate(motion["frames"]) if f["name"] == clip]
            approved = public["clips"][clip]
            if set(approved) != set(rows):
                raise ValueError("Missing measures for " + clip)
            for key, row in rows.items():
                old = approved[key]
                tick = old["tick"]
                series = data[key][ids]
                extreme = (min if key == "compression" else max)(series)
                limit = tolerance(key)
                # Almost stationary poses can magnify tiny floating-point
                # differences when normalized. Bound error in source units.
                step = max(float(np.ptp(series)), 0.0005) / 35
                curve = old["trace"]
                if not (
                    type(tick) is int
                    and 0 <= tick < len(ids)
                    and abs(old["value"] - extreme) < limit
                    and abs(float(series[tick]) - extreme) < limit
                    and len(curve) == len(ids)
                    and all(
                        abs(int(a, 36) - int(b, 36)) * step <= step + limit
                        for a, b in zip(curve, row["trace"])
                    )
                    and (tick != row["tick"] or row.get("joint") == old.get("joint"))
                ):
                    errors.append(f"{clip}/{key} at tick {tick} vs {row['tick']}")
    if errors:
        raise ValueError("Recheck Studio marks: " + "; ".join(errors[:12]))
