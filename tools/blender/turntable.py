"""Blender --background --python turntable.py -- model.glb outdir [frames] [samples]."""

import json
import math
import os
import sys
import time
from pathlib import Path

import bpy
from mathutils import Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portable import portable

root = Path(__file__).resolve().parents[3]
sys.path.insert(
    0, str(Path(os.getenv("PRODKIT", root / "manifoldgen-site/workers/prodkit")))
)
from lib import core, geo
from lib.mats import NB
from recipes import toon_shader


def studio_glint(material):
    # ProdKit's Cycles toon path omits specular. Use a moving reflection of
    # a narrow strip light instead of baking a white stripe into the atlas.
    name = material.name.split(".")[0]
    if name not in {
        "Stocking",
        "Ankle boot",
        "Glove",
        "Cuff",
        "Ankle strap",
        "Buckle",
        "Braid",
        "Heel",
    }:
        return
    gold = name in {"Braid", "Buckle"}
    satin = name == "Stocking"
    power, strength = (30, 0.21) if satin else (40, 0.6) if gold else (48, 0.25)
    b = NB(material.node_tree, clear=False)
    emission = next(n for n in b.N if n.type == "EMISSION")
    base = emission.inputs[0].links[0].from_socket
    surface = b("ShaderNodeNewGeometry")
    reflected = b.vmath(
        "REFLECT",
        b.vmath("MULTIPLY", surface.outputs["Incoming"], (-1, -1, -1)),
        surface.outputs["Normal"],
    )
    strip = b.vmath("NORMALIZE", b.vmath("MULTIPLY", reflected, (1, 1, 0.45)))
    key = b.vmath("DOT_PRODUCT", strip, Vector((-0.65, -1, 0.03)).normalized()).outputs[
        "Value"
    ]
    shine = b.math("POWER", b.math("MAXIMUM", key, 0), power)
    strength = b.math("MULTIPLY", shine, strength)
    color = b.mix(strength, base, (1, 0.85, 0.56) if gold else (0.9, 0.88, 1), "ADD")
    b.set(emission.inputs[0], color)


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
    studio_glint(material)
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
portable()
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
