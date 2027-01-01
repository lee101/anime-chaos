"""Blender: light and photograph the packed performance rig, without modifying it."""

import argparse
import math
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

# 30 fps output. Start and end shots use a moving target, the other cuts
# keep the horizon fixed to make foot placement and recovery easy to read.
SHOTS = [
    # clip, frames, source start/end ticks, camera endpoints (yaw, pitch, center, span)
    ("intro-vesper", 60, 57, 175, (-27, 7, 1.568, 0.607), (9, 4, 1.315, 1.16)),
    ("idle", 210, 0, 209, (-12, 7, 0.893, 2.044), (348, 7, 0.893, 2.044)),
    ("sprint", 45, 0, 79, (-68, 5, 0.865, 2.067), (-31, 8, 0.865, 2.067)),
    ("runningStomp", 60, 1, 106, (24, 8, 0.875, 2.053), (69, 4, 0.875, 2.053)),
    ("right", 36, 0, 61, (-64, 4, 1.15, 1.574), (-28, 8, 1.12, 1.688)),
    ("tail", 60, 0, 116, (33, 8, 0.857, 2.141), (4, 10, 0.857, 2.141)),
    ("smash", 60, 0, 109, (-46, 4, 1.036, 2.365), (-12, 8, 0.846, 2.03)),
    ("intro-nacre", 60, 7, 125, (-32, 5, 1.197, 1.421), (-10, 6, 1.492, 0.79)),
]


def stage(scene):
    """One seamless cyclorama with a paper gradient and actual shoe occlusion."""
    bpy.ops.mesh.primitive_plane_add(size=140, location=(0, 0, -0.0003))
    floor = bpy.context.object
    floor.name = "Atelier | paper"
    mat = bpy.data.materials.new(name="Atelier | porcelain")
    mat.use_nodes = True
    floor.data.materials.append(mat)
    tree = mat.node_tree
    tree.nodes.clear()

    def node(kind, feeds=None, *, out=0, **props):
        n = tree.nodes.new("ShaderNode" + kind)
        for k, v in props.items():
            setattr(n, k, v)
        for k, v in (feeds or {}).items():
            if isinstance(v, bpy.types.NodeSocket):
                tree.links.new(v, n.inputs[k])
            else:
                n.inputs[k].default_value = v
        if len(n.outputs):
            return n.outputs[out]

    def mathnode(op, a, b):
        return node("Math", {0: a, 1: b}, operation=op)

    def ramp(a, b, value):
        return node(
            "MapRange",
            {0: value, 1: a, 2: b},
            interpolation_type="SMOOTHSTEP",
            clamp=True,
        )

    def mix(a, b, fac, op="MIX"):
        return node("MixRGB", {0: fac, 1: a, 2: b}, blend_type=op)

    screen = node("TexCoord", out="Window")
    radius = node(
        "VectorMath", {0: screen, 1: (0.42, 0.61, 0)}, operation="DISTANCE", out="Value"
    )
    color = mix(
        (0.965, 0.922, 0.898, 1), (0.506, 0.55, 0.724, 1), ramp(0.04, 0.79, radius)
    )
    p = node("NewGeometry", out="Position")
    d = node("VectorMath", {0: p}, operation="LENGTH", out="Value")
    color = mix(color, (0.85, 0.829, 0.91, 1), ramp(1.26, 0.65, d))
    for r, w in [(0.791, 0.005), (0.82, 0.0025)]:
        edge = mathnode("ABSOLUTE", mathnode("SUBTRACT", d, r), 0)
        color = mix(color, (0.793, 0.49, 0.298, 1), ramp(w + 0.007, w - 0.002, edge))
    contact = node(
        "AmbientOcclusion", {"Distance": 0.21}, out="AO", samples=6, only_local=False
    )
    color = mix(color, (0.35, 0.24, 0.43, 1), ramp(1, 0.24, contact), "MULTIPLY")
    falloff = node(
        "VectorMath", {0: p, 1: (0.092, 0.125, 0)}, operation="DISTANCE", out="Value"
    )
    color = mix(color, (0.811, 0.747, 0.836, 1), ramp(0.68, 0.04, falloff), "MULTIPLY")
    node("OutputMaterial", {0: node("Emission", {0: color})})
    scene.render.film_transparent = False
    scene.render.use_persistent_data = True
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.image_settings.compression = 12


def camera(scene, yaw, pitch, height, span, offset=0):
    obj = scene.camera
    obj.data.type = "ORTHO"
    obj.data.ortho_scale = span
    a = math.radians(yaw)
    target = Vector((math.cos(a) * offset, math.sin(a) * offset, height))
    obj.location = target + Vector(
        (6 * math.sin(a), -6 * math.cos(a), 6 * math.tan(math.radians(pitch)))
    )
    obj.rotation_euler = (target - obj.location).to_track_quat("-Z", "Y").to_euler()


def margins(scene, mesh):
    """Distance to each edge as a fraction of the square frame, after skinning."""
    bpy.context.view_layer.update()
    body = mesh.evaluated_get(bpy.context.evaluated_depsgraph_get())
    coords = np.empty(3 * len(body.data.vertices), np.float32)
    body.data.vertices.foreach_get("co", coords)
    transform = scene.camera.matrix_world.inverted() @ body.matrix_world
    basis = np.asarray(transform, dtype=np.float32)[:2]
    xy = np.einsum("ki,ji->jk", basis[:, :3], coords.reshape(-1, 3)) + basis[:, 3]
    xy /= scene.camera.data.ortho_scale
    return 0.5 + np.r_[xy.min(axis=0), -xy.max(axis=0)]


def reel(args):
    scene = bpy.context.scene
    mesh = next(o for o in scene.objects if o.type == "MESH")
    markers = sorted((m.frame, m.name) for m in scene.timeline_markers)
    clips = {
        name: (
            frame,
            markers[i + 1][0] if i + 1 < len(markers) else scene.frame_end + 1,
        )
        for i, (frame, name) in enumerate(markers)
    }
    shots = [shot for shot in SHOTS if not args.turntable or shot[0] == "idle"]
    for name, _, start, end, *_ in shots:
        if name not in clips or start < 0 or clips[name][0] + end >= clips[name][1]:
            raise ValueError(
                "Load the reviewed Aster-Playable.blend before running the reel: "
                + name
            )
    count = sum(shot[1] for shot in shots)
    keep = set(args.frames) if args.frames else set(range(count))
    if not keep.issubset(range(count)):
        raise ValueError(f"Frame outside 0..{count - 1}")
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=True)
    if not args.framing:
        stage(scene)
    scene.cycles.samples = args.samples
    scene.render.resolution_x = scene.render.resolution_y = args.size
    first = 0
    clipped = []
    print(f"{count} frames @ 30 fps; rendering {len(keep)}", flush=True)
    for name, frames, start, end, op, close in shots:
        measured = []
        for i in range(frames):
            f = first + i
            if f not in keep:
                continue
            u = i / (frames if name == "idle" else frames - 1)
            t = u if name == "idle" else u * u * (3 - 2 * u)
            tick = start + (end - start) * i / (frames - 1)
            scene.frame_set(clips[name][0] + int(tick), subframe=tick % 1)
            pose = [a + t * (b - a) for a, b in zip(op, close, strict=True)]
            camera(scene, *pose, offset=0.033 if name.startswith("intro") else 0)
            if args.framing:
                measured.append((f, margins(scene, mesh)))
                continue
            scene.render.filepath = str(out / f"{f:04d}.png")
            bpy.ops.render.render(write_still=True)
        if measured:
            numbers, values = map(np.asarray, zip(*measured))
            low = values.min(axis=0)
            critical = numbers[values.argmin(axis=0)]
            print(
                name,
                "min. margin % (L B R T)",
                np.round(low * 100, 2),
                "at",
                critical,
                flush=True,
            )
            # The portrait shots deliberately crop the torso and arms.
            edges = (
                [3]
                if name.startswith("intro")
                else [0, 2, 3]
                if name == "right"
                else [0, 1, 2, 3]
            )
            if not np.isfinite(values).all() or (low[edges] < 0.015).any():
                clipped.append(name)
        first += frames
    if clipped:
        raise ValueError("Less than 1.5% subject margin: " + ", ".join(clipped))


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("output", type=Path)
    cli.add_argument("--size", type=int, default=1080)
    cli.add_argument("--samples", type=int, default=6)
    cli.add_argument(
        "--turntable", action="store_true", help="only the 360 degree idle shot"
    )
    cli.add_argument(
        "--framing",
        action="store_true",
        help="check subject framing instead of rendering",
    )
    cli.add_argument(
        "--frames", type=int, nargs="+", help="preview zero-based frame numbers"
    )
    args = cli.parse_args(sys.argv[sys.argv.index("--") + 1 :])
    if not 1 <= args.samples <= 256 or not 64 <= args.size <= 4096:
        cli.error("Choose 1..256 samples and a size in 64..4096.")
    reel(args)
