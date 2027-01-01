"""Rebuild public/hero.vrm from V5 Games' Mio Starbell v2 (Netwrck)."""

import json
import struct
from hashlib import sha256
from math import cos, hypot, sin, tau
from pathlib import Path

from atelier import dress

here = Path(__file__).resolve().parent
source = (here / "mio.vrm").read_bytes()
if sha256(source).hexdigest() != "d0c8011d1909045a86140e181df871896bbb17447cab58d70c71431904d81f77":
    raise ValueError("Expected V5 Games Mio Starbell v2")
end = 20 + struct.unpack_from("<I", source, 12)[0]
doc = json.loads(source[20:end])
views = doc["bufferViews"]
chunks = [source[end + 8 + v["byteOffset"] : end + 8 + v["byteOffset"] + v["byteLength"]] for v in views]
formats = ["<3f", "<3f", "<3f", "<4H", "<4f", "<3H"]
arrays = [list(struct.iter_unpack(fmt, data)) for fmt, data in zip(formats, chunks)]
positions, normals, colors, joints, weights, faces = arrays

gold = (1, 0.63, 0.15)
silk = (1, 0.79, 0.84)


def panel(points, color, joint=0):
    a, b, c = points[:3]
    u = [x - y for x, y in zip(b, a)]
    v = [x - y for x, y in zip(c, a)]
    n = [u[i - 2] * v[i - 1] - u[i - 1] * v[i - 2] for i in range(3)]
    normal = tuple(x / hypot(*n) for x in n)
    k = len(positions)
    for point in points:
        positions.append(point)
        normals.append(normal)
        colors.append(color)
        joints.append((joint, 0, 0, 0))
        weights.append((1, 0, 0, 0))
    for i in range(2, len(points)):
        faces.append((k, k + i - 1, k + i))


def twinkle(x, y, z, size, joint, direction=1):
    def edge(i):
        angle = i * tau / 8
        r = size if i % 2 == 0 else 0.35 * size
        return x + direction * r * cos(angle), y + 1.32 * r * sin(angle), z

    for i in range(8):
        center = (x, y, z + direction * size * 0.42)
        panel([center, edge(i), edge(i + 1)], gold if i % 2 else silk, joint)
        anchor = (x, y, z - direction * size * 1.25)
        panel([anchor, edge(i + 1), edge(i)], gold, joint)


dress(doc, chunks, arrays, panel, twinkle)

for i, (fmt, data) in enumerate(zip(formats, arrays)):
    chunks[i] = b"".join(struct.pack(fmt, *row) for row in data)
    doc["accessors"][i]["count"] = len(data) * (3 if i == 5 else 1)
for acc in doc["accessors"]:
    if "sparse" in acc:
        acc["count"] = len(positions)
for key, bound in [("min", min), ("max", max)]:
    doc["accessors"][0][key] = [bound(axis) for axis in zip(*positions)]
doc["nodes"][19]["name"] = "Mio Starbell"
doc["extensions"]["VRMC_vrm"]["meta"]["version"] = "3-celestial"
binary = bytearray()
for view, chunk in zip(views, chunks):
    view.update(byteOffset=len(binary), byteLength=len(chunk))
    binary.extend(chunk)
    binary.extend(bytes(-len(binary) % 4))
doc["buffers"][0]["byteLength"] = len(binary)
header = json.dumps(doc, separators=(",", ":")).encode()
header += b" " * (-len(header) % 4)
glb = struct.pack("<4sIII4s", b"glTF", 2, 28 + len(header) + len(binary), len(header), b"JSON")
glb += header + struct.pack("<I4s", len(binary), b"BIN\0") + binary
(here.parent / "public" / "hero.vrm").write_bytes(glb)
print(f"Mio Starbell: {len(positions)} vertices, {len(faces)} triangles")
