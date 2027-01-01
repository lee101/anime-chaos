"""Blender --background --python turntable.py -- model.glb outdir [frames] [samples]."""

import json
import math
import os
import sys
import time
from pathlib import Path

import bpy
from mathutils import Vector

root = Path(__file__).resolve().parents[3]
sys.path.insert(
    0, str(Path(os.getenv("PRODKIT", root / "manifoldgen-site/workers/prodkit")))
)
from lib import core, geo
from recipes import toon_shader

args = sys.argv[sys.argv.index("--") + 1 :]
model, out = map(Path, args[:2])
frames = int(args[2]) if len(args) > 2 else 96
samples = int(args[3]) if len(args) > 3 else 3
if min(frames, samples) < 1:
    raise ValueError("frames and samples must be positive")
out.mkdir(parents=True, exist_ok=True)
scene = core.reset()
objects = geo.import_model(str(model.resolve()))
geo.normalize(objects, 1.82)
style = dict(toon_shader.STYLE["anime"], shadow=(0.78, 0.76, 0.89), sat=1.02)
for material in {m for o in objects for m in o.data.materials if m}:
    toon_shader.toonify(
        material, style, 4, Vector((-3, -5, 7)).normalized(), False, None, False
    )
for obj in objects:
    for face in obj.data.polygons:
        face.use_smooth = True

scene.world = bpy.data.worlds.new("Porcelain")
scene.world.color = (0.83, 0.86, 0.94)
scene.view_settings.view_transform = "Standard"
scene.render.engine = "CYCLES"
scene.cycles.samples = samples
scene.cycles.use_denoising = False
scene.cycles.max_bounces = 0
scene.render.use_persistent_data = True
scene.render.image_settings.compression = 5
scene.render.resolution_x, scene.render.resolution_y = 720, 1080
scene.render.resolution_percentage = 100
scene.render.fps = 24
scene.frame_end = frames
bpy.ops.object.camera_add()
camera = scene.camera = bpy.context.object
camera.data.type = "ORTHO"
camera.data.ortho_scale = 2.06
target = Vector((0, 0, 0.91))
for i in range(frames + 1):
    a = math.tau * i / frames
    elevation = 0.16 * math.sin(2 * a)
    camera.location = target + 6 * Vector((math.sin(a), -math.cos(a), elevation))
    camera.rotation_euler = (
        (target - camera.location).to_track_quat("-Z", "Y").to_euler()
    )
    core.kf(camera, "location", i + 1, "LINEAR")
    core.kf(camera, "rotation_euler", i + 1, "LINEAR")
scene.frame_set(1)
scene.render.filepath = "//frames/"
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(
    filepath=str((out / "Aster.blend").resolve()), compress=True
)
start = time.monotonic()
for i in range(frames):
    scene.frame_set(i + 1)
    scene.render.filepath = str((out / f"{i:04}.png").resolve())
    bpy.ops.render.render(write_still=True)
elapsed = time.monotonic() - start
(out / "timing.json").write_text(
    json.dumps({"seconds": elapsed, "frames": frames, "samples": samples})
)
