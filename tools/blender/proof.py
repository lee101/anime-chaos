"""Render the current Blender scene as a set of animation and silhouette checks."""

import sys
from math import cos, radians, sin
from pathlib import Path

import bpy
from mathutils import Vector

folder = Path(sys.argv[-1]).resolve()
folder.mkdir(exist_ok=True, parents=True)
s = bpy.context.scene
s.render.resolution_x, s.render.resolution_y = 420, 560
s.cycles.samples = 4
s.cycles.max_bounces = 3
s.cycles.use_denoising = True
for angle, frame in [(0, 7), (90, 1), (180, 13), (-45, 55), (135, 19), (-100, 5), (22, 33), (-16, 54)]:
    s.frame_set(frame)
    portrait = angle == -16
    target = Vector((0, 0, 1.52 if portrait else 0.91))
    a = radians(angle)
    camera = s.camera
    camera.location = target + Vector((7 * sin(a), -7 * cos(a), 0.42))
    camera.rotation_euler = (target - camera.location).to_track_quat("-Z", "Y").to_euler()
    camera.data.ortho_scale = 0.81 if portrait else 2.13
    s.render.filepath = str(folder / f"{angle}.png")
    bpy.ops.render.render(write_still=True)
