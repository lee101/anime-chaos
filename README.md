# Giant Chaos

Play as **Aster**, a giant anime heroine in a destructible coastal city, or choose **Play as Mio** on the title screen. This is a fork of [Kaiju Chaos by xikhar](https://github.com/xikhar/kaijuchaos). The original kaiju still appear as rivals.

![Aster from eight angles](docs/aster/heroine/angles.jpg)

**Aster** is an original adult character with a fitted red-and-gold costume, rigged ponytail and animated face. [Download Aster's VRM](public/aster.vrm) · [Portrait](docs/aster/heroine/detail.png) · [Motion extremes](docs/aster/heroine/extension.jpg) · [Rebuild and inspect](tools/aster/README.md). The title screen downloads the same VRM the game is using.

**Mio Starbell by V5 Games**, from Netwrck's VRM collection. [Download the Starlight VRM](public/hero.vrm) or open [the Blender scene](tools/blender/Mio.blend). The VRM is also available from the game's selection screen. Its embedded VRM 1.0 usage terms and attribution apply.

## First run

Pick **Rift Beam**, **Shiosaka Bay** and **Sandbox**. Hold the right mouse button until the beam fires, then sweep across the lower floors of a building. Press **V** to watch the collapse in replay.

Switch powers to use Magma Breath or pull debris toward you with Gravity Well. **Rampage** brings in the city's defenses. **Rival Battle** pits your heroine against a kaiju. In **Field Report**, you photograph their fight from street level.

![Firing Rift Beam in Sandbox](docs/beam.jpg)

## Controls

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

Gamepad and touch controls are also available. Use a WebGPU-capable browser with hardware acceleration enabled.

## Run locally

Install [Node.js 24 or newer](https://nodejs.org/), then run:

```sh
git clone -b giant-heroine https://github.com/lee101/kaijuchaos.git
cd kaijuchaos
npm ci
npm run dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). WebGPU requires a secure context: use localhost for development and HTTPS when hosting.

## Build

```sh
npm run check
npm run build
```

Vite writes the game and its assets to `dist/`. Serve that directory at the site root. With the dev server running and Chrome installed, run `npx playwright test --workers=1` to check walking and channeling each power.

## Character pipeline

### Aster

The playable character is a new, rig-first mesh based on [the original concept](docs/aster/design.webp), not a skeleton applied to the earlier static reconstruction. The game samples foot placement, two-arm aiming, facial expression, muscle and joint correctives, cloth and hair from the simulation clock. The original damage, movement, grabs, attack contacts and power traces are preserved. Aster projects energy from her palms to the true trace origin; effective reach can extend beyond her visible hands. VRM viewers use the embedded SpringBone settings and their own animation system, not the game's extra solvers.

### Mio Starbell

Run `python3 tools/starbell.py` to regenerate the avatar from `tools/mio.vrm`. The generator projects Mio's facial features and nine expression targets onto a sculpted face, rebuilds the body, hair and outfit, and adds 16 VRM spring chains. See [Blender instructions](tools/blender/README.md) for rebuilding the editable scene, walk, sprint and facial animations.

| Front | Three-quarter | Back | Profile |
|---|---|---|---|
| ![Front](docs/mio/0.png) | ![Walking](docs/mio/-45.png) | ![Back](docs/mio/180.png) | ![Profile](docs/mio/90.png) |
| ![Blink](docs/mio/22.png) | ![Portrait](docs/mio/-16.png) | ![Rear](docs/mio/135.png) | ![Book](docs/mio/-100.png) |

The game steps left and right hair chains independently and drives the skirt with three linked rings of 24 radial springs. The waist is pinned; turn, acceleration, stride, landing and the raised knee influence the skirt. Each replay pose stores its own spring samples. This is a reduced cloth model, not full mesh self-collision. [Symplect3D v0.4.0](https://github.com/tuzuminami/symplect3d/releases/tag/v0.4.0) was a reference, not a runtime dependency.

SpringBone-compatible VRM viewers use 12 skirt chains with thigh capsules, two hair chains with a torso capsule and separate ribbon and journal chains. Blender has keyed previews rather than the game's solver. Renderer and viewer motion will differ.

The game loads the same VRM via GLTFLoader. Its WebGPU renderer targets Mio's specific single vertex-colored mesh, joint layout and morph names, not arbitrary VRMs. It animates her at runtime using the simulated stride, attack and power state. The original simulation still determines collisions, grab reach, sweep radius and power origins, so these can extend beyond the displayed character.
