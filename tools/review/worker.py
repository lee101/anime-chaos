"""Fixed entrypoint for the uncredentialed, offline silhouette review."""

import os
from pathlib import Path

from tools.aster.fit import compare


def review():
    if os.geteuid() == 0 or any(name.endswith("_API_KEY") for name in os.environ):
        raise SystemExit("Do not run the review as root or with provider keys.")
    if {p.name for p in Path("/sys/class/net").iterdir()} - {"lo"}:
        raise SystemExit("This worker requires --network none.")
    os.umask(0o077)
    compare(
        Path("/output"),
        Path("/input/design"),
        Path("/input/mesh"),
        prepared=Path("/pose"),
    )


if __name__ == "__main__":
    review()
