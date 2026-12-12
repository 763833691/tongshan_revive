"""Rasterize the original, uncompressed Tongshan B3DM (local ENU, Z-up) at 20 cm."""
from pathlib import Path
import argparse
import json
import struct

import cv2
import numpy as np
from numba import njit

ORIGIN_X, ORIGIN_Y, PIXEL = -550, 120, 0.2
HEIGHT, WIDTH = 4375, 6250


@njit
def rasterize(vertices, faces, texcoords, texture, heights, colors):
    for ia, ib, ic in faces:
        a, b, c = vertices[ia], vertices[ib], vertices[ic]
        x, y = (a[0] - ORIGIN_X) / PIXEL, (ORIGIN_Y - a[1]) / PIXEL
        bx, by = (b[0] - a[0]) / PIXEL, (a[1] - b[1]) / PIXEL
        cx, cy = (c[0] - a[0]) / PIXEL, (a[1] - c[1]) / PIXEL
        determinant = bx * cy - cx * by
        if abs(determinant) < 1e-7:
            continue
        for row in range(max(0, int(np.ceil(y + min(0., by, cy)))), min(HEIGHT, int(np.floor(y + max(0., by, cy))) + 1)):
            for col in range(max(0, int(np.ceil(x + min(0., bx, cx)))), min(WIDTH, int(np.floor(x + max(0., bx, cx))) + 1)):
                u = ((col - x) * cy - (row - y) * cx) / determinant
                v = (bx * (row - y) - by * (col - x)) / determinant
                w = 1 - u - v
                if min(u, v, w) < -1e-6:
                    continue
                z = w*a[2] + u*b[2] + v*c[2]
                if z <= heights[row, col]:
                    continue
                heights[row, col] = z
                tx = w*texcoords[ia, 0] + u*texcoords[ib, 0] + v*texcoords[ic, 0]
                ty = w*texcoords[ia, 1] + u*texcoords[ib, 1] + v*texcoords[ic, 1]
                colors[row, col] = texture[min(texture.shape[0]-1, max(0, int(ty*texture.shape[0]))),
                                           min(texture.shape[1]-1, max(0, int(tx*texture.shape[1])))]


def render_tile(path, heights, colors):
    raw = path.read_bytes()
    base = 28 + sum(struct.unpack_from("<4I", raw, 12))
    size = struct.unpack_from("<I", raw, base+12)[0]
    model = json.loads(raw[base+20:base+20+size])
    binary = memoryview(raw)[base+28+size:]

    def view(index):
        spec = model["bufferViews"][index]
        start = spec.get("byteOffset", 0)
        return binary[start:start+spec["byteLength"]]

    def accessor(index, count):
        spec = model["accessors"][index]
        dtype = {5126: "<f4", 5125: "<u4", 5123: "<u2"}[spec["componentType"]]
        return np.frombuffer(view(spec["bufferView"]), dtype, count=spec["count"]*count,
                             offset=spec.get("byteOffset", 0)).reshape(-1, count)

    for mesh in model["meshes"]:
        for part in mesh["primitives"]:
            attrs = part["attributes"]
            spec = model["accessors"][attrs["POSITION"]]
            if (spec["max"][0] < ORIGIN_X or spec["min"][0] > ORIGIN_X+WIDTH*PIXEL or
                    spec["min"][1] > ORIGIN_Y or spec["max"][1] < ORIGIN_Y-HEIGHT*PIXEL):
                continue
            mat = model["materials"][part["material"]]["extensions"]["KHR_techniques_webgl"]
            tex = model["textures"][mat["values"]["u_diffuse"]["index"]]["source"]
            image = cv2.imdecode(np.frombuffer(view(model["images"][tex]["bufferView"]), np.uint8), cv2.IMREAD_COLOR)
            rasterize(accessor(attrs["POSITION"], 3), accessor(part["indices"], 1).reshape(-1, 3),
                      accessor(attrs["TEXCOORD_0"], 2), image, heights, colors)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tiles", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    dsm = np.full((HEIGHT, WIDTH), -999, np.float32)
    ortho = np.zeros((HEIGHT, WIDTH, 3), np.uint8)
    for level in [16, 18, 20]:
        files = sorted(args.tiles.rglob(f"*_L{level}_*.b3dm"))
        if not files:
            raise ValueError(f"Missing original L{level} tiles")
        h, rgb = np.full_like(dsm, -999), np.zeros_like(ortho)
        for file in files:
            render_tile(file, h, rgb)
        valid = h > -900
        dsm[valid], ortho[valid] = h[valid], rgb[valid]
        print(f"L{level}: {len(files)} tiles", flush=True)
    np.save(args.output / "dsm.npy", dsm)
    cv2.imencode(".png", ortho)[1].tofile(args.output / "ortho.png")
    transform = json.loads((args.tiles/"tileset.json").read_text())["root"]["transform"]
    (args.output/"transform.json").write_text(json.dumps(transform))
