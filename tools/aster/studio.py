"""Orbit and expression proofs. Run in Blender 4.5 with -- folder [portrait|orbit|face|body]."""

import math
import sys
from pathlib import Path

import bpy
from mathutils import Euler, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from provenance import record, sha


def cel(material):
    tree = material.node_tree

    def node(kind, connections=None, **kw):
        n = tree.nodes.new("ShaderNode" + kind)
        for k, v in kw.items():
            setattr(n, k, v)
        for k, v in (connections or {}).items():
            if isinstance(v, bpy.types.NodeSocket):
                tree.links.new(v, n.inputs[k])
            else:
                n.inputs[k].default_value = v
        return n.outputs[0]

    def mathnode(op, a, b):
        return node("Math", {0: a, 1: b}, operation=op)

    def blend(a, b, f, op="MIX"):
        return node("MixRGB", {0: f, 1: a, 2: b}, blend_type=op)

    def dot(a, b):
        v = node("VectorMath", {0: a, 1: b}, operation="DOT_PRODUCT")
        return v.node.outputs["Value"]

    def ramp(f, knots):
        a = node("ValToRGB", {0: f})
        r = a.node.color_ramp
        r.interpolation = "EASE"
        for i, (x, color) in enumerate(knots):
            e = r.elements[i] if i < 2 else r.elements.new(x)
            e.position = x
            e.color = (*color, 1)
        return a

    def is_kind(i):
        return node("Math", {0: kind, 1: i, 2: 0.1}, operation="COMPARE")

    out = next(n for n in tree.nodes if n.type == "OUTPUT_MATERIAL")
    bsdf = next(n for n in tree.nodes if n.type == "BSDF_PRINCIPLED")
    paint = bsdf.inputs["Base Color"].links[0].from_socket
    attr = node("Attribute", attribute_name="_ASTER")
    split = node("SeparateXYZ", {0: attr}).node
    kind, _rough, _metal = split.outputs
    geometry = node("NewGeometry").node
    normal = geometry.outputs["Normal"]
    incoming = geometry.outputs["Incoming"]
    facing = mathnode("ABSOLUTE", dot(normal, incoming), 0)
    shine = node("VectorMath", {0: incoming, 1: (-1, -1, -1)}, operation="MULTIPLY")
    reflected = node("VectorMath", {0: shine, 1: normal}, operation="REFLECT")
    direct = dot(normal, Vector((-0.55, -0.78, 0.65)).normalized())
    light = mathnode("ADD", 0.5, mathnode("MULTIPLY", direct, 0.5))
    shade = ramp(
        light,
        [
            (0, (0.43, 0.37, 0.57)),
            (0.375, (0.66, 0.59, 0.72)),
            (0.42, (0.83, 0.79, 0.87)),
            (0.9, (1.04, 1.0, 0.98)),
        ],
    )
    face = mathnode("ADD", is_kind(2), mathnode("ADD", is_kind(3), is_kind(4)))
    shade = blend(shade, (1, 0.97, 0.99, 1), mathnode("MULTIPLY", face, 0.81))
    pigment = blend(paint, shade, 1.0, "MULTIPLY")

    def times(a, b):
        return mathnode("MULTIPLY", a, b)

    def plus(a, b):
        return mathnode("ADD", a, b)

    def band(a, b, signal):
        x = node(
            "MapRange",
            {0: signal, 1: a, 2: b},
            clamp=True,
            interpolation_type="SMOOTHSTEP",
        )
        return x

    def streak(signal, start, end, soft):
        return times(band(start - soft, start, signal), band(end + soft, end, signal))

    # Two long studio cards and a dark flag give lacquer a crisp reflection
    # without turning hair and skin into the same polished plastic.
    leather, cloth, hair, socks, gem, metal = (is_kind(k) for k in [7, 6, 5, 10, 9, 8])
    rx, ry, rz = node("SeparateXYZ", {0: reflected}).node.outputs
    stripe = plus(rx, times(rz, 0.24))
    vertical = plus(
        streak(stripe, -0.633, -0.606, 0.024),
        times(0.63, streak(stripe, 0.71, 0.727, 0.018)),
    )
    falloff = band(0.32, -0.47, ry)
    canopy = times(
        streak(plus(rz, times(rx, 0.22)), 0.61, 0.638, 0.014),
        streak(rx, -0.47, 0.31, 0.068),
    )
    bright = times(streak(stripe, -0.621, -0.608, 0.011), band(-0.11, 0.78, rz))
    reflected_light = plus(
        times(plus(times(vertical, 0.057), times(canopy, 0.068)), plus(0.079, falloff)),
        times(bright, 0.172),
    )
    glaze = times(
        reflected_light, plus(leather, plus(times(metal, 5), times(socks, 0.15)))
    )
    pigment = blend(pigment, (1, 0.88, 0.89, 1), glaze, "ADD")
    glint = dot(reflected, Vector((-0.48, -0.90, 0.44)).normalized())
    gloss = mathnode("POWER", mathnode("MAXIMUM", glint, 0.0), 217)
    spec = plus(
        plus(times(metal, 1.5), times(gem, 0.86)),
        plus(times(leather, 0.137), times(socks, 0.039)),
    )
    pigment = blend(pigment, (1.0, 0.96, 0.91, 1), times(gloss, spec), "ADD")
    # Across-grain highlights travel with the curved ribbons of the locks.
    tangent = node("Tangent", direction_type="UV_MAP", uv_map="")
    fibre = mathnode("ABSOLUTE", dot(tangent, reflected), 0)
    satin = times(
        plus(
            streak(rz, 0.234, 0.313, 0.045), times(0.26, streak(rz, 0.38, 0.421, 0.019))
        ),
        times(hair, plus(0.003, times(0.024, band(0.24, 0.071, fibre)))),
    )
    pigment = blend(pigment, (0.59, 0.55, 1.0, 1), satin, "ADD")
    silk = times(times(streak(rz, 0.21, 0.36, 0.19), cloth), 0.017)
    pigment = blend(pigment, (1, 0.24, 0.12, 1), silk, "ADD")
    rim = band(0.61, 0.17, facing)
    strength = plus(
        plus(times(cloth, 0.044), times(metal, 0.3)), plus(0.012, times(hair, 0.035))
    )
    pigment = blend(pigment, (0.57, 0.42, 0.94, 1), times(rim, strength), "ADD")
    contact = node(
        "AmbientOcclusion", {"Distance": 0.052}, samples=5, only_local=True
    ).node.outputs["AO"]
    shadow = times(
        mathnode("SUBTRACT", 1.0, contact),
        mathnode("SUBTRACT", 0.66, times(face, 0.37)),
    )
    pigment = blend(pigment, (0.42, 0.19, 0.38, 1), shadow, "MULTIPLY")
    outline = times(
        band(0.21, 0.056, facing),
        mathnode("SUBTRACT", 0.81, plus(times(face, 0.43), times(is_kind(1), 0.54))),
    )
    pigment = blend(pigment, (0.15, 0.065, 0.17, 1), outline, "MULTIPLY")
    cut = times(
        band(0.035, 0.10, facing), times(band(0.23, 0.1, facing), times(gem, 0.43))
    )
    pigment = blend(pigment, (1.0, 0.21, 0.05, 1), cut, "ADD")
    tree.links.new(node("Emission", {0: pigment}), out.inputs[0])


def pose(bone, x=0, y=0, z=0):
    basis = bone.bone.matrix_local.to_quaternion()
    r = Euler((x, -z, y), "XZY").to_quaternion()
    bone.rotation_mode = "QUATERNION"
    bone.rotation_quaternion = basis.inverted() @ r @ basis


def setup(folder):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(folder / "aster.glb"))
    scene = bpy.context.scene
    rig = next(o for o in scene.objects if o.type == "ARMATURE")
    mesh = next(o for o in scene.objects if o.type == "MESH")
    cel(mesh.data.materials[0])
    bones = rig.pose.bones
    for s, side in ((1, "left"), (-1, "right")):
        pose(bones[side + "UpperArm"], z=-s * 1.24)
        pose(bones[side + "LowerArm"], y=-s * 0.18)
        if side + "Deltoid" in bones:
            pose(bones[side + "Deltoid"], z=-s * 1.24 * 0.45)
            pose(bones[side + "Elbow"], y=-s * 0.09)
    scene.world = bpy.data.worlds.new("Ivory")
    scene.world.color = (0.8, 0.825, 0.9)
    scene.view_settings.view_transform = "Standard"
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 5
    scene.cycles.max_bounces = 0
    scene.cycles.use_denoising = False
    scene.render.use_persistent_data = True
    scene.render.resolution_percentage = 100
    scene.render.image_settings.compression = 12
    scene.render.image_settings.color_mode = "RGB"
    scene.render.fps = 24
    bpy.ops.object.camera_add()
    camera = scene.camera = bpy.context.object
    camera.data.type = "ORTHO"
    return scene, rig, mesh


def frame(scene, angle=0, elevation=0, region="body"):
    if region == "portrait":
        width, height = 700, 700
        center, scale = 169, 0.454
    elif region == "bust":
        width, height = 720, 960
        center, scale = 269, 0.82
    elif region == "legs":
        width, height = 600, 900
        center, scale = 931, 1.27
    else:
        width, height = 780, 1180
        center, scale = 669, 2.01
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    target = Vector((0, 0, (1328 - center) / 720))
    a = math.radians(angle)
    camera = scene.camera
    camera.location = target + Vector(
        (6 * math.sin(a), -6 * math.cos(a), 6 * math.tan(math.radians(elevation)))
    )
    camera.rotation_euler = (
        (target - camera.location).to_track_quat("-Z", "Y").to_euler()
    )
    camera.data.ortho_scale = scale


def render(scene, folder, stem):
    scene.render.filepath = str(folder / f"{stem}.png")
    bpy.ops.render.render(write_still=True)


def proofs(folder, regions):
    model = sha(folder / "aster.glb")
    scene, _rig, mesh = setup(folder)
    for region in regions:
        stems = []
        if region == "face":
            keys = mesh.data.shape_keys.key_blocks
            for key in keys[1:]:
                frame(scene, -12, 4, "portrait")
                key.value = 1
                render(scene, folder, key.name)
                stems.append(key.name)
                key.value = 0
        else:
            views = [
                (0, 0),
                (34, 4),
                (90, 0),
                (148, 7),
                (180, 0),
                (-90, 0),
                (-40, -7),
                (-19, 12),
            ]
            for angle, elevation in views:
                frame(scene, angle, elevation, region)
                render(scene, folder, f"{region}{angle}")
                stems.append(f"{region}{angle}")
        record(folder, region + "-views.json", stems, model)


if __name__ == "__main__":
    args = sys.argv[sys.argv.index("--") + 1 :]
    proofs(Path(args[0]).resolve(), args[1:] or ["body"])
