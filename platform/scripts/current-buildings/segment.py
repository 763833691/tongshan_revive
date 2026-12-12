"""Split current roof evidence; retain source CAD and door candidates as hints only."""
import argparse
import hashlib
import json
import re
import runpy
from pathlib import Path

import cv2
import numpy as np
import rasterio.features
import shapely
from affine import Affine
from ezdxf.tools.text import plain_mtext
from pyproj import Transformer
from scipy import ndimage
from shapely.geometry import shape, mapping, Point
from shapely.ops import transform
from shapely.strtree import STRtree
from skimage.segmentation import watershed

from render_ortho import ORIGIN_X, ORIGIN_Y, PIXEL

PLATFORM = Path(__file__).resolve().parents[2]
DATA = PLATFORM/"public/data"
STEP = PIXEL * 2
GRID = Affine(STEP, 0, ORIGIN_X-STEP/2, 0, -STEP, ORIGIN_Y+STEP/2)


def read_features(path):
    return json.loads(path.read_text("utf8"))["features"]


def coordinates(matrix):
    matrix = np.array(matrix).reshape(4, 4).T
    ecef = Transformer.from_crs(4979, 4978, always_xy=True)

    def to_local(x, y, z=None):
        xyz = np.stack(ecef.transform(x, y, np.asarray(x)*0+90), axis=-1)
        enu = (xyz - matrix[:3, 3]) @ matrix[:3, :3]
        return enu[..., 0], enu[..., 1]

    def to_wgs(x, y, z=None):
        xyz = np.stack([x, y, np.asarray(x)*0], axis=-1) @ matrix[:3, :3].T + matrix[:3, 3]
        lon, lat, _ = ecef.transform(*xyz.T, direction="INVERSE")
        return np.round(lon, 8), np.round(lat, 8)

    return to_local, to_wgs


def door_points(file, local):
    proj = Transformer.from_crs(4548, 4326, always_xy=True)
    register = runpy.run_path(str(PLATFORM/"scripts/register-buildings.py"))["registered_point"]
    unique = set()
    for line in file.read_text("utf8").splitlines():
        cols = line.split("\t", 3)
        if len(cols) != 4 or cols[0] != "门牌号":
            continue
        label = plain_mtext(cols[3]).strip().upper()
        if not re.fullmatch(r"[A-Z]+\d+(?:-\d+)*", label):
            continue
        x, y = float(cols[1]), float(cols[2])
        if 550000 < x < 560000 and 2620000 < y < 2630000:
            lon, lat = register(*proj.transform(x, y))
            east, north = local(lon, lat)
            unique.add((float(east), float(north), label))
    points = sorted(unique)
    return [Point(x, y) for x, y, _ in points], [label for _, _, label in points]


def remove_small(mask, count):
    labels, n = ndimage.label(mask)
    sizes = np.bincount(labels.ravel(), minlength=n+1)
    sizes[0] = 0
    return sizes[labels] >= count


def segment(work, cad, zones):
    prob = cv2.imdecode(np.fromfile(work/"roof-probability.png", np.uint8), 0)[::2, ::2].astype("f")/255
    bgr = cv2.imdecode(np.fromfile(work/"ortho.png", np.uint8), 1)[::2, ::2].astype("f")
    h = np.load(work/"dsm.npy")[::2, ::2].copy()
    valid = h > -900
    h[~valid] = 0
    def burn(geometry):
        return rasterio.features.rasterize(((g, 1) for g in geometry), out_shape=h.shape, transform=GRID, dtype="uint8")
    scope = burn([g.buffer(8) for g in zones]).astype(bool)
    old = burn(cad)
    seams = burn([g.boundary for g in cad])
    # Local low envelope estimates relief above neighbouring lanes on sloping ground.
    smooth = cv2.medianBlur(h, 5)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (61, 61))
    relief = smooth - cv2.morphologyEx(smooth, cv2.MORPH_OPEN, kernel)
    b, g, r = bgr.transpose(2, 0, 1)
    green = (g > 1.14*r+3) & (g > 1.10*b+2)
    gx, gy = np.gradient(cv2.GaussianBlur(smooth, (0, 0), 1))
    slope = np.hypot(gx, gy)/STEP
    likely = (prob > .43) | ((relief > 2.0) & (prob > .15)) | ((old > 0) & (relief > 1.45) & (slope < 2.1) & ~green)
    mask = remove_small(cv2.morphologyEx(likely.astype("uint8"), cv2.MORPH_CLOSE,
                        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))).astype(bool) & valid & scope, 30)
    mask |= ~remove_small(~mask, 48)
    mask &= scope & valid
    lab = cv2.cvtColor(cv2.GaussianBlur(np.uint8(bgr), (0, 0), 1.8), cv2.COLOR_BGR2LAB).astype("f")
    color_edge = np.maximum(np.linalg.norm(np.gradient(lab, axis=0), axis=2), np.linalg.norm(np.gradient(lab, axis=1), axis=2))
    edge = np.minimum(slope/1.4, 1.6) + np.minimum(color_edge/19, 1.4) + seams*1.0
    core = mask & (edge < .98) & (cv2.distanceTransform(mask.astype("uint8"), cv2.DIST_L2, 5) > 2)
    core = cv2.morphologyEx(core.astype("uint8"), cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    seeds, n = ndimage.label(remove_small(core, 24))
    islands, _ = ndimage.label(mask)
    missing = mask & ~np.isin(islands, np.unique(islands[seeds > 0]))
    extra, _ = ndimage.label(missing)
    seeds[missing] = extra[missing] + n
    labels = watershed(edge + (1-prob)*.17, seeds, mask=mask)
    pieces = []
    scope_union = shapely.union_all(zones)
    for geo, _ in rasterio.features.shapes(labels.astype("int32"), mask=labels>0, transform=GRID):
        for g in shapely.get_parts(shapely.make_valid(shape(geo))):
            if g.geom_type == "Polygon" and g.area >= 6 and scope_union.covers(g.representative_point()):
                pieces.append(g)
    # Simplify the shared edges once so dissolving neighbours removes their seam.
    return shapely.coverage_simplify(np.array(pieces), .55)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work", type=Path)
    parser.add_argument("--doors", type=Path, default=Path(__file__).with_name("cad-door-labels.tsv"),
                        help="0922 CAD label TSV: layer, x, y, label (UTF-8)")
    args = parser.parse_args()
    local, wgs = coordinates(json.loads((args.work/"transform.json").read_text()))
    buildings, units = read_features(DATA/"buildings.geojson"), read_features(DATA/"units.geojson")
    cad = [transform(local, shape(f["geometry"])) for f in buildings]
    zones = [shapely.make_valid(transform(local, shape(f["geometry"]))) for f in units]
    doors, names = door_points(args.doors, local)
    cad_tree, door_tree = STRtree(cad), STRtree(doors)
    surveys = json.loads((PLATFORM/"src/data/building-survey-links.json").read_text())
    pieces = segment(args.work, cad, zones)
    output = []
    for g in sorted(pieces, key=lambda p: (-p.centroid.y, p.centroid.x)):
        handles = []
        for i in cad_tree.query(g, predicate="intersects"):
            overlap = g.intersection(cad[i]).area
            if overlap >= max(3, .25 * min(cad[i].area, g.area)):
                handles.append(buildings[i]["properties"]["id"])
        pt = g.representative_point()
        unit = next((u["properties"]["unit"] for u, z in zip(units,zones) if z.covers(pt)), None)
        geo = transform(wgs, shapely.orient_polygons(g))
        ident = "X-" + hashlib.sha256(shapely.normalize(geo).wkb).hexdigest()[:10].upper()
        output.append({"type":"Feature", "properties":{
            "id":ident, "unit":unit, "area_m2":round(g.area, 2), "cad_handles":sorted(handles),
            "door_candidates":sorted({names[i] for i in door_tree.query(g, predicate="covers")}),
            "survey_candidates":sorted({s for h in handles for s in surveys.get(h,{})}),
            "door_number":None}, "geometry":mapping(geo)})
    dataset = {"type":"FeatureCollection","version":hashlib.sha256(json.dumps(output,sort_keys=True).encode()).hexdigest()[:16],
               "features":output}
    (DATA/"current-buildings.geojson").write_text(json.dumps(dataset,ensure_ascii=False,separators=(",",":")),encoding="utf8")
    print("segments",len(output),"units",len({f["properties"]["unit"] for f in output}),
          "with door hints",sum(bool(f["properties"]["door_candidates"]) for f in output),
          "without CAD overlap",sum(not f["properties"]["cad_handles"] for f in output))


if __name__ == "__main__":
    main()
