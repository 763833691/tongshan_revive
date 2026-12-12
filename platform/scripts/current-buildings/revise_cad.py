"""Fit straight CAD edges to observed facade planes, in the native drawing frame."""
import argparse
import csv
import hashlib
import json
from collections import defaultdict
from pathlib import Path
import runpy

import cv2
import numpy as np
from pyproj import Transformer
from scipy.spatial import cKDTree
from shapely.geometry import Point, Polygon, mapping, shape
from shapely.ops import transform
from shapely.strtree import STRtree

from segment import door_points
from render_ortho import ORIGIN_X, ORIGIN_Y, PIXEL

PLATFORM = Path(__file__).resolve().parents[2]
DATA = PLATFORM / "public/data"


def cad_coordinates(matrix):
    # The tileset north column is slightly tilted towards up. Its transpose
    # therefore is not its inverse. Intersect geodetic verticals with local Z=0.
    m = np.asarray(matrix).reshape(4,4).T
    axes, origin = m[:3,:3], m[:3,3]
    inv_t = np.linalg.inv(axes).T
    ecef = Transformer.from_crs(4979,4978,always_xy=True)

    def local(x,y,z=None):
        h = np.zeros_like(x,dtype=float)
        xyz = np.stack(ecef.transform(x,y,h),axis=-1)
        up = (np.stack(ecef.transform(x,y,h+1),axis=-1)-xyz) @ inv_t
        p = (xyz-origin) @ inv_t
        p -= up*(p[...,2:3]/up[...,2:3])
        return p[...,0],p[...,1]

    def geographic(x,y,z):
        xyz = np.stack(np.broadcast_arrays(x,y,z),axis=-1) @ axes.T + origin
        return ecef.transform(*np.moveaxis(xyz,-1,0),direction="INVERSE")

    def wgs(x,y,z=None):
        lon,lat,_ = geographic(x,y,0.)
        return np.round(lon,8),np.round(lat,8)

    return local,wgs,geographic


def drawing_vertices(path):
    vertices, curved = defaultdict(list), set()
    with path.open(encoding="gb18030", errors="replace") as stream:
        for row in csv.reader(stream, delimiter="\t", quoting=csv.QUOTE_NONE):
            if row and row[0] == "V":
                vertices[row[1]].append([float(row[2]), float(row[3])])
            elif row and row[0] == "B":
                curved.add(row[1])
    return vertices, curved


def cad_frame(local):
    # The DWG remains in survey coordinates. The affine approximation is only
    # used for this one-kilometre site; verify independent grid points below.
    reg = runpy.run_path(str(PLATFORM/"scripts/register-buildings.py"))["registered_point"]
    crs = Transformer.from_crs(4548, 4326, always_xy=True)
    center = np.array([553800., 2626300.])

    def exact(offset):
        return local(*reg(*crs.transform(*(center+offset))))

    offsets = np.array([[x, y] for x in [-700., 0., 700.] for y in [-700., 0., 700.]])
    grid = np.column_stack((offsets, np.ones(len(offsets))))
    fit = np.linalg.lstsq(grid, np.array([exact(o) for o in offsets]), rcond=None)[0]
    for o in [[-450, 375], [309, -490], [455, 155]]:
        if np.linalg.norm(np.r_[o, 1.] @ fit - exact(o)) > .015:
            raise ValueError("CAD frame residual exceeds 1.5 cm")
    return center, fit[:2], fit[2]


def raster_values(xy, raster):
    col = np.rint((xy[:, 0]-ORIGIN_X)/PIXEL).astype(int)
    row = np.rint((ORIGIN_Y-xy[:, 1])/PIXEL).astype(int)
    valid = (col >= 0) & (col < raster.shape[1]) & (row >= 0) & (row < raster.shape[0])
    return raster[row[valid], col[valid]]


def fit_wall(a, b, samples, index, rgb):
    delta = b-a
    length = np.linalg.norm(delta)
    if length < 3.8:
        return None
    tangent = delta/length
    normal = np.array([-tangent[1], tangent[0]])
    rows = samples[index.query_ball_point((a+b)/2, np.hypot(length/2, 1.65))]
    along = (rows[:, :2]-a) @ tangent
    dist = (rows[:, :2]-a) @ normal
    # Look for observations of a parallel vertical wall throughout the segment.
    ok = (along > .05*length) & (along < .95*length) & (abs(dist) < 1.6) & (abs(rows[:, 3:] @ normal) > .95)
    rows, along, dist = rows[ok], along[ok], dist[ok]
    if len(rows) < 20:
        return None
    colors = raster_values(a + np.linspace(.12,.88,12)[:,None]*delta, rgb)
    if not len(colors):
        return None
    bgr = colors.astype(float)
    foliage = (bgr[:,1] > 1.10*bgr[:,0]+3) & (bgr[:,1] > 1.13*bgr[:,2]+3)
    if np.mean(foliage) > .40:
        return None
    # Each supporting band must contain wall observations at different heights.
    band = np.minimum(5, np.floor(along/length*6).astype(int))
    # Multiple storeys can have different planes. A roof parapet, awning or
    # continuous upper balcony is not evidence for moving the building base.
    ranges = {}
    for i in range(6):
        heights = rows[band == i, 2]
        if len(heights) >= 5:
            lo, hi = np.percentile(heights, [10, 90])
            if hi-lo >= 1.8:
                ranges[i] = (lo, hi-lo)
    candidates = []
    for offset in np.arange(-1.4, 1.401, .1):
        near = abs(dist-offset) <= .23
        supports = []
        for i,(lo,span) in ranges.items():
            z = rows[near & (band == i), 2]
            if (len(z) >= 4 and np.ptp(z) >= 1.65 and np.sum(z <= lo+.25*span) >= 2
                    and np.any(z >= lo+.54*span)):
                supports.append(i)
        if len(supports) >= 4 and max(supports)-min(supports) >= 4:
            candidates.append((len(supports), int(near.sum()), offset))
    if not candidates:
        return None
    support, votes, offset = max(candidates, key=lambda c:(c[0],c[1],-abs(c[2])))
    # Multiple distinct, equally compelling planes may be a balcony or a neighbour.
    if any(abs(other-offset)>.55 and s>=support-1 and v>.76*votes for s,v,other in candidates):
        return None
    close = abs(dist-offset)<=.23
    offset = float(np.median(dist[close]))
    if not .30 <= abs(offset) <= 1.38:
        return None
    return offset, support


def roof_level(poly, dsm):
    x0,y0,x1,y1 = poly.bounds
    xs = np.linspace(x0,x1,max(3,min(48,int((x1-x0)/.6)+1)))
    ys = np.linspace(y0,y1,max(3,min(48,int((y1-y0)/.6)+1)))
    points = np.array([[x,y] for y in ys for x in xs if poly.contains(Point(x,y))])
    if not len(points):
        points = np.array([poly.representative_point().coords[0]])
    z = raster_values(points, dsm)
    z = z[z > -900]
    return round(float(np.percentile(z, 86))+.35, 2) if len(z) else None


def corners(points, shifts):
    edges = np.roll(points,-1,axis=0)-points
    norms = np.column_stack((-edges[:,1],edges[:,0]))/np.linalg.norm(edges,axis=1)[:,None]
    result = points.copy()
    for i, p in enumerate(points):
        if not (shifts[i-1] or shifts[i]):
            continue
        mat = norms[[i-1,i]]
        if abs(np.linalg.det(mat)) < .24:
            return None
        result[i] = p + np.linalg.solve(mat, shifts[[i-1,i]])
    return result


def get_json(path):
    return json.loads(path.read_text("utf8"))


def main(work, stage):
    local, wgs, geographic = cad_coordinates(get_json(work/"transform.json"))
    origin, axes, translation = cad_frame(local)
    inverse = np.linalg.inv(axes)
    verts, curved = drawing_vertices(stage/"source.tsv")
    sources = get_json(DATA/"buildings.geojson")["features"]
    polys = [transform(local,shape(f["geometry"])) for f in sources]
    neighbors = STRtree(polys)
    raw = np.load(work/"facades.npy")
    index = cKDTree(raw[:,:2])
    rgb = cv2.imdecode(np.fromfile(work/"ortho.png",np.uint8),1)
    dsm = np.load(work/"dsm.npy",mmap_mode="r")
    doors, door_ids = door_points(Path(__file__).with_name("cad-door-labels.tsv"),local)
    door_index = STRtree(doors)
    surveys = get_json(PLATFORM/"src/data/building-survey-links.json")
    current = list(polys)
    updates, output, report = {}, [], []
    for j,(s,p) in enumerate(zip(sources,polys)):
        prop = s["properties"]
        handle = prop["id"]
        native = np.array(verts.get(handle, []))
        rows = []
        proposals = []
        if len(native)>=3 and handle not in curved:
            points = (native-origin)@axes+translation
            src = Polygon(points)
            if src.is_valid and src.hausdorff_distance(p)<.06 and np.min(np.linalg.norm(np.roll(points,-1,axis=0)-points,axis=1))>.08:
                close = [int(k) for k in neighbors.query(p.buffer(3)) if k!=j]
                locked = np.array([any(polys[k].distance(Point(pt)) < .25 for k in close) for pt in points])
                for i,a in enumerate(points):
                    if locked[i] or locked[(i+1) % len(points)]:
                        continue
                    wall = fit_wall(a, points[(i+1)%len(points)], raw, index, rgb)
                    if wall:
                        proposals.append((i,*wall))
                shifts = np.zeros(len(points))
                for i,offset,support in sorted(proposals,key=lambda e:-e[2]):
                    trial = shifts.copy()
                    trial[i] = offset
                    pts = corners(points,trial)
                    if pts is None or np.max(np.linalg.norm(pts-points,axis=1))>1.8:
                        continue
                    revised = Polygon(pts)
                    if not revised.is_valid or not .77*p.area < revised.area < 1.26*p.area:
                        continue
                    if any(revised.intersection(current[k]).area > p.intersection(current[k]).area+.008 for k in close):
                        continue
                    # Keep anchors on their original side of a moved wall.
                    affected = door_index.query(p.union(revised).envelope)
                    if any(p.covers(doors[k]) != revised.covers(doors[k]) for k in affected):
                        continue
                    shifts = trial
                    current[j] = revised
                    rows.append((i,round(offset,3),support))
                if rows:
                    moved = corners(points,shifts)
                    updates[handle] = (native + (moved-points)@inverse).round(8).tolist()
        polygon = current[j]
        hints = sorted({door_ids[k] for k in door_index.query(p,predicate="covers")})
        level = roof_level(polygon,dsm)
        if level is None:
            raise ValueError("Missing model elevation for " + handle)
        _,_,level = geographic(polygon.centroid.x, polygon.centroid.y, level)
        level = round(float(level),2)
        geometry = mapping(transform(wgs,polygon)) if rows else s["geometry"]
        if rows and transform(local,shape(geometry)).hausdorff_distance(polygon) > .005:
            raise ValueError("CAD/map coordinate round trip exceeds 5 mm for " + handle)
        props = {"id":handle,"unit":prop["unit"],"area_m2":round(polygon.area,2),"cad_handles":[handle],
                 "door_candidates":hints,"survey_candidates":sorted(surveys.get(handle,{})),
                 "door_number":None,"cad_code":prop["code"],"wall_edits":len(rows),"display_height_m":level}
        if rows:
            props["previous_edges"] = [[wgs(*points[i]), wgs(*points[(i+1)%len(points)])] for i,_,_ in rows]
        output.append({"type":"Feature","geometry":geometry,"properties":props})
        report.extend((handle,prop["code"],i+1,d,n) for i,d,n in rows)
    encoded = json.dumps(output,ensure_ascii=False,separators=(",",":"))
    version = "cad-wall-" + hashlib.sha256(encoded.encode()).hexdigest()[:12]
    (stage/"cad-walls.geojson").write_text('{"type":"FeatureCollection","version":"'+version+'","features":'+encoded+'}',"utf8")
    (stage/"updates.json").write_text(json.dumps(updates),"utf8")
    with (stage/"wall-edits.csv").open("w",encoding="utf-8-sig",newline="") as f:
        out = csv.writer(f)
        out.writerow(["CAD句柄","建筑编号","起点顶点序号","沿边法线位移_米","立面支持区段数_共6段"])
        out.writerows(report)
    print(f"{len(sources)} source footprints; {len(updates)} corrected; {len(report)} moved edges; sample",report[:4],flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work",type=Path)
    parser.add_argument("stage",type=Path)
    args = parser.parse_args()
    main(args.work,args.stage)
