"""Run with python -m tools.aster.build <output.vrm>."""

import argparse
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


def build(path):
    m = Model()
    foundation(m)
    skeleton(m)
    portrait(m)
    hair(m)
    bodice(m)
    limbs(m)
    skirt(m)
    assemble(m, path)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("output", type=Path)
    args = cli.parse_args()
    build(args.output)
