"""Catch accidentally mixed candidates and stale measurements, not adversarial input."""

import hashlib
import json


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def take(folder):
    names = ("aster.glb", "motion.json", "motion.f32", "skin.f32")
    return hashlib.sha256(
        "".join(sha(folder / name) for name in names).encode()
    ).hexdigest()


def verified(folder):
    audit = json.loads((folder / "audit.json").read_text())
    if audit.get("take") != take(folder):
        raise ValueError(
            "Changed rig or samples. Rerun tools.aster.audit on the current candidate."
        )
    return audit


def record(folder, filename, stems, identifier):
    data = {
        "take": identifier,
        "images": {key: sha(folder / (key + ".png")) for key in stems},
    }
    (folder / filename).write_text(json.dumps(data, indent=2) + "\n")
