"""Apply the offline sample stream to Blender's reoriented glTF rest bones."""

import json
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix, Quaternion, Vector

sys.path.insert(0, str(Path(__file__).resolve().parent))
from provenance import record, verified
from studio import frame, render, setup


class Animation:
    def __init__(self, folder, rig, mesh):
        data = json.loads((folder / "motion.json").read_text())
        self.frames = data["frames"]
        self.dt = data["step"]
        self.rig = rig
        self.mesh = mesh
        self.keys = [mesh.data.shape_keys.key_blocks[k] for k in data["channels"]]
        self.joints = []
        for name in data["bones"]:
            b = rig.pose.bones[name]
            b.rotation_mode = "QUATERNION"
            basis = b.bone.matrix_local.to_quaternion()
            self.joints.append((b, basis.inverted(), basis))
        samples = np.fromfile(folder / "motion.f32", "<f4").reshape(
            len(self.frames), -1
        )
        self.height = samples[:, 0]
        j = 1 + len(self.keys)
        self.expressions = samples[:, 1:j]
        k = j + 4 * len(self.joints)
        self.q = samples[:, j:k].reshape(len(samples), -1, 4)
        self.scales = samples[:, k : k + 3 * len(self.joints)].reshape(
            len(samples), -1, 3
        )
        self.shift = samples[:, k + 3 * len(self.joints) :]
        self.slides = [
            self.joints[data["bones"].index(name)] for name in data.get("slides", [])
        ]
        self.hips, self.to_local, _ = self.joints[data["bones"].index("hips")]

    def pose(self, index, spin=False):
        for (b, inverse, basis), (x, y, z, w), scales in zip(
            self.joints, self.q[index], self.scales[index], strict=True
        ):
            rotation = inverse @ Quaternion((w, x, -z, y)) @ basis
            if rotation.dot(b.rotation_quaternion) < 0:
                rotation.negate()
            b.rotation_quaternion = rotation
            if min(scales) != 1 or max(scales) != 1 or b.scale.length_squared != 3:
                x, y, z = scales
                local = (
                    inverse.to_matrix() @ Matrix.Diagonal((x, z, y)) @ basis.to_matrix()
                )
                b.scale = Vector(tuple(local[i][i] for i in range(3)))
        x, z = self.shift[index, :2] if self.shift.shape[1] else (0, 0)
        self.hips.location = self.to_local @ Vector((x, -z, self.height[index]))
        for i, (bone, inverse, _basis) in enumerate(self.slides):
            dx, dy, dz = self.shift[index, 2 + 3 * i : 5 + 3 * i]
            bone.location = inverse @ Vector((dx, -dz, dy))
        self.rig.rotation_euler.z = self.frames[index]["sweep"] if spin else 0
        for key, value in zip(self.keys, self.expressions[index], strict=True):
            key.value = value


def selections(report):
    extremes = report["extrema"]
    contacts = report["contacts"]
    clips = report["clips"]
    for title, key, angle in [
        ("reach", "right-reach-mm", 68),
        ("knee", "knee-mm", -32),
        ("hem", "hem-mm", 84),
        ("elbow", "elbow-deg", 33),
        ("shoulder", "shoulder-deg", -55),
        ("stretch", "stretch", 134),
        ("hair", "pony-mm", -146),
        ("rebound", "hair-speed", 54),
        ("support", "support-deg", 28),
        ("plant", "sole-error-mm", 91),
        ("stride", "hip-mm", -71),
        ("seam", "seam-mm", -25),
        ("snap", "slew-deg-tick", 37),
        ("hip", "hip-deg", -92),
        ("bend", "knee-deg", 86),
        ("pinch", "compression", 126),
        ("leftmost", "left-reach-mm", -47),
        ("lift", "lift-mm", 51),
    ]:
        yield title, extremes[key]["sample"], angle
    for name, angle in [
        ("left", 40),
        ("right", -45),
        ("bite", 13),
        ("smash", 73),
        ("tail", 19),
        ("stomp", -37),
        ("roar", 27),
    ]:
        yield name, contacts[name], angle
    for name in ["vesper", "nacre", "caldera"]:
        yield name, clips[name]["left-reach-mm"]["sample"], -28
        title = "intro-" + name
        if title in clips:
            yield (
                "title-" + name,
                clips[title]["support-deg"]["sample"] + 22,
                {"vesper": -18, "nacre": -30, "caldera": 28}[name],
            )
    if "defeat" in clips:
        yield "bow", contacts["defeat"] + 77, 38
        yield "kneel", contacts["defeat"], -88
    yield "windup", contacts["smash"] - 21, 14
    yield "guard", contacts["tail"], -71
    yield "spin", clips["tail"]["hem-mm"]["sample"], 137
    yield "overshoot", report["afterImpact"]["hem-mm"]["sample"], 96
    yield "post", report["afterImpact"]["pony-mm"]["sample"], 163
    yield "grip", clips["carry"]["left-reach-mm"]["sample"], 32
    yield "sprint", clips["sprint"]["knee-mm"]["sample"], 37
    yield "walking", clips["walk"]["lift-mm"]["sample"], -60
    yield "idle", clips["idle"]["support-deg"]["sample"], -13
    if "flex-pct" in extremes:
        yield "flex", extremes["flex-pct"]["sample"], 63


def details(report):
    peaks = report["extrema"]
    for label, metric, joint, yaw, pitch, scale in [
        ("collar", "shoulder-deg", "rightUpperArm", -46, 10, 0.49),
        ("hinge", "elbow-deg", "leftLowerArm", 54, 0, 0.41),
        ("cloth", "hem-mm", "leftUpperLeg", 58, 14, 0.72),
        ("patella", "knee-deg", "leftLowerLeg", 71, 6, 0.37),
        ("cuff", "knee-mm", "leftLowerLeg", 32, 15, 0.52),
        ("blink", "blink", "head", -15, 4, 0.42),
        ("clasp", "support-deg", "chest", 32, 8, 0.57),
        ("pronation", "wrist-deg", "rightHand", -142, 14, 0.37),
        ("scapula", "clavicle-deg", "rightShoulder", -139, 16, 0.62),
        ("instep", "ankle-deg", "leftFoot", 74, 6, 0.53),
        ("thigh", "hip-deg", "leftUpperLeg", 117, 12, 0.68),
        ("earring", "pendant-deg", "leftEarring0", 63, 2, 0.32),
        ("fringe", "fringe-deg", "head", -22, 7, 0.43),
        ("knit", "flex-pct", "rightBicep", -81, 12, 0.59),
    ]:
        if metric not in peaks:
            continue
        part = peaks[metric].get("part")
        if (
            part
            and joint.startswith(("left", "right"))
            and part.startswith(("left", "right"))
        ):
            if part.startswith("left") != joint.startswith("left"):
                yaw = -yaw
            joint = part
        yield label, peaks[metric]["sample"], joint, yaw, pitch, scale
    # The rear three-quarter view disambiguates a pinched shoulder from an
    # upper arm seen end-on as the far hand swings behind the torso.
    yield "backswing", peaks["support-deg"]["sample"], "rightUpperArm", -123, 17, 0.63
    wrist = peaks["wrist-deg"]
    for name, angle in [("palm", -22), ("wrist", -73), ("glove", 14)]:
        joint = wrist["part"]
        yield (
            name,
            wrist["sample"],
            joint,
            angle if joint.startswith("right") else -angle,
            18,
            0.4,
        )
    yield "palm-back", report["contacts"]["left"], "leftHand", 95, 56, 0.35
    yield "toe", report["contacts"]["stomp"], "leftFoot", 79, 4, 0.45
    yield "knuckle", report["contacts"]["right"], "rightMiddleProximal", -64, 16, 0.235
    yield "socket", report["contacts"]["smash"] - 21, "leftUpperArm", 19, 10, 0.54
    yield "grasp", report["contacts"]["bite"], "leftHand", 89, 14, 0.39
    yield "braid", report["contacts"]["right"], "head", 163, 19, 0.59


def review_samples(report):
    """Keep every rendered moment, including close-ups not in the wide shots."""
    return {frame[1] for group in (selections, details) for frame in group(report)}


def proofs(folder, only=None):
    scene, rig, mesh = setup(folder)
    animation = Animation(folder, rig, mesh)
    report = verified(folder)
    selected = {}
    for title, index, angle in selections(report):
        if only and title not in only:
            continue
        selected[title] = {"sample": index, "azimuth": angle, **animation.frames[index]}
        animation.pose(index)
        frame(scene, angle, 5)
        scene.render.resolution_x = 810
        scene.render.resolution_y = 940
        scene.camera.data.ortho_scale = 2.06
        if (
            title in {"kneel", "bow", "bend"}
            and animation.frames[index]["name"] == "defeat"
        ):
            scene.camera.location.z -= 0.28
            scene.camera.data.ortho_scale = 1.61
        if title.startswith("title-"):
            scene.camera.location.z += 0.365
            scene.camera.data.ortho_scale = 1.44
        if title in {"tail", "roar", "stretch", "elbow"}:
            scene.render.resolution_x = 1040
            scene.camera.data.ortho_scale = 2.46
        render(scene, folder, "pose-" + title)
    for title, index, joint, angle, pitch, scale in details(report):
        if only and "details" not in only and title not in only:
            continue
        selected[title] = {
            "sample": index,
            "azimuth": angle,
            "joint": joint,
            **animation.frames[index],
        }
        animation.pose(index)
        bpy.context.view_layer.update()
        frame(scene, angle, pitch)
        scene.render.resolution_x = scene.render.resolution_y = 704
        scene.camera.data.ortho_scale = scale
        center = rig.matrix_world @ rig.pose.bones[joint].head
        if joint in ("head", "leftUpperLeg", "rightUpperLeg"):
            center.z += 0.088
        if joint in ("leftFoot", "rightFoot"):
            center.z -= 0.094
        scene.camera.location += center - Vector((0, 0, (1328 - 669) / 720))
        render(scene, folder, "pose-" + title)
    (folder / "selected.json").write_text(json.dumps(selected, indent=2) + "\n")
    record(folder, "views.json", ["pose-" + k for k in selected], report["take"])


if __name__ == "__main__":
    args = sys.argv[sys.argv.index("--") + 1 :]
    proofs(Path(args[0]).resolve(), args[1:])
