# Anime Chaos

Play as **Aster** or **Mio Starbell**, two giant anime heroines in a destructible coastal city. Knock buildings down, fight a rival kaiju, and replay the collapse from street level. This is a public fork of [Kaiju Chaos by xikhar](https://github.com/xikhar/kaijuchaos).

![Aster selecting Rift Beam in the WebGPU game](docs/aster/heroine/select.webp)

[Download Aster VRM](https://github.com/lee101/anime-chaos/raw/refs/heads/main/public/aster.vrm) · [Download Mio VRM](https://github.com/lee101/anime-chaos/raw/refs/heads/main/public/hero.vrm) · [Motion Studio](#motion-studio) · [Build characters](tools/aster/) · [Art API guide](tools/art/)

**[Aster 1.2 downloads](https://github.com/lee101/anime-chaos/releases/tag/aster-v1.2.0)** — [Turntable](https://github.com/lee101/anime-chaos/releases/download/aster-v1.2.0/Aster-Orbit.mp4) · [Action reel](https://github.com/lee101/anime-chaos/releases/download/aster-v1.2.0/Aster-Reel.mp4) · [Editable Blender scene](https://github.com/lee101/anime-chaos/releases/download/aster-v1.2.0/Aster-Playable.blend) · [23 glTF clips](https://github.com/lee101/anime-chaos/releases/download/aster-v1.2.0/Aster-Performance.glb) · [SHA-256 checksums](https://github.com/lee101/anime-chaos/releases/download/aster-v1.2.0/SHA256SUMS)

## Play locally

Use [Node.js 24+](https://nodejs.org/) and a WebGPU-capable browser with hardware acceleration. **Playing, building, testing, and rebuilding the included character require no account, API key or credits.**

```sh
git clone https://github.com/lee101/anime-chaos.git
cd anime-chaos
npm ci
npm run dev
```

Open [127.0.0.1:5173](http://127.0.0.1:5173). Pick **Rift Beam → Shiosaka Bay → Sandbox**. Hold the right mouse button to charge, then sweep across the bottom floors of a building. Press **V** for the replay. Switch powers to spray **Magma Breath** or pull debris into a **Gravity Well**.

| Keyboard and mouse | Action |
| --- | --- |
| WASD / mouse | Move / aim |
| Shift | Sprint or brace |
| Left mouse | Strike combo |
| Hold right mouse | Charge and fire your power |
| F | Grab and throw |
| E / Q / Space | Smash / spin sweep / stomp |
| R | Roar |
| V / Esc | Replay / pause |

Try **Rampage** against the city defenses, **Rival Battle** against a kaiju or **Field Report** to photograph the fight. Gamepad and touch controls are available. **Play as Mio** on the title screen switches characters. **Download VRM** saves the same model that the game loads.

![Rift Beam in Sandbox](docs/aster/heroine/gameplay.jpg)

## Motion studio

Select **Motion studio** on the title screen, or open [studio.html](http://127.0.0.1:5173/studio.html) while the dev server is running. The studio uses WebGL 2, not WebGPU, and loads the same Aster file and animation code as the game. You don't need Blender, an account or a GPU cloud service.

![Aster at the measured peak of a running stomp in Motion Studio](docs/aster/heroine/studio.webp)

- **Motion** plays 23 in-place clips. Slow a move to 0.25×, scrub the 60 Hz timeline or jump to impact.
- **Peaks** finds 26 measurements across all moves or just the current one. Try [maximum knee height](http://127.0.0.1:5173/studio.html?peak=knee-mm), [skirt motion during a spin](http://127.0.0.1:5173/studio.html?clip=tail&peak=hem-mm) or [the ponytail after braking](http://127.0.0.1:5173/studio.html?clip=brake&peak=pony-mm). The diamond marks an extreme. The curve shows the relative change during that move.
- **Face** previews 17 expressions, including eye direction and speech shapes. Choose **Follow motion** to restore animation.
- Drag to orbit, pinch or scroll to zoom. With the canvas focused, use **A/D** to turn, **W/S** to tilt, **←/→** to step one frame, **Space** to pause. Use the camera tools to rotate, show joints, save a transparent PNG or copy a pose link. A loopback link works on another computer running its own copy at the same address.

The studio isolates deformation from gameplay effects. Its three light rigs and wireframe are inspection views, not the game's renderer. The [review guide](tools/aster/#motion-studio-data) explains the measurements and their limits.

## Character workshop

Aster is an original adult heroine. The playable avatar was modeled and rigged to match the [original concept](docs/aster/design.webp), not auto-rigged from the [static reconstruction study](docs/aster/). Her 204 joints and 17 facial targets support foot placement, hand targeting, gaze, muscle correctives, layered hair, earrings and a pleated skirt. The body, cloth and hair use the simulation clock so replay can reproduce the pose. Powers connect her palms to the original trace origin. The underlying gameplay reach, grab points and damage can extend beyond the visible hands.

![Aster from eight angles](docs/aster/heroine/angles.jpg)

- **Aster by Anime Chaos** — [rig, Blender scene and animation export](tools/aster/) · [portrait](docs/aster/heroine/detail.png) · [expressions](docs/aster/heroine/express.jpg) · [combat](docs/aster/heroine/actions.jpg) · [movement](docs/aster/heroine/travel.jpg).
- **Motion review** — [joint extensions](docs/aster/heroine/joints.jpg) · [reverse angles](docs/aster/heroine/follow.jpg) · [loading and recovery](docs/aster/heroine/limits.jpg) · [power poses](docs/aster/heroine/stage.jpg). The [workshop](tools/aster/) measures 23 stress clips, tests 30 targeted pairs of surfaces for intersections, and checks the Blender proofs against the game rig.
- **Mio Starbell by V5 Games**, from Netwrck — [Blender scene](tools/blender/Mio.blend) · [regeneration guide](tools/blender/). Her modified Starlight model has separate hair, skirt, ribbon and journal dynamics.
- The game targets these specific rigs. Compatible VRM viewers can use the embedded springs and Aster's bend and wrist constraints, not the game's additional solvers. Use the baked Blender or glTF take for the game motion. [Symplect3D](https://github.com/tuzuminami/symplect3d/releases/tag/v0.4.0) was a reference, not a runtime dependency.

## Optional paid art APIs

Use the [standalone Python client](tools/art/) to make new reference art. Choose **one** stage at a time, outside the browser. Python 3.11+; no SDK required.

| Provider | Key to inject into the art process only | Stages |
| --- | --- | --- |
| [Netwrck Account](https://netwrck.com/account) | `NETWRCK_API_KEY` | `concept` illustration or `rig` candidate |
| [SimplexGen Account](https://simplexgen.com/account) | `SIMPLEXGEN_API_KEY` | `mesh` Pixal3D or `trellis` reconstruction |
| [ManifoldGen Account](https://manifoldgen.com/account) | `MANIFOLDGEN_API_KEY` | `spin` hosted Blender turntable |

```sh
# No key, upload or charge. Preview locally, then look up public pricing.
python3 -IS tools/art/chaos_art.py concept
python3 -IS tools/art/chaos_art.py mesh --input docs/aster/design.webp
python3 -IS tools/art/chaos_art.py mesh --quote
```

For a paid job, add `--ask-key` and paste the selected key at the hidden terminal prompt, or inject just the named environment variable from a secret manager. **Never put keys in the source, a dotenv file, a command argument or a `VITE_*` variable.** The [step-by-step examples](tools/art/README.md#2-supply-one-key-authorize-one-job) require explicit authorization, a unique run name, public-upload consent and an estimate limit. Estimates are not provider spend caps.

New files stay under ignored `aireport/art/`, not in the game. Review the outputs with the [network-disabled comparison worker](tools/review/), then adapt a rig and inspect it in motion. Do not give a coding agent provider keys or a production shell. See [SECURITY.md](SECURITY.md).

## Check and build

```sh
npm run check
npm run test:rig
npm run test:art       # offline HTTP fixtures; Python 3.11+
npm run test:review    # offline worker protocol and isolation checks
npm run build
npm run check:dist
npm run preview
```

Preview at [127.0.0.1:4173](http://127.0.0.1:4173). For the browser suite, leave `npm run dev` running and use `npm test` in a second terminal with Chrome installed. Only `dist/` contains the static game; use HTTPS outside loopback. See [contributing](CONTRIBUTING.md) for checks and artifact review.

## Licensing

The new workshop software is [MIT-licensed](tools/LICENSE). The upstream game did not include a license, so this is **not** a blanket open-source grant for the whole game. The avatars carry their own VRM settings and attribution requirements. Read [rights and credits](LICENSES.md) before reuse.
