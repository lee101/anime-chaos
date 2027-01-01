"""Sculpt the face and conform the original expression charts to it."""

from math import cos, exp, sin, sqrt
from struct import iter_unpack, pack


def profile(y):
    t = (y - 1.6) / 0.135
    radius = sqrt(max(0, 1 - t * t))
    jaw = min(1, max(0, -t - 0.12))
    return 0.109 * radius * (1 - 0.33 * jaw), 0.107 * radius, 0.02 + 0.055 * jaw**2


def gaussian(x, y, w, h):
    return exp(-((x / w) ** 2 + (y / h) ** 2))


def sculpt(x, y):
    nose = 0.008 * gaussian(x, y - 1.555, 0.011, 0.012) + 0.010 * gaussian(x, y - 1.573, 0.009, 0.03)
    lips = 0.006 * gaussian(x, y - 1.526, 0.022, 0.008) + 0.002 * gaussian(x, y - 1.521, 0.017, 0.004)
    cheek = 0.005 * gaussian(abs(x) - 0.053, y - 1.564, 0.032, 0.02)
    return nose + lips + cheek


def chart(index, xyz):
    x, y, _z = xyz
    if index >= 1306:
        x, y = x * 0.58, 1.527 + (y - 1.554) * 0.49
        offset = 0.001
    else:
        start = 1028 if index < 1167 else 1167
        k = index - start
        x = x * 0.544 + (0.002 if x > 0 else -0.002)
        y = 1.595 + (y - 1.637) * 0.444 + 0.092 * (abs(x) - 0.042)
        if k >= 122:
            y += 0.004
        offset = 0.00085 + 0.00039 * sum(k >= i for i in (25, 50, 72, 97, 108, 117))
        if k >= 122:
            offset = 0.0007
        elif 50 <= k < 72:
            offset = 0.0036
    w, d, center = profile(y)
    return x, y, center + d * sqrt(max(0, 1 - (x / w) ** 2)) + sculpt(x, y) + offset


def portrait(doc, chunks, arrays, surface, mix):
    pos, normals, colors, _joints, _weights, faces = arrays
    first, end = 1028, 1342

    # The old solid blush discs are replaced with a soft skin tint.
    def keep(i):
        return first <= i < end and not (1160 <= i < 1167 or 1299 <= i < 1306)

    lookup = {i: j for j, i in enumerate(filter(keep, range(first, end)))}
    original = pos[:]
    faces[:] = [tuple(lookup[i] for i in f) for f in faces if all(map(keep, f))]
    for field in arrays[:-1]:
        field[:] = [field[i] for i in lookup]
    for i, j in lookup.items():
        x, y, _z = pos[j] = chart(i, original[i])
        nx = x * 8
        normals[j] = (nx, 0, sqrt(1 - nx * nx))
        k = i - (1028 if i < 1167 else 1167)
        if 72 <= k < 97:
            colors[j] = mix((0.065, 0.019, 0.19), (0.37, 0.17, 0.99), max(0, min(1, (1.607 - y) * 34)))
        if i >= 1306:
            colors[j] = (0.42, 0.048, 0.085)
    indices = {}
    for i, acc in enumerate(doc["accessors"][7:]):
        sparse = acc["sparse"]
        k = sparse["indices"]["bufferView"]
        if k not in indices:
            indices[k] = [j for (j,) in iter_unpack("<H", chunks[k])]
            chunks[k] = b"".join(pack("<H", lookup[j]) for j in indices[k] if j in lookup)
        v = sparse["values"]["bufferView"]
        result = []
        for j, delta in zip(indices[k], iter_unpack("<3f", chunks[v]), strict=True):
            if j not in lookup:
                continue
            if i % 2 == 0:
                p = chart(j, tuple(a + b for a, b in zip(original[j], delta)))
                delta = tuple(a - b for a, b in zip(p, pos[lookup[j]]))
            result.append(pack("<3f", *delta))
        sparse["count"] = len(result)
        chunks[v] = b"".join(result)
        if i % 2 == 0:
            axes = list(zip(*iter_unpack("<3f", chunks[v])))
            for key, bound in [("min", min), ("max", max)]:
                acc[key] = [bound(0, *axis) for axis in axes]

    def point(a, j):
        y = 1.6 + 0.134999 * cos(0.001 + 3.13959 * j / 72)
        w, d, center = profile(y)
        x = w * sin(a)
        return x, y, center + d * cos(a) + sculpt(x, y) * max(0, cos(a))

    def tint(a, j):
        x, y, _ = point(a, j)
        blush = 0.54 * gaussian(abs(x) - 0.059, y - 1.565, 0.027, 0.012)
        lips = 0.76 * gaussian(x, y - 1.526, 0.021, 0.006)
        return mix((1, 0.711, 0.585), (0.93, 0.19, 0.25), (blush + lips) * max(0, cos(a)))

    surface(96, 73, point, tint, 4)
