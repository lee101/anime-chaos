# Aster · rig and motion workshop

Aster is an original 29-year-old character. Her [VRM 1.0](../../public/aster.vrm) uses an indexed skinned mesh, hand-authored color and material atlases, MToon, expression gaze, fingers, SpringBone and ten rotation constraints. The [static reconstruction](../../docs/aster/) is a reference, **not** the game rig.

## Reproduce a take

Use Python 3.11+, Node 24+ and Blender 4.5 LTS. Run from the repository root in a clean environment without API keys. The following steps work offline after dependency installation. They leave the installed character untouched. Use a **new** directory per experiment.

```sh
npm ci --ignore-scripts
python3.11 -m venv aireport/env
. aireport/env/bin/activate
python -m pip install --only-binary=:all: -r tools/aster/requirements.txt
python -m unittest tools.aster.test_workshop
out=aireport/candidate
mkdir "$out"
python -m tools.aster.build "$out/aster.glb"
python -m tools.aster.audit "$out"
python -m tools.aster.strain "$out" --every 1
python -m tools.aster.contacts "$out" --every 1 --strict
python -m tools.aster.report "$out"
```

The GLB is already a VRM. Its suffix lets Blender use the stock glTF importer. To test the exact shipped bytes, replace the `build` command with `cp public/aster.vrm "$out/aster.glb"`. Only copy a reviewed candidate in the other direction after visual and in-game checks. No add-on is needed for proofs. Use a VRM add-on when editing VRM-specific metadata and springs.

- **Sampling.** `sample.ts` exercises the game's real pose code, move timings, cloth and fixed 60 Hz clock. The scripted local targets and 23 stress clips are not a recording of every possible match. `audit.json` gives per-clip and global peaks, plus the first 15 ticks after impacts. Reach measures the furthest forward glove/finger. Hair and hem excursions are relative to the rigid head and pelvis. Distances are avatar millimeters before 34x world scale. Hair speed is m/s. Edge ratios exclude expression edges and edges shorter than 1.5 mm.
- **Deformation.** `strain.json` measures the largest and smallest stretches over **all directions** in a triangle's tangent plane, area ratio, and alignment with its transported bind normal. It samples nine authored regions, excluding bind altitudes below 0.6 mm. That alignment is a fold warning, not a self-intersection test.
- **Collision.** `contacts.json` records triangle intersections for 30 named pairs. Counts are capped at 128 per pair per tick. For iteration use `--every 10` (includes contacts and extrema) or `--samples` with explicit global indices. `--strict` fails on any intersection detected. These disjoint regions deliberately omit shared seams and intentional attachments. Passing does not prove absence of clipping.
- **Checks.** `report` requires full coverage, stable sample and model hashes and explicit regression budgets for floor contact, heel drift, seams, joint speed and deformation. It writes a private `review.md`. Rebuild downstream files whenever a candidate or take changes. The workflow on main repeats the motion checks on the shipped VRM without Blender, an agent or paid services.

## Motion Studio data

`src/studio/clips.ts` runs the same warm-up, 60 Hz cloth solver, action timing and inputs for the offline sampler and browser. Run `npm run dev` and open [the studio](http://127.0.0.1:5173/studio.html) for a live pose. Examples:

- `?clip=smash&frame=45` pauses at overhead impact. Each move starts at tick 0 and includes its last tick.
- `?peak=pony-mm` finds the largest ponytail displacement across moves. Add `&clip=brake` for just the braking move.
- `?face=surprised&frame=0&light=gold` isolates a face target with warm side light. **Copy pose link** also saves the current camera and overlay state.

The **Peaks** tab reads only the reviewed `src/studio/peaks.json`. It disables marks on a VRM hash mismatch. Values are computed at avatar scale from the game rig, not from the orbit camera. Joint rotations are local quaternion magnitudes (including twist), not anatomical bend angles. Reach measures forward extent. Hip offset is absolute vertical displacement. Ponytail and hem motion are measured relative to the head and pelvis. A marker identifies an extremum, **not a collision**. The shortest edge ratio uses the minimum. Traces are normalized per move and quantized to 36 display levels; compare the numeric values, not the height of two different plots. For exact samples use `measurements.npz`. Studio lighting, the WebGPU game and Blender use different shaders.

After a complete run, `report` writes `$out/peaks.json` with one row per metric per clip. It includes only the model hash, clip and joint identifiers, tick, reading and display curve. It excludes the two near-zero floor tests, paths, private screenshots and reviews. After manual approval, update **both** `public/aster.vrm` and `src/studio/peaks.json` from the same candidate and rerun:

```sh
python -m tools.aster.report "$out" --check-studio
npm run test:rig
```

On main, CI remeasures the published avatar and checks all selected ticks and curves, allowing floating-point rounding and tied extrema. The browser tests also exercise the no-WebGPU fallback, mobile controls, sharing and screenshot export.

## Review actual poses, not just the bind mesh

```sh
blender -b --factory-startup --disable-autoexec --python-exit-code 1 -P tools/aster/studio.py -- "$out" body bust portrait face
blender -b --factory-startup --disable-autoexec --python-exit-code 1 -P tools/aster/poses.py -- "$out"
blender -b --factory-startup --disable-autoexec --python-exit-code 1 -P tools/aster/compare.py -- "$out"
python -m tools.aster.compare "$out"
python -m tools.aster.report "$out" --visual
```

The visual report checks **every published pose panel** against its render hash and sampled tick. The Blender comparison measures evaluated vertices against independent CPU skinning of the matrices destined for WebGPU (0.1 mm tolerance). Open `review.md`, the labeled `extension`, `actions`, `travel`, `limits`, `joints`, `follow` and `stage` sheets, and the full-resolution PNGs. Check weight shifts, wrist twist from four directions, the armpit from front and back, knee lift, heel placement, hair lag, pleat opening and recovery. Compare `angles.jpg` and `express.jpg` to the portrait. Cycles lighting is not the in-game lighting.

For optional outside critique, read `rubric.txt` and review the stills first. In an **isolated reviewer account** with an authenticated `agy` CLI, add `--send-to-helium` to the visual report command to authorize sharing the concept, portrait, angles, expressions, extensions, joint close-ups, follow-through and stage sheets with Helium Medium. This can use quota. Add `--gameplay` only to include your own reviewed `live.jpg` and `gameplay.jpg` as well. The CLI receives re-encoded stills in a temporary working directory and a restricted environment. Its plan and sandbox flags are **not** a security boundary; see [security](../../SECURITY.md). The opinion is an untrusted `helium-medium.md`, never a command, score or promotion. Neither review step ships the report directory.

## Editable Blender scene and portable performance

To skip the bake, download the [Aster 1.2 release](https://github.com/lee101/anime-chaos/releases/tag/aster-v1.2.0) with the VRM, Blender scene, animated glTF and two silent previews. Place the five files next to `SHA256SUMS` and run `shasum -a 256 -c SHA256SUMS` or `sha256sum -c SHA256SUMS` in that folder.

```sh
python -m tools.aster.motion_glb "$out"
node tools/aster/check-motion.mjs "$out"
blender -b --factory-startup --disable-autoexec --python-exit-code 1 -P tools/aster/bake.py -- "$out"
blender -b --factory-startup --disable-autoexec "$out/Aster-Playable.blend" --python-exit-code 1 -P tools/aster/reel.py -- "$out/film" --framing
blender -b --factory-startup --disable-autoexec "$out/Aster-Playable.blend" --python-exit-code 1 -P tools/aster/reel.py -- "$out/film" --size 1080 --samples 6
ffmpeg -framerate 30 -i "$out/film/%04d.png" -c:v libx264 -crf 17 -pix_fmt yuv420p -movflags +faststart -an "$out/reel.mp4"
```

- `Aster-Performance.glb` is conventional PBR glTF with 23 in-place clips. It intentionally omits live VRM extensions to avoid double simulation. The Three.js check compares every original tick, bone matrix and active facial channel. It does not test texture decoding.
- `Aster-Playable.blend` is packed and re-opened for validation. The armature and facial action span the full 60 Hz timeline. Use chapter markers to find a clip. Key reduction preserves the sampled contacts and extrema. Disable any live spring solver on already-baked motion. See the [Blender guide](../blender/).
- `--framing` checks the projected mesh before rendering. The portraits intentionally crop the body. Preview with `--frames 0 60 165 360 590`. Use `--turntable` for just the 210-frame orbit, **in a fresh folder**. The full silent reel is 591 frames. Studio shots contain no gameplay VFX.

## Tune a candidate

For new inputs see the separate [art client](../art/) and [isolated comparison worker](../review/). Use these commands **only on trusted data**:

```sh
python -m tools.aster.fit "$out" --design docs/aster/design.webp --reconstruction tools/blender/Aster-source.glb
python -m tools.aster.calibrate "$out"
python -m tools.aster.weave "$out" --rounds 4
python -m tools.aster.plisse "$out"
raw=aireport/raw
mkdir "$raw"
python -m tools.aster.build "$raw/aster.glb" --raw-weights
python -m tools.aster.audit "$raw"
python -m tools.aster.flexion "$raw" --steps 125
mkdir aireport/fitted
python -m tools.aster.build aireport/fitted/aster.glb --fields "$raw/flexion.json"
```

`fit` poses the rig in a fixed projection without changing its proportions. It reports front IoU, drawing loss (1 − IoU), symmetric contour error in pixels and overlap with a reconstruction from 12 directions. Use `--design-only` or `--yaw 90`, `180` or `270` when appropriate. Inspect `contour.png` and `contours.png`. Pose and background affect the score. The reconstructed back is not ground truth.

`calibrate` fits mirrored shoulder and elbow slides. `flexion` fits compact weight fields with held-out peak poses, directional stretch and fold penalties. `weave` searches cloth parameters against the posed triangles. `plisse` adjusts ridge-to-valley binding. They write suggestions, never publish changes. The skirt has 20 columns of four links, with bend, width and leg constraints. Bust support, muscle volume, earrings and hair are bounded secondary-motion approximations, not full tissue or textile solvers. Repeat the same checks on each proposed change; reject metric wins with worse silhouettes or timing.
