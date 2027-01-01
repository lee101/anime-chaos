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

The launcher needs Python 3.11+ and a local Docker socket in `$XDG_RUNTIME_DIR/docker.sock` or `/var/run/docker.sock`. Do not run it as root. The reviewed image bakes the reference pose from the game skeleton. Rebuild after changing the rig.

### What crosses the boundary?

- **In:** exactly two bounded files, an image up to 12 MiB and a GLB up to 100 MiB, over stdin. The launcher rejects symlinks, non-regular files and oversized inputs. No Docker volume, repository, home directory, credentials or socket is mounted into the review container.
- **Inside:** a fixed non-root process, no network beyond loopback, a read-only root, temporary memory-backed scratch space, dropped capabilities, no new privileges and resource limits. The host stops the job after 180 seconds and requests container removal on timeout. Docker itself is privileged; use a disposable VM or comparably isolated infrastructure for hostile inputs.
- **Out:** a fixed-length packet of 14 numeric score pairs and two RGB rasters. The host rejects non-finite, out-of-range, truncated or excessive results. It supplies the filenames, writes its own JSON and encodes fresh PNGs under a new private `aireport/review.*` folder. No archive extraction, arbitrary logs or container-created files are accepted. A compromised worker could still return false scores or misleading images.

The offline transport tests (`npm run test:review`) do not require Docker. The Linux integration check builds the worker, exercises a rejected input and compares the [known design](../../docs/aster/design.webp) with the reconstruction. Do not put keys into that build or run it on a production host.

Read `fit.json` for overlap and symmetric contour error. `contour.png` compares the playable silhouette to the front drawing. `contours.png` adds the raw reconstruction plus twelve views. Cream = shared, amber = missing, violet = extra. Scores assume the same pose, axis and scale convention. Bad segmentation, incorrect orientation, omitted details and changed poses can all move the score. It is not a measure of artistic quality or a proof of geometry correctness.

For agent-assisted work, send only reviewed reports and a code snapshot into a separate disposable editing environment. Return a patch for review, not a modified deployable or an authenticated job. Never mount the Docker socket or run agent instructions in a credentialed process. See [SECURITY.md](../../SECURITY.md).
