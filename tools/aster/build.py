"""Run with python -m tools.aster.build <output.vrm>."""

import argparse
import json
from pathlib import Path

from .anatomy import limbs
from .export import assemble
from .geometry import Model
from .hair import hair
from .palette import foundation
from .portrait import portrait
from .rig import skeleton
from .skirt import skirt
from .tailor import bodice

FIELDS = Path(__file__).with_name("flexion.json")


def build(path, fields=FIELDS):
    m = Model()
    foundation(m)
    skeleton(m)
    portrait(m)
    hair(m)
    bodice(m)
    limbs(m)
    skirt(m)
    assemble(m, path, json.loads(fields.read_text()) if fields else None)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("output", type=Path)
    group = cli.add_mutually_exclusive_group()
    group.add_argument(
        "--raw-weights",
        action="store_true",
        help="disable the fitted fields for calibration",
    )
    group.add_argument(
        "--fields",
        type=Path,
        default=FIELDS,
        help="use a proposed joint field before accepting it",
    )
    args = cli.parse_args()
    build(args.output, None if args.raw_weights else args.fields)
