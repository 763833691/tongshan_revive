"""Extract near-vertical triangle samples from the original L20 Tongshan mesh."""
import argparse
import json
import struct
from pathlib import Path

import numpy as np


def tile_samples(path):
    raw = path.read_bytes()
    glb = 28 + sum(struct.unpack_from("<4I", raw, 12))
    size = struct.unpack_from("<I", raw, glb + 12)[0]
    model = json.loads(raw[glb+20:glb+20+size])
    blob = memoryview(raw)[glb+28+size:]

    def read(index, cols):
        a = model["accessors"][index]
        view = model["bufferViews"][a["bufferView"]]
        dtype = {5123: "<u2", 5125: "<u4", 5126: "<f4"}[a["componentType"]]
        offset = view.get("byteOffset", 0) + a.get("byteOffset", 0)
        if view.get("byteStride", cols*np.dtype(dtype).itemsize) != cols*np.dtype(dtype).itemsize:
            raise ValueError("Unexpected interleaved accessor")
        return np.frombuffer(blob, dtype, a["count"]*cols, offset).reshape(-1, cols)

    for mesh in model["meshes"]:
        for part in mesh["primitives"]:
            points = read(part["attributes"]["POSITION"], 3)
            if np.any(points.max(0)[:2] < [-550, -755]) or np.any(points.min(0)[:2] > [700, 120]):
                continue
            tri = points[read(part["indices"], 1).reshape(-1, 3)]
            normal = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
            length = np.linalg.norm(normal, axis=1)
            ok = (length > .015) & (np.abs(normal[:, 2]) < .28*length)
            xyz = tri[ok].mean(axis=1)
            if not len(xyz):
                continue
            xy_normal = normal[ok, :2]
            xy_normal /= np.linalg.norm(xy_normal, axis=1, keepdims=True)
            # One observation per small 3D cell prevents mesh tessellation density
            # from deciding which parallel plane wins the fit.
            _, keep = np.unique(np.floor(xyz/.32).astype(np.int32), axis=0, return_index=True)
            yield np.column_stack((xyz[keep], xy_normal[keep])).astype("f4")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tiles", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    pieces = [part for path in sorted(args.tiles.rglob("*_L20_*.b3dm")) for part in tile_samples(path)]
    samples = np.concatenate(pieces)
    np.save(args.output, samples)
    print(len(samples), "vertical surface samples", flush=True)
