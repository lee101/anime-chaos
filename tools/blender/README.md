# Mio Starbell

Open `Mio.blend` in Blender 4.5 with the [VRM add-on](https://github.com/saturday06/VRM-Addon-for-Blender/releases/tag/v4.10.8)
enabled for VRM editing. The source character is Mio Starbell by V5 Games;
the pleated skirt and trim come from `tools/starbell.py`.

Play frames 1-96 at 24 fps for four walk cycles and a blink/smile.
Select the armature and switch actions in the Dope Sheet's Action Editor
for `Mio | Walk` (24 frames), `Mio | Sprint` (16 frames) or the imported
T-pose. The mesh has nine shape keys beyond Basis. Render with F12.
These actions are for Blender; the game poses the VRM directly at runtime.

To rebuild from the repository root with the add-on enabled:

```sh
blender --background --python-exit-code 1 --python tools/blender/mio.py -- public/hero.vrm Mio-rebuilt.blend --preview Mio.png
```

Alternatively unzip the non-extension add-on as
`/path/to/addons/VRM_Addon_for_Blender` and use a clean Blender session:

```sh
blender --background --factory-startup --python-exit-code 1 --python tools/blender/mio.py -- public/hero.vrm Mio-rebuilt.blend --addon /path/to/addons
```

Rebuilding starts a blank scene. It does not merge edits from a previous
Blender file or replace the game's VRM.
