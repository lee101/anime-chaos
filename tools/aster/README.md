# Aster · rig and motion workshop

Run from the repository root. Aster is a 29-year-old original character built in a neutral T pose. The [playable VRM](../../public/aster.vrm) uses a single indexed skinned mesh, a shared hand-authored procedural color atlas, metallic/roughness map, MToon, expression gaze, finger chains and VRM 1.0 SpringBone. The earlier reconstructed model and stills under `docs/aster` are design references, **not** runtime inputs.

## Build a candidate

Use Python 3.11, Blender 4.5 LTS and Node 24+. These commands leave the installed avatar untouched. All reports, probe data and review sheets go under the ignored `aireport/` folder.

```sh
npm ci
out=aireport/candidate
mkdir -p "$out"
python3.11 -m venv aireport/env
. aireport/env/bin/activate
python -m pip install -r tools/aster/requirements.txt
python -m tools.aster.build "$out/aster.glb"
python -m tools.aster.audit "$out"
python -m tools.aster.contacts "$out" --every 1 --strict
```

The candidate is already a VRM; `.glb` lets Blender's built-in glTF importer read the same bytes. Use `cp "$out/aster.glb" public/aster.vrm` **only after review**. No Blender plug-in is needed for the proof renderer. Use a VRM add-on to edit VRM-specific metadata and springs.

## Inspect geometry and motion

```sh
blender -b --factory-startup --python-exit-code 1 -P tools/aster/studio.py -- "$out" body bust portrait face
blender -b --factory-startup --python-exit-code 1 -P tools/aster/poses.py -- "$out"
python -m tools.aster.sheets "$out"
blender -b --factory-startup --python-exit-code 1 -P tools/aster/compare.py -- "$out"
python -m tools.aster.compare "$out"
```

- `sample.ts` uses the actual pose code, action timings and fixed 60 Hz clock, with scripted movement and representative local aim targets. These are reproducible stress clips, not a recording of every possible match.
- `audit.json` records the peak values and sample indices for each clip and for the full run, including 15 ticks of follow-through after contact. Reach is the furthest forward glove/finger position. Hair and hem excursions are measured relative to a rigid head and pelvis. Linear metrics are in avatar millimeters, before the 34x giant scale. Hair tip speed is m/s. Edge ratios use deforming, non-expression edges at least 1.5 mm long; seam drift compares coincident rest vertices.
- `contacts.json` is a triangle-level overlap test between named surfaces, not an all-pairs self-collision proof. Counts are capped at 128 per pair per tick. For quicker iteration use `--every 10` (extrema and combat contacts are always included) or `--samples` with explicit sample indices. `--strict` fails on any detected intersection.
- `extension.jpg`, `actions.jpg`, `travel.jpg`, `limits.jpg` and `stage.jpg` label clip, tick and azimuth. Check the attack contact, strongest stretch, fastest joint, maximum knee lift, hair and hem excursions, then the recovery. The Cycles studio lighting is not the game's environment lighting. `compare.py` compares the actual evaluated Blender vertex positions against independent CPU skinning of the joint matrices sent to WebGPU, allowing 0.1 mm in avatar space.
- `npx playwright test tests/aster.spec.ts` checks VRM bindings, contact/replay poses, muscle volume, foot planting and casting origins without a browser. Run the full suite with the loopback development server running to check both characters and all three powers.

## Compare the design and tune deformation

For new art, see the optional [API client](../art/) and [isolated worker](../review/). Treat external files as untrusted. The commands below are for reviewed inputs only.

```sh
python -m tools.aster.fit "$out" --design docs/aster/design.webp --reconstruction tools/blender/Aster-source.glb
python -m tools.aster.calibrate "$out"
python -m tools.aster.weave "$out" --rounds 4
```

`fit` poses the playable mesh to match the illustration without changing its proportions. It compares silhouettes in a fixed projection and reports front IoU, drawing loss (1 − IoU), symmetric contour error in pixels and overlap with the reconstruction from 12 directions. Use `--design-only` if you have no matching reconstruction, or `--yaw 90`, `180` or `270` to align a differently oriented raw GLB. Look at `contour.png` and `contours.png`. Likeness scores depend on pose and background; the reconstructed back isn't ground truth.

`calibrate` fits mirrored shoulder and elbow corrections and holds back extreme poses for validation. `weave` searches cloth parameters against the real posed triangles, edge strain and worst frame-to-frame fold motion. The in-game cloth has 20 columns of four links, pinned at the waist, with bend, width and leg constraints. Bust support, muscle volume and the three tail sections are bounded secondary-motion approximations, not full tissue or textile solvers. These tools write suggestions, never change the source or publish art. Review fit, hero gameplay, profile and rear views, high-knee folds, elbow shape, skin lighting, contacts and follow-through before accepting numerical improvements.
