# Aster | reconstruction study

[Turntable](orbit.mp4) · [Static GLB](Aster.glb) · [Blender camera scene](../../tools/blender/Aster.blend) · [Front](front.png)

![Eight viewpoints](angles.jpg)

This page preserves the early static reconstruction study. Its camera is animated; the body isn't. The game now uses a separate [playable rig](../../public/aster.vrm), built in the [character workshop](../../tools/aster/). Compare [its pose extremes](heroine/extension.jpg) with these references. The optional [art client](../../tools/art/) can produce new design and reconstruction candidates.

## Sources

OmniServe Native Z-Image, low priority, one image per seed. [Sheet](sheet.webp) (418, 1344×768) and [design](design.webp) (421, 832×1344) are alternate interpretations. The asymmetric ponytail, black corset, gold edging, red flared hem and ankle boots carry across. The poses, tights and construction differ. Do not triangulate mismatched landmarks or count the extra drawings as calibrated photos.

Front prompt:

> Professional anime RPG character turnaround model sheet, pure solid white background, one single centered symmetrical front view standing full body head to toe A-pose. One stunning 29 year old adult woman, tall elegant mature hourglass figure, long athletic legs, generous bust, sophisticated confident beautiful adult face, amber eyes, long dark plum hair tied in a high flowing ponytail with golden crescent clasp, face framing bangs. Luxe black fitted low V neckline sleeveless corset with ornate gold filigree edging, ruby pendant choker, short flared crimson pleated miniskirt with gold piping over opaque black tights, high heel black leather ankle boots, black gloves. Neutral standing A pose arms spread 42 degrees away from sides. Entire figure head to toe including shoes visible in frame, margins. Exquisite clean anime linework rich cel shading, premium gacha game art, detailed luminous highlights.

[Raw reconstruction](../../tools/blender/Aster-source.glb): native TRELLIS.2-4B, design.webp only, seed 421, resolution 512, texture size 2048, target 100000 triangles. End-to-end request 102.5 s including scheduling, worker reported sampling 16.73 s. Generated the orbit **after** reconstruction using manifoldgen-site's local Blender ProdKit importer and anime shader, not hosted H3. It shows actual geometry, not new evidence for hidden surfaces.

## Rebuild from saved inputs

Run from repo root with Python 3.11, Blender 4.5.3 and FFmpeg. Set PRODKIT to manifoldgen-site/workers/prodkit if not in a sibling checkout. These fitting landmarks and projection coordinates are specific to this source and its pose.

```sh
mkdir -p report/aster
python -m pip install numpy scipy pillow trimesh opencv-python-headless
python tools/aster_fit.py tools/blender/Aster-source.glb report/aster/fit.glb
python tools/aster_surface.py report/aster/fit.glb report/aster/Aster.glb
python tools/aster_check.py tools/blender/Aster-source.glb report/aster/Aster.glb > report/aster/audit.json
blender -b --factory-startup -t 6 --python-exit-code 1 -P tools/blender/turntable.py -- report/aster/Aster.glb report/aster/film 96 5
ffmpeg -framerate 24 -i report/aster/film/%04d.png -c:v libx264 -crf 15 -pix_fmt yuv420p -movflags +faststart report/aster/orbit.mp4
```

For fast review replace `film 96 5` with `preview 8 1`. Persistent Cycles data, emission-based shading, zero indirect bounces, lossless PNG at low compression. Local render loop (excluding setup and encoding): 15.54 s for 96 frames at 720×1080 with the new reflective strip lighting. No endpoint changes.

## Acceptance criteria

Render each candidate to a fresh `aireport/<pass>` directory instead of `report/aster/film`, then run `python tools/aster_review.py aireport/<pass> --judge` **before** replacing any assets. This checks bind-pose limb volumes, verifies the frame sequence, computes silhouette metrics, and asks AG Helium Medium to compare eight angles against the current best and original design. Omit `--judge` for local-only checks. Keep review artifacts gitignored. A positive comparison does not imply animation readiness.

At 768 px subject height: optimize smooth horizontal scale and translation at 17 knots with robust regularized least squares. Accept only simultaneous improvements in foreground intersection-over-union and symmetric mean boundary distance. Then inspect the actual textured renders. The front-only metric missed forearm distortion and skirt penetration; this prompted revisions to the waist mask and separate 10-fold skirt.

| Front vs design | IoU ↑ | Mean boundary px ↓ |
| --- | ---: | ---: |
| Source | .760 | 6.00 |
| ±3% / 3 px | .792 | 5.30 |
| ±6% / 6 px | .808 | 4.90 |
| ±9% / 9 px | .813 | 4.73 |
| First skirt | .823 | 4.62 |
| First visual review, fused limbs | .821 | 4.59 |
| Separate limbs, wider stance | .699 | 6.52 |
| Separate limbs, tapered stance | .782 | 5.31 |
| Pressed pleats and chains | .782 | 5.33 |

The new silhouette deliberately departs from the crossed ankles in the primary drawing. The fitted legs, fingers, boots and cuffs are separate overlapping volumes, not continuous skin. The old reconstructed body ends inside the cuffs and skirt. Do not bind it automatically: rebuild joint loops and verify flexion and garment coverage first. The reflective strip in the Blender scene is a look-development shader, not a baked highlight or a runtime effect.

For a replacement Blender sculpt export a static upright +Y-up, +Z-facing GLB in the same A pose and run `aster_check.py` with it as the second argument. Orbit loss = 1 − mean IoU against the raw reconstruction (12 projections, yaw every 45°, diagonals at ±9° elevation). Here loss is .226; side view IoU .663. Opposite orthographic silhouettes are redundant. This is a drift check, not independent ground truth or an aesthetic score. A literal copy scores zero loss even with missing eyes. Reject candidates with poor profile, seams, clipping or failed articulation regardless of score.
