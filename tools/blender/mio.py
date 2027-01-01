"""Build the Blender authoring scene from a VRM 1.0 humanoid."""

import argparse
import sys
from math import cos, pi, radians, sin
from pathlib import Path

import bpy
from mathutils import Euler, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portable import portable


def animate(rig, bones, name, duration, speed):
    def pose(key, pitch=0, roll=0, yaw=0):
        bone = bones[key]
        basis = bone.bone.matrix_local.to_quaternion()
        rotation = Euler(tuple(map(radians, (pitch, roll, yaw))), "YZX").to_quaternion()
        bone.rotation_mode = "QUATERNION"
        bone.rotation_quaternion = basis.inverted() @ rotation @ basis
        bone.keyframe_insert("rotation_quaternion", frame=frame, group=key)

    action = bpy.data.actions.new(name)
    action.use_fake_user = True
    rig.animation_data_create().action = action
    hips = bones["hips"]
    for step in range(duration + 1):
        frame = step + 1
        phase = 2 * pi * step / duration
        stride = cos(phase)
        sway = sin(phase)
        pose("hips", roll=2 * sway, yaw=-4 * stride)
        pose("spine", pitch=3 * speed, yaw=5 * stride)
        pose("chest", pitch=2 * speed, yaw=4 * stride)
        pose("head", pitch=-4 * speed + sin(2 * phase), roll=-2 * sway, yaw=-4 * stride)
        pose("Journal0", pitch=(5 + 3 * sin(2 * phase - 0.8)) * speed, roll=4 * sway)
        pose("Ribbon0", pitch=3 * sin(2 * phase - 0.5), roll=3 * stride)
        for tail in ["TailL", "TailR"]:
            for i in range(3):
                pose(tail + str(i), pitch=6 * speed if not i else 0, roll=4 * speed * sin(phase - 0.5 * i))
        for sector in range(12):
            angle = sector * pi / 6
            for row in range(2):
                lag = phase - 0.38 * (row + 1)
                push = max(0, sin(2 * angle) * cos(lag))
                flare = (2.0 + 6 * push - 1.7 * cos(angle)) * speed / (1 + row)
                pose(
                    f"Hem{sector:02d}_{row}",
                    pitch=-flare * cos(angle),
                    roll=-flare * sin(angle),
                    yaw=3 * sin(lag),
                )
        for side, sign in (("left", 1), ("right", -1)):
            swing = sign * stride
            lift = max(0, -sign * sway)
            thigh = speed * (21 * swing + 17 * lift)
            knee = speed * (6 + 36 * lift + 5 * max(0, sign * sway))
            pose(side + "UpperLeg", pitch=-thigh)
            pose(side + "LowerLeg", pitch=knee)
            pose(side + "Foot", pitch=thigh - knee + 14 * lift)
            pose(side + "UpperArm", pitch=21 * speed * swing, roll=sign * 71)
            pose(side + "LowerArm", pitch=-speed * (13 - 7 * swing))
        hips.location = Vector((0, 0, 0))
        bpy.context.view_layer.update()
        offset = max(foot.bone.head_local.z - foot.head.z for foot in (bones["leftFoot"], bones["rightFoot"]))
        hips.location = hips.bone.matrix_local.to_quaternion().inverted() @ Vector((0.025 * sway, 0, offset))
        hips.keyframe_insert("location", frame=frame, group="hips")
    for curve in action.fcurves:
        curve.modifiers.new("CYCLES")


def animate_face(mesh):
    keys = mesh.data.shape_keys
    for name, frames in {
        "blink": [(1, 0), (31, 0), (33, 1), (36, 0), (97, 0)],
        "happy": [(1, 0), (37, 0), (53, 0.7), (78, 0.7), (97, 0)],
    }.items():
        key = keys.key_blocks[name]
        for frame, value in frames:
            key.value = value
            key.keyframe_insert("value", frame=frame)
    keys.animation_data.action.name = "Mio | Blink and smile"


def studio(scene):
    scene.world = bpy.data.worlds.new("Studio")
    scene.world.color = (0.055, 0.072, 0.14)
    scene.view_settings.view_transform = "Standard"
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 16
    scene.render.resolution_x, scene.render.resolution_y = 720, 900
    scene.render.resolution_percentage = 100
    target = Vector((0, 0, 0.98))
    bpy.ops.object.camera_add(location=(2.2, -7, 1.6))
    camera = scene.camera = bpy.context.object
    camera.rotation_euler = (target - camera.location).to_track_quat("-Z", "Y").to_euler()
    camera.data.type = "ORTHO"
    camera.data.ortho_scale = 2.35
    for position, watts, color in [
        ((-2, -3, 4), 210, (1, 0.9, 0.84)),
        ((2, -3, 2), 115, (0.8, 0.9, 1)),
        ((1, 2, 3), 260, (0.7, 0.8, 1)),
    ]:
        bpy.ops.object.light_add(type="AREA", location=position)
        light = bpy.context.object
        light.data.energy, light.data.color, light.data.size = watts, color, 3
        light.rotation_euler = (target - light.location).to_track_quat("-Z", "Y").to_euler()
        light.hide_set(True)
    for area in bpy.context.screen.areas:
        if area.type == "VIEW_3D":
            view = area.spaces.active
            view.shading.color_type = "VERTEX"
            view.overlay.show_extras = False
            view.overlay.show_relationship_lines = False
            view.region_3d.view_location = target
            view.region_3d.view_rotation = camera.rotation_euler.to_quaternion()
            view.region_3d.view_distance = 3.2


def build(args):
    bpy.ops.wm.read_homefile(use_empty=True)
    if args.addon:
        import addon_utils

        sys.path.insert(0, str(args.addon.resolve()))
        addon_utils.enable("VRM_Addon_for_Blender", default_set=True)
    result = bpy.ops.import_scene.vrm(filepath=str(args.input.resolve()), use_addon_preferences=False)
    if result != {"FINISHED"}:
        raise RuntimeError("VRM import failed")
    scene = bpy.context.scene
    rig = next(o for o in scene.objects if o.type == "ARMATURE")
    mesh = next(o for o in scene.objects if o.type == "MESH" and o.data.shape_keys)
    vrm = rig.data.vrm_addon_extension.vrm1
    mapping = vrm.humanoid.human_bones.human_bone_name_to_human_bone()
    bones = {k.value: rig.pose.bones[b.node.bone_name] for k, b in mapping.items() if b.node.bone_name}
    bones.update(
        {
            bone.name: bone
            for bone in rig.pose.bones
            if bone.name.startswith(("Tail", "Journal", "Ribbon", "Hem"))
        }
    )
    rig.show_in_front = False
    rig.data.display_type = "STICK"
    animate(rig, bones, "Mio | Sprint", 16, 1.55)
    animate(rig, bones, "Mio | Walk", 24, 1)
    animate_face(mesh)
    scene.render.fps = 24
    scene.frame_start, scene.frame_end = 1, 96
    scene.frame_set(1)
    studio(scene)
    bpy.ops.object.select_all(action="DESELECT")
    bpy.context.view_layer.objects.active = rig
    bpy.ops.file.pack_all()
    portable()
    bpy.ops.wm.save_as_mainfile(filepath=str(args.output.resolve()), compress=True)
    if args.preview:
        scene.render.filepath = str(args.preview.resolve())
        bpy.ops.render.render(write_still=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--addon", type=Path, help="Parent folder of VRM_Addon_for_Blender")
    parser.add_argument("--preview", type=Path)
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else None)
    try:
        build(args)
    finally:
        if args.addon:
            import addon_utils

            addon_utils.disable("VRM_Addon_for_Blender", default_set=True)
