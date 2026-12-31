# Kaiju Chaos

[**Play in your browser**](https://kaijuchaos.xikhar.com/)

Take a kaiju through a coastal city, cut the supports out of a tower, or catch a slab of concrete and throw it back. The city, the creatures and the debris run in a custom TypeScript and WebGPU engine.

## First run

Pick **Zairax**, **Shiosaka Bay** and **Sandbox**. Hold the right mouse button until the Rift Beam fires, then sweep across the lower floors of a building. Press **V** to watch the collapse in replay.

For a different approach, try Volkrag’s Magma Breath or pull debris toward Orynth with Gravity Well. **Rampage** brings in the city’s defenses. **Rival Battle** pits two kaiju against each other. In **Field Report**, you photograph their fight from street level.

## Controls

| Keyboard and mouse | Action |
| --- | --- |
| WASD / mouse | Move / aim |
| Shift | Sprint or brace |
| Left mouse | Claw and bite |
| Hold right mouse | Charge and fire your power |
| F | Grab and throw |
| E / Q / Space | Smash / tail sweep / stomp |
| R | Roar |
| V / Esc | Replay / pause |

Gamepad and touch controls are also available. Use a WebGPU-capable browser with hardware acceleration enabled.

## Run locally

Install [Node.js 24 or newer](https://nodejs.org/), then run:

```sh
git clone https://github.com/xikhar/kaijuchaos.git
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

Vite writes the game and its assets to `dist/`. Serve that directory at the site root. Pushes to `main` build and deploy it to [GitHub Pages](https://kaijuchaos.xikhar.com/).
