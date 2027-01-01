# Isolated art review

Use this when comparing untrusted art outputs to the **reviewed playable** Aster. It returns a silhouette measurement, not an approval to deploy a model. This is an offline job, not an endpoint for running arbitrary agent code.

On a dedicated Linux Docker worker, from a trusted revision and with **no provider keys**:

```sh
# One trusted build with network access to the official images and package registries.
docker build -f tools/review/Dockerfile -t anime-chaos-review:local .

# Known pair for a first check.
tools/review/isolated.sh docs/aster/design.webp tools/blender/Aster-source.glb
# Or use one approved concept image and one self-contained, upright GLB:
tools/review/isolated.sh aireport/art/concept01/image.webp aireport/art/mesh01/model.glb
```

The shell script requires Python 3 and runs as your non-root UID. The image bakes a reference pose using the actual game skeleton; rebuild it after changing the rig. At runtime only two regular input files are mounted read-only. No source checkout, Docker socket, credentials, network interface other than loopback or package installation is needed. The root filesystem is read-only, privileges are dropped, memory, CPU and process counts are limited, and a fresh directory under `aireport/` accepts output. Enforce an external wall-clock limit and discard the worker VM for hostile inputs.

Read `fit.json` for overlap and symmetric contour error. `contour.png` compares the playable silhouette to the front drawing. `contours.png` adds the raw reconstruction plus twelve views. Cream = shared, amber = missing, violet = extra. Scores assume the same pose, axis and scale convention. Bad segmentation, incorrect orientation, omitted details and changed poses can all move the score. It is not a measure of artistic quality or a proof of geometry correctness.

For agent-assisted work, send only reviewed reports and a code snapshot into a separate disposable editing environment. Return a patch for review, not a modified deployable or an authenticated job. Never mount the Docker socket or run agent instructions in a credentialed process. See [SECURITY.md](../../SECURITY.md).
