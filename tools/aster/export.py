"""Build a one-draw skinned GLB with VRM 1.0 metadata and sparse facial targets."""

import json
import struct
from collections import defaultdict
from pathlib import Path

import numpy as np

from .binding import refine
from .geometry import SCALE, vertex_normals, world
from .palette import FINISH, atlas


class GLB:
    def __init__(self):
        self.binary = bytearray()
        self.doc = {
            "asset": {"version": "2.0", "generator": "Aster Atelier"},
            "bufferViews": [],
            "accessors": [],
        }

    def view(self, data):
        views = self.doc["bufferViews"]
        views.append(
            {"buffer": 0, "byteOffset": len(self.binary), "byteLength": len(data)}
        )
        self.binary.extend(data)
        self.binary.extend(bytes(-len(data) % 4))
        return len(views) - 1

    def accessor(self, arr, *, bounds=False, normalized=False, sparse=False):
        a = np.ascontiguousarray(arr)
        if not np.isfinite(a).all():
            raise ValueError("Non-finite accessor")
        components = {1: "SCALAR", 2: "VEC2", 3: "VEC3", 4: "VEC4", 16: "MAT4"}
        component_types = {
            "float32": 5126,
            "uint32": 5125,
            "uint16": 5123,
            "uint8": 5121,
        }
        entry = {
            "componentType": component_types[str(a.dtype)],
            "type": components[a.shape[-1]],
            "count": len(a),
        }
        if bounds:
            entry.update(min=a.min(axis=0).tolist(), max=a.max(axis=0).tolist())
        if normalized:
            entry["normalized"] = True
        if sparse:
            ids = np.flatnonzero(np.any(a != 0, axis=1)).astype("<u4")
            if not len(ids):
                raise ValueError("Empty target")
            entry["sparse"] = {
                "count": len(ids),
                "indices": {
                    "componentType": 5125,
                    "bufferView": self.view(ids.tobytes()),
                },
                "values": {"bufferView": self.view(a[ids].tobytes())},
            }
        else:
            entry["bufferView"] = self.view(a.tobytes())
        self.doc["accessors"].append(entry)
        return len(self.doc["accessors"]) - 1

    def write(self, path):
        self.doc["buffers"] = [{"byteLength": len(self.binary)}]
        header = json.dumps(self.doc, allow_nan=False, separators=(",", ":")).encode()
        header += b" " * (-len(header) % 4)
        with Path(path).open("wb") as f:
            f.write(
                struct.pack(
                    "<4sIII4s",
                    b"glTF",
                    2,
                    28 + len(header) + len(self.binary),
                    len(header),
                    b"JSON",
                )
            )
            f.write(header)
            f.write(struct.pack("<I4s", len(self.binary), b"BIN\0"))
            f.write(self.binary)


def skin(part, ids):
    names = [k for k in part.bones if np.any(part.bones[k])]
    count = part.xyz.size // 3
    w = np.zeros((count, max(4, len(names))), dtype=np.float64)
    joints = np.zeros(w.shape, dtype=np.uint16)
    for i, name in enumerate(names):
        w[:, i] = np.broadcast_to(part.bones[name], part.xyz.shape[:-1]).ravel()
        joints[:, i] = ids[name]
    if w.min() < -1e-5 or not np.allclose(w.sum(1), 1, atol=0.0001):
        raise ValueError("Bad weights: " + part.name)
    choose = np.argsort(-w, axis=1, kind="stable")[:, :4]
    w = np.take_along_axis(w, choose, 1)
    joints = np.take_along_axis(joints, choose, 1)
    w = np.maximum(w, 0)
    w = (w / w.sum(1, keepdims=True)).astype("<f4")
    joints[w == 0] = 0
    return joints, w


def spring_data(m, ids):
    colliders = []
    groups = []
    springs = []
    for name, (start, end, radius) in m.colliders.items():
        shape = {
            "offset": world(start, vector=True).tolist(),
            "tail": world(end, vector=True).tolist(),
            "radius": radius / SCALE,
        }
        groups.append({"name": name, "colliders": [len(colliders)]})
        colliders.append({"node": ids[name], "shape": {"capsule": shape}})
    order = list(m.colliders)
    for name, chain, stiffness, drag, radius, contacts in m.chains:
        joints = [
            {
                "node": ids[key],
                "hitRadius": radius / SCALE,
                "stiffness": stiffness,
                "gravityPower": 0,
                "dragForce": drag,
            }
            for key in chain
        ]
        spring = {"name": name, "joints": joints}
        if contacts:
            spring["colliderGroups"] = [order.index(key) for key in contacts]
        springs.append(spring)
    return {
        "specVersion": "1.0",
        "colliders": colliders,
        "colliderGroups": groups,
        "springs": springs,
    }


def avatar(m, ids, mesh_id, targets):
    human = {name: {"node": ids[name]} for name, (_, _, hum) in m.bones.items() if hum}
    meta = {
        "name": "Aster",
        "version": "1.2",
        "authors": ["Anime Chaos"],
        "references": ["https://github.com/lee101/anime-chaos"],
        "licenseUrl": "https://vrm.dev/licenses/1.0/",
        "avatarPermission": "everyone",
        "allowExcessivelyViolentUsage": True,
        "commercialUsage": "corporation",
        "creditNotation": "required",
        "allowRedistribution": True,
        "modification": "allowModificationRedistribution",
    }
    preset = {}
    for i, name in enumerate(targets):
        preset[name] = {
            "morphTargetBinds": [{"node": mesh_id, "index": i, "weight": 1}]
        }
        if name.startswith("blink"):
            preset[name]["overrideLookAt"] = "block"
    look = {"type": "expression", "offsetFromHeadBone": [0, 0.052, 0.07]}
    for axis in ["HorizontalInner", "HorizontalOuter", "VerticalDown", "VerticalUp"]:
        look["rangeMap" + axis] = {"inputMaxValue": 36, "outputScale": 1}
    return {
        "specVersion": "1.0",
        "meta": meta,
        "humanoid": {"humanBones": human},
        "lookAt": look,
        "firstPerson": {"meshAnnotations": [{"node": mesh_id, "type": "auto"}]},
        "expressions": {"preset": preset},
    }


def correctives(nodes, ids):
    # Humanoid retargeters drive only the standard bones. In VRM viewers the
    # sibling bend helpers still need to inherit part of each local rotation.
    for side in ("left", "right"):
        for destination, driver, weight, roll in [
            ("Deltoid", "UpperArm", 0.45, False),
            ("Elbow", "LowerArm", 0.5, False),
            ("Knee", "LowerLeg", 0.5, False),
            ("Pronation", "Hand", 0.44, True),
            ("Radius", "Hand", 0.85, True),
        ]:
            entry = {"source": ids[side + driver], "weight": weight}
            if roll:
                entry["rollAxis"] = "X"
            nodes[ids[side + destination]]["extensions"] = {
                "VRMC_node_constraint": {
                    "specVersion": "1.0",
                    "constraint": {"roll" if roll else "rotation": entry},
                }
            }


def assemble(m, path, fields=None):
    glb = GLB()
    doc = glb.doc
    if fields:
        doc["asset"]["extras"] = {"fittedWeights": True}
    size, color, orm = atlas(m)
    doc["images"] = [
        {"name": label, "mimeType": "image/png", "bufferView": glb.view(data)}
        for label, data in [("Aster | pigment", color), ("Aster | finish", orm)]
    ]
    doc["textures"] = [{"source": 0}, {"source": 1}]
    doc["materials"] = [
        {
            "name": "Aster | nocturne",
            "doubleSided": True,
            "pbrMetallicRoughness": {
                "baseColorTexture": {"index": 0},
                "metallicRoughnessTexture": {"index": 1},
            },
            "extensions": {
                "VRMC_materials_mtoon": {
                    "specVersion": "1.0",
                    "shadeColorFactor": [0.68, 0.59, 0.74],
                    "shadeMultiplyTexture": {"index": 0},
                    "shadingShiftFactor": -0.12,
                    "shadingToonyFactor": 0.76,
                    "outlineWidthMode": "worldCoordinates",
                    "outlineWidthFactor": 0.00095,
                    "outlineColorFactor": [0.028, 0.011, 0.035],
                    "outlineLightingMixFactor": 0.2,
                    "parametricRimColorFactor": [0.07, 0.048, 0.105],
                    "parametricRimFresnelPowerFactor": 3.8,
                }
            },
        }
    ]
    ids = {k: i for i, k in enumerate(m.bones)}
    nodes = []
    transforms = []
    for key, (parent, pos, _) in m.bones.items():
        relative = world(pos)
        if parent:
            nodes[ids[parent]].setdefault("children", []).append(ids[key])
            relative -= world(m.bones[parent][1])
        nodes.append({"name": key, "translation": relative.tolist()})
        mat = np.eye(4)
        mat[3, :3] = -world(pos)
        transforms.append(mat.flatten())
    correctives(nodes, ids)
    mesh_id = len(nodes)
    nodes.append({"name": "Aster", "skin": 0, "mesh": 0})
    doc.update(
        scene=0,
        scenes=[{"nodes": [ids["hips"], mesh_id]}],
        nodes=nodes,
        skins=[
            {
                "name": "Aster",
                "joints": list(ids.values()),
                "skeleton": ids["hips"],
                "inverseBindMatrices": glb.accessor(np.array(transforms, dtype="<f4")),
            }
        ],
    )
    names = list(dict.fromkeys(key for p in m.parts for key in p.morphs))
    values = defaultdict(list)
    morphs = defaultdict(list)
    normals = defaultdict(list)
    parts = []
    faces = []
    n = 0
    for i, p in enumerate(m.parts):
        pos = world(p.xyz).reshape(-1, 3)
        tile = m.materials[p.tile]
        vertices = len(pos)
        parts.append([p.name, n, vertices])
        faces.append(p.faces + n)
        values["POSITION"].append(pos)
        normals[p.smooth_group or i].append(i)
        values["TEXCOORD_0"].append(tile.coords(p.uv, size).reshape(-1, 2))
        values["COLOR_0"].append(p.tint.reshape(-1, 3))
        kind, rough, metal, outline = FINISH[tile.finish]
        material = np.broadcast_to([kind, rough, metal, outline], (vertices, 4)).copy()
        if p.cloth is not None:
            material[:, 3] = 2 + np.ravel(p.cloth)
        values["_ASTER"].append(material)
        joints, weights = skin(p, ids)
        if fields:
            weights = refine(fields, p.name, pos, joints, weights, ids)
        values["JOINTS_0"].append(joints)
        values["WEIGHTS_0"].append(weights)
        for name in names:
            delta = p.morphs.get(name)
            morphs[name].append(
                np.zeros_like(pos)
                if delta is None
                else world(delta, vector=True).reshape(-1, 3)
            )
        n += vertices
    values["NORMAL"] = [None] * len(m.parts)
    for members in normals.values():
        positions = np.vstack([values["POSITION"][i] for i in members])
        group_faces = []
        offset = 0
        for i in members:
            group_faces.append(m.parts[i].faces + offset)
            offset += parts[i][-1]
        smoothed = vertex_normals(positions, np.vstack(group_faces))
        offset = 0
        for i in members:
            length = parts[i][-1]
            override = m.parts[i].normals
            local = (
                smoothed[offset : offset + length]
                if override is None
                else override.reshape(-1, 3)
            )
            if not np.allclose(np.linalg.norm(local, axis=1), 1, atol=0.001):
                raise ValueError("Invalid normal in " + m.parts[i].name)
            values["NORMAL"][i] = local
            offset += length
    attrib = {}
    for key, arrays in values.items():
        data = np.vstack(arrays).astype("<u2" if key == "JOINTS_0" else "<f4")
        attrib[key] = glb.accessor(data, bounds=key == "POSITION")
    index = np.vstack(faces).reshape(-1, 1).astype("<u4" if n > 65535 else "<u2")
    prim = {"attributes": attrib, "indices": glb.accessor(index), "material": 0}
    mesh = {"name": "Aster", "primitives": [prim], "extras": {"parts": parts}}
    if names:
        prim["targets"] = [
            {
                "POSITION": glb.accessor(
                    np.vstack(morphs[key]).astype("<f4"), bounds=True, sparse=True
                )
            }
            for key in names
        ]
        mesh["extras"]["targetNames"] = names
    doc["meshes"] = [mesh]
    doc["extensionsUsed"] = [
        "VRMC_vrm",
        "VRMC_springBone",
        "VRMC_materials_mtoon",
        "VRMC_node_constraint",
    ]
    doc["extensions"] = {
        "VRMC_vrm": avatar(m, ids, mesh_id, names),
        "VRMC_springBone": spring_data(m, ids),
    }
    glb.write(path)
    print(
        f"{path}: {n} vertices, {len(index) // 3} triangles, {len(ids)} joints, {len(names)} expressions, {size}px atlas"
    )
