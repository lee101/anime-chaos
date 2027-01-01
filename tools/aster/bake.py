"""Blender 4.5: bake the game sampler to an editable, packed, in-place motion reel."""

import argparse
import sys
from pathlib import Path

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from poses import Animation, review_samples
from provenance import verified
from studio import frame, setup

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "blender"))
from portable import portable


def organize(material):
    """Lay out the studio lighting graph while keeping the original PBR branch."""
    tree = material.node_tree
    output = next(n for n in tree.nodes if n.type == "OUTPUT_MATERIAL")
    pbr = next(n for n in tree.nodes if n.type == "BSDF_PRINCIPLED")
    pbr.label = "Atlas preview | reconnect to Surface for ordinary PBR"
    output.label = "Aster | studio"
    depth = {}

    def locate(node, column):
        if depth.get(node, -1) >= column:
            return
        depth[node] = column
        for socket in node.inputs:
            for link in socket.links:
                locate(link.from_node, column + 1)

    locate(output, 0)
    locate(pbr, 1)
    rows = {}
    for n, column in sorted(depth.items(), key=lambda pair: pair[1]):
        y = rows.get(column, 0)
        n.location = (-column * 340, -y)
        rows[column] = y + {
            "BSDF_PRINCIPLED": 860,
            "TEX_IMAGE": 425,
            "NEW_GEOMETRY": 410,
            "VALTORGB": 390,
            "MAP_RANGE": 375,
        }.get(n.type, 320)
        n.select = False
        if n.type == "TEX_IMAGE" and "pigment" in n.image.name:
            tree.nodes.active = n


def trajectory(clip):
    n = len(clip.frames)
    rotations = np.empty((n, len(clip.joints), 4), np.float32)
    scales = np.empty_like(clip.scales)
    moving = [clip.hips] + [b for b, *_ in clip.slides]
    offsets = np.empty((n, len(moving), 3), np.float32)
    for f in range(n):
        # Use exactly the same glTF-to-Blender basis conversion and quaternion
        # hemisphere correction as the independent extreme-pose renderer.
        clip.pose(f)
        for i, (bone, *_) in enumerate(clip.joints):
            rotations[f, i] = bone.rotation_quaternion[:]
            scales[f, i] = bone.scale[:]
        for i, bone in enumerate(moving):
            offsets[f, i] = bone.location[:]
    for i, (bone, *_) in enumerate(clip.joints):
        yield bone.name, bone.path_from_id("rotation_quaternion"), rotations[:, i]
        yield bone.name, bone.path_from_id("scale"), scales[:, i]
    for i, bone in enumerate(moving):
        yield bone.name, bone.path_from_id("location"), offsets[:, i]
    spin = np.unwrap([f["sweep"] for f in clip.frames])
    yield "World turn", "rotation_euler", np.column_stack((spin * 0, spin * 0, spin))


def curves(action, tracks, fixed):
    from keys import simplify

    moving = [
        (name, path, i, values)
        for name, path, matrix in tracks
        for i, values in enumerate(matrix.T)
        if np.ptp(values) >= 1e-7
    ]
    matrix = np.column_stack([v for *_, v in moving])
    bounds = np.array(
        [
            1.2e-6 if "location" in path or name.endswith(("Leg", "Foot")) else 1e-5
            for name, path, *_ in moving
        ]
    )
    mask = simplify(matrix, bounds, fixed)
    linear = (
        bpy.types.Keyframe.bl_rna.properties["interpolation"].enum_items["LINEAR"].value
    )
    for k, (name, path, channel, samples) in enumerate(moving):
        ids = np.flatnonzero(mask[:, k])
        error = np.max(
            abs(np.interp(np.arange(len(samples)), ids, samples[ids]) - samples)
        )
        if not np.isfinite(error) or error > bounds[k] + 1e-10:
            raise ValueError("Key reduction failed: " + path)
        points = np.column_stack((ids + 1, samples[ids])).astype(np.float32)
        curve = action.fcurves.new(path, index=channel, action_group=name)
        keys = curve.keyframe_points
        keys.add(len(points))
        keys.foreach_set("co", points.ravel())
        keys.foreach_set("interpolation", np.full(len(points), linear, dtype=np.int32))
        curve.update()


def tracks(clip, folder):
    rig = clip.rig
    rig.rotation_mode = "XYZ"
    body = bpy.data.actions.new("Aster | Combat and locomotion")
    face = bpy.data.actions.new("Aster | Expression and gaze")
    report = verified(folder)
    fixed = review_samples(report)
    fixed.update(report["contacts"].values())
    for i, f in enumerate(clip.frames):
        if f["tick"] == 0:
            fixed.update((i - 1, i))
    curves(body, trajectory(clip), fixed)
    expressions = [
        ("Expression", key.path_from_id("value"), values[:, None])
        for key, values in zip(clip.keys, clip.expressions.T, strict=True)
    ]
    curves(face, expressions, fixed)
    clip.pose(0)
    rig.animation_data_create().action = body
    clip.mesh.data.shape_keys.animation_data_create().action = face
    for action in (body, face):
        print(
            action.name,
            len(action.fcurves),
            "curves",
            sum(len(c.keyframe_points) for c in action.fcurves),
            "keys",
        )


def presentation(scene, clip):
    rig = clip.rig
    mesh = clip.mesh
    rig.name = "Aster | Armature"
    rig.data.name = "Aster | Performance rig"
    rig.data.display_type = "STICK"
    mesh.name = "Aster | Costume and figure"
    mesh.data.name = "Aster | Deformable surface"
    mesh.data.shape_keys.name = "Aster | Facial targets"
    mesh.data.materials[0].name = "Aster | Cel lacquer"
    organize(mesh.data.materials[0])
    groups = {}
    for b in rig.data.bones:
        if b.name.startswith("Hem"):
            label, palette = "Pleated skirt", "THEME01"
        elif b.name.startswith(("Pony", "Veil", "Fan")) or any(
            k in b.name for k in ("Curl", "Fringe", "Earring")
        ):
            label, palette = "Hair and fringe", "THEME06"
        elif b.name.startswith("Bust") or b.name.endswith(
            ("Deltoid", "Elbow", "Knee", "Bicep", "Calf", "Quad", "Radius", "Pronation")
        ):
            label, palette = "Support and correctives", "THEME04"
        elif any(
            finger in b.name
            for finger in ("Index", "Thumb", "Middle", "Ring", "Little")
        ):
            label, palette = "Fingers", "THEME09"
        else:
            label, palette = "Body", "THEME03"
        if label not in groups:
            groups[label] = rig.data.collections.new(label)
        groups[label].assign(b)
        b.color.palette = palette

    scene.name = "Anime Chaos | Aster"
    scene.frame_start, scene.frame_end = 1, len(clip.frames)
    scene.render.fps = round(1 / clip.dt)
    scene.render.filepath = "//renders/aster-"
    scene.render.use_file_extension = True
    scene.sync_mode = "FRAME_DROP"
    frame(scene, -16, 4)
    scene.camera.name = "Aster | Atelier camera"
    scene.camera.data.ortho_scale = 2.14
    scene.render.resolution_x = scene.render.resolution_y = 1080
    scene.camera.data.passepartout_alpha = 0.96
    chapters = []
    for f, sample in enumerate(clip.frames, 1):
        if sample["tick"] == 0:
            scene.timeline_markers.new(sample["name"], frame=f)
            chapters.append(f"{f:4}    {sample['name']}")
        if sample["tick"] == sample.get("contact"):
            for action in (
                rig.animation_data.action,
                mesh.data.shape_keys.animation_data.action,
            ):
                action.pose_markers.new("Contact | " + sample["name"]).frame = f
    note = bpy.data.texts.new("READ ME")
    note.write(
        "ASTER | ANIME CHAOS\n\nIn-place animation samples at 60 Hz. Each timeline marker begins a new clip.\n"
        "Select the armature for body curves; the figure's shape keys carry expression curves.\n"
        "For the neutral T-pose: switch the armature to Rest Position and mute the shape key action.\n"
        "Press F12 for the Cycles studio look. The game uses its own WebGPU lighting.\n"
        "Use the distributed VRM for VRM-specific metadata and spring settings.\n"
        "Credit: Aster by Anime Chaos | https://github.com/lee101/anime-chaos\n\n"
        + "\n".join(chapters)
        + "\n"
    )
    bpy.ops.object.select_all(action="DESELECT")
    rig.select_set(True)
    bpy.context.view_layer.objects.active = rig
    scene.frame_set(1)
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type == "VIEW_3D":
                space = area.spaces.active
                space.overlay.show_overlays = False
                space.shading.type = "SOLID"
                space.shading.color_type = "TEXTURE"
                space.shading.light = "FLAT"
                view = space.region_3d
                view.view_location = (0, 0, 0.9)
                view.view_distance = 2.6
                view.view_perspective = "CAMERA"


def verify(folder):
    """Reopen the saved take; compare keyed pose data after evaluating Blender."""
    scene = bpy.context.scene
    rig = next(o for o in scene.objects if o.type == "ARMATURE")
    mesh = next(o for o in scene.objects if o.type == "MESH")
    clip = Animation(folder, rig, mesh)
    if not (rig.animation_data and mesh.data.shape_keys.animation_data):
        raise ValueError("Missing action")
    if len(scene.timeline_markers) != sum(f["tick"] == 0 for f in clip.frames):
        raise ValueError("Chapter markers lost")
    if any(im.type == "IMAGE" and not im.packed_file for im in bpy.data.images):
        raise ValueError("A texture was not packed")
    report = verified(folder)
    samples = review_samples(report)
    samples.update(i for i, f in enumerate(clip.frames) if f["tick"] == 0)
    samples.update([len(clip.frames) - 1, *range(0, len(clip.frames), 31)])
    worst = 0

    def data():
        return np.array(
            [
                list(b.location) + list(b.rotation_quaternion) + list(b.scale)
                for b, *_ in clip.joints
            ]
        )

    for sample in sorted(samples):
        scene.frame_set(sample + 1)
        actual = data()
        face = [k.value for k in clip.keys]
        turn = rig.rotation_euler.z
        clip.pose(sample, spin=True)
        target = data()
        dots = (actual[:, 3:7] * target[:, 3:7]).sum(axis=1)
        target[dots < 0, 3:7] *= -1
        worst = max(
            worst,
            float(np.max(np.abs(actual - target))),
            float(np.max(np.abs(np.array(face) - clip.expressions[sample]))),
            abs(float(np.sin((turn - rig.rotation_euler.z) / 2))),
        )
    print(
        f"Reopened: {len(samples)} samples checked; worst channel deviation {worst:.8g}"
    )
    if worst > 2e-5:
        raise ValueError("The saved take differs from the sampled rig.")


def bake(folder, path):
    scene, rig, mesh = setup(folder)
    clip = Animation(folder, rig, mesh)
    tracks(clip, folder)
    presentation(scene, clip)
    bpy.ops.file.pack_all()
    portable()
    bpy.ops.wm.save_as_mainfile(filepath=str(path), compress=True, check_existing=False)
    bpy.ops.wm.open_mainfile(filepath=str(path), load_ui=False, use_scripts=False)
    verify(folder)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("folder", type=Path)
    cli.add_argument("--output", type=Path)
    cli.add_argument(
        "--verify", action="store_true", help="check the already-open Blender scene"
    )
    args = cli.parse_args(sys.argv[sys.argv.index("--") + 1 :])
    folder = args.folder.resolve()
    if args.verify:
        verify(folder)
    else:
        bake(folder, (args.output or folder / "Aster-Playable.blend").resolve())
