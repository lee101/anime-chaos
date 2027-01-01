#!/bin/sh
# Use a reviewed local image. Only the supplied image and GLB are inputs.
set -eu
umask 077

if [ "$#" -ne 2 ] || [ "$(id -u)" = 0 ]; then
  echo "Usage (non-root): tools/review/isolated.sh design.webp reconstruction.glb" >&2
  exit 2
fi
for f in "$1" "$2"; do
  if [ ! -f "$f" ] || [ -L "$f" ]; then
    echo "Inputs must be regular files." >&2
    exit 2
  fi
done
if [ -L aireport ]; then
  echo "Refusing a symlinked output root." >&2
  exit 2
fi

absolute() {
  python3 -IS -c 'import pathlib,sys; p = str(pathlib.Path(sys.argv[1]).resolve(strict=True)); sys.exit("Unsupported mount path") if any(c in p for c in ",\"\r\n") else print(p)' "$1"
}
design=$(absolute "$1")
mesh=$(absolute "$2")
mkdir -p aireport
out=$(mktemp -d aireport/review.XXXXXXXX)
target=$(absolute "$out")
unset NETWRCK_API_KEY SIMPLEXGEN_API_KEY MANIFOLDGEN_API_KEY

docker run --rm --pull=never --init --network=none --read-only \
  --user "$(id -u):$(id -g)" --cap-drop=ALL --security-opt=no-new-privileges \
  --memory=2g --memory-swap=2g --cpus=2 --pids-limit=96 \
  --ulimit fsize=16777216:16777216 --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m \
  --mount "type=bind,src=$design,dst=/input/design,readonly" \
  --mount "type=bind,src=$mesh,dst=/input/mesh,readonly" \
  --mount "type=bind,src=$target,dst=/output" \
  anime-chaos-review:local
echo "Review: $out/fit.json and $out/contours.png"
