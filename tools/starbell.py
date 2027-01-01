"""Rebuild public/hero.vrm from V5 Games' Mio Starbell v2 (Netwrck)."""

from hashlib import sha256
import json
from math import cos, hypot, sin, tau
from pathlib import Path
import struct


here = Path(__file__).resolve().parent
source = (here / "mio.vrm").read_bytes()
if sha256(source).hexdigest() != "d0c8011d1909045a86140e181df871896bbb17447cab58d70c71431904d81f77":
    raise ValueError("Expected V5 Games Mio Starbell v2")
end = 20 + struct.unpack_from("<I", source, 12)[0]
doc = json.loads(source[20:end])
views = doc["bufferViews"]
chunks = [source[end+8+v["byteOffset"]:end+8+v["byteOffset"]+v["byteLength"]] for v in views]
formats = ["<3f", "<3f", "<3f", "<4H", "<4f", "<3H"]
arrays = [list(struct.iter_unpack(fmt, data)) for fmt, data in zip(formats, chunks)]
positions, normals, colors, joints, weights, faces = arrays

# Remove the old hip blades without shifting sparse expression vertex indices.
faces[:] = [t for t in faces if not (2390 <= t[0] < 2408 or 2470 <= t[0] < 2488)]
for i in range(64, 192):
    x, y, z = positions[i]
    if y < 0.9:
        positions[i] = (x*0.84, y, z*0.84)
rose = (0.95, 0.12, 0.35)
plum = (0.24, 0.048, 0.27)
mint = (0.16, 0.73, 0.87)
gold = (1, 0.63, 0.15)
silk = (1, 0.79, 0.84)
navy = (0.069, 0.025, 0.15)


def panel(points, color, joint=0):
    a, b, c = points[:3]
    u = [x - y for x, y in zip(b, a)]
    v = [x - y for x, y in zip(c, a)]
    n = [u[i-2] * v[i-1] - u[i-1] * v[i-2] for i in range(3)]
    normal = tuple(x / hypot(*n) for x in n)
    k = len(positions)
    for point in points:
        positions.append(point)
        normals.append(normal)
        colors.append(color)
        joints.append((joint, 0, 0, 0))
        weights.append((1, 0, 0, 0))
    for i in range(2, len(points)):
        faces.append((k, k+i-1, k+i))


def twinkle(x, y, z, size, joint, direction=1):
    def edge(i):
        angle = i * tau / 8
        r = size if i % 2 == 0 else 0.35 * size
        return x + direction * r * cos(angle), y + 1.32 * r * sin(angle), z

    for i in range(8):
        center = (x, y, z + direction * size * 0.42)
        panel([center, edge(i), edge(i+1)], gold if i % 2 else silk, joint)
        anchor = (x, y, z - direction * size * 1.25)
        panel([anchor, edge(i+1), edge(i)], gold, joint)


def skirt(i, t):
    angle = (i-1.5) * tau / 64
    fold = (0.0, 0.041, 0.041, 0.0)[i % 4] * t
    x = (0.185 + 0.205*t + fold) * sin(angle)
    z = (0.165 + 0.183*t + fold) * cos(angle)
    y = 0.977 - 0.35*t - fold * 0.28 + 0.012*t*cos(4*angle)
    return x, y, z


for i in range(64):
    base = [plum, rose if (i//4) % 2 else (0.73, 0.08, 0.29), plum, navy][i % 4]
    rows = [(0.05, gold), (0.74, base), (0.77, gold), (0.84, navy),
            (0.92, mint), (0.98, navy), (1, silk)]
    top = 0
    for bottom, color in rows:
        panel([skirt(i, top), skirt(i, bottom), skirt(i+1, bottom), skirt(i+1, top)], color)
        top = bottom
    a, b = skirt(i, 1), skirt(i+1, 1)
    panel([a, (0, 0.67, 0), b], navy)

for sign, shin in [(1, 14), (-1, 17)]:
    for y, h, color in [(0.191, 0.022, mint), (0.213, 0.009, gold), (0.367, 0.014, gold)]:
        def cuff(i, height):
            angle = i * tau / 16
            return 0.15*sign + 0.096*sin(angle), height, 0.011 + 0.113*cos(angle)

        for i in range(16):
            panel([cuff(i, y+h), cuff(i, y), cuff(i+1, y), cuff(i+1, y+h)], color, shin)
    twinkle(sign*0.15, 0.385, 0.131, 0.033, shin)
    twinkle(sign*0.15, 0.29, -0.096, 0.04, shin, -1)
    twinkle(sign*0.22, 1.79, -0.224, 0.064, 4, -1)

twinkle(0, 1.2, -0.306, 0.062, 2, -1)
twinkle(0, 1, 0.214, 0.04, 0)

for i, (fmt, data) in enumerate(zip(formats, arrays)):
    chunks[i] = b"".join(struct.pack(fmt, *row) for row in data)
    doc["accessors"][i]["count"] = len(data) * (3 if i == 5 else 1)
for acc in doc["accessors"]:
    if "sparse" in acc:
        acc["count"] = len(positions)
for key, bound in [("min", min), ("max", max)]:
    doc["accessors"][0][key] = [bound(axis) for axis in zip(*positions)]
doc["nodes"][19]["name"] = "Mio Starbell"
doc["extensions"]["VRMC_vrm"]["meta"]["version"] = "2-starbell-parade"
binary = bytearray()
for view, chunk in zip(views, chunks):
    view.update(byteOffset=len(binary), byteLength=len(chunk))
    binary.extend(chunk)
    binary.extend(bytes(-len(binary) % 4))
doc["buffers"][0]["byteLength"] = len(binary)
header = json.dumps(doc, separators=(",", ":")).encode()
header += b" " * (-len(header) % 4)
glb = struct.pack("<4sIII4s", b"glTF", 2, 28+len(header)+len(binary), len(header), b"JSON")
glb += header + struct.pack("<I4s", len(binary), b"BIN\0") + binary
(here.parent / "public" / "hero.vrm").write_bytes(glb)
print(f"Mio Starbell: {len(positions)} vertices, {len(faces)} triangles")
