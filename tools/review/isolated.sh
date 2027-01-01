#!/bin/sh
# Use a reviewed local image. Only the supplied image and GLB are inputs.
set -eu
unset NETWRCK_API_KEY SIMPLEXGEN_API_KEY MANIFOLDGEN_API_KEY
exec python3 -IS tools/review/bridge.py "$@"
