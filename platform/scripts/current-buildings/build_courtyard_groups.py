"""Review whole-house courtyard groupings in the corrected CAD drawing."""

import argparse
import csv
import json
import re
import tempfile
from collections import Counter, defaultdict
from pathlib import Path

from shapely.geometry import Point, Polygon, shape
from shapely.ops import unary_union
from shapely.strtree import STRtree

from door_source import extract, read
from pair_doors import door_key


PLATFORM = Path(__file__).resolve().parents[2]
ROOT = PLATFORM.parent
REPORTS = ROOT / "CAD/现状修订"
DATA = PLATFORM / "src/data"
DRAWING = REPORTS / "0922铜山古城（纠正门牌）_立面校正_v2.dwg"
WALLS = PLATFORM / "public/data/cad-walls.geojson"
RADII = (0.32, 0.52, 0.72, 0.95, 1.16, 1.35)


def load(path):
    return json.loads(path.read_text("utf-8"))


def courtyard_field(record):
    value = record.get("fields", {}).get("院落组成", "")
    return bool(value and ("院" in value or "天井" in value or "厝" in value) and not value.startswith(("无", "非")))


def members_connected(members, walls, maximum_gap):
    connected = {members[0]}
    for _ in members:
        connected.update(h for h in members if any(walls[h].distance(walls[k]) <= maximum_gap for k in tuple(connected)))
    return len(connected) == len(members)


def court_pockets(walls, handles, door_points, names, owner):
    footprints = list(walls.values())
    tree, door_tree = STRtree(footprints), STRtree(door_points)
    seen = defaultdict(list)
    for radius in RADII:
        # Close small entrances in the wall linework. Bounded voids after closing are yard candidates.
        united = unary_union([p.buffer(radius, join_style="mitre", mitre_limit=1.3) for p in footprints])
        closed = united.buffer(-radius, join_style="mitre", mitre_limit=1.3)
        for polygon in closed.geoms if closed.geom_type == "MultiPolygon" else (closed,):
            for ring in polygon.interiors:
                hole = Polygon(ring)
                if not 6 <= hole.area <= 155:
                    continue
                rectangle = hole.minimum_rotated_rectangle
                corners = list(rectangle.exterior.coords)
                sides = sorted(Point(a).distance(Point(b)) for a, b in zip(corners, corners[1:]))
                if hole.area < rectangle.area * 0.38 or sides[0] < 1.5 or sides[-1] / sides[0] > 3.4:
                    continue
                labels = door_tree.query(hole, predicate="covers")
                if len(labels) != 1:
                    continue
                sid = names[int(labels[0])]
                band = radius + 0.28
                members = tuple(sorted(
                    handles[i] for i in tree.query(hole.buffer(band))
                    if footprints[i].area >= 6 and hole.boundary.intersection(footprints[i].buffer(band)).length >= max(1.55, hole.length * .075)
                ))
                if not 2 <= len(members) <= 6 or any(owner[h] - {sid} for h in members):
                    continue
                seen[sid].append((members, round(hole.area, 1)))
    return seen


def build(export):
    labels, vertices = read(export)
    published = load(WALLS)
    source_features = load(ROOT / "单元边界/buildings_epsg4548.geojson")["features"]
    source = {f["properties"]["id"]:shape(f["geometry"]) for f in source_features}
    properties = {f["properties"]["id"]:f["properties"] for f in published["features"]}
    if source.keys() != properties.keys() or not source.keys() <= vertices.keys():
        raise ValueError("优化版 CAD、原始建筑和平台建筑的句柄不一致")
    walls = {}
    for handle, original in source.items():
        polygon = Polygon(vertices[handle])
        walls[handle] = polygon if polygon.is_valid else original
    handles = list(walls)
    footprint_tree = STRtree(list(walls.values()))
    verified = defaultdict(set)
    for handle, records in load(DATA / "building-survey-links.json").items():
        for sid, strong in records.items():
            if strong:
                verified[sid].add(handle)
    pairs = load(DATA / "building-door-pairs.json")
    surveys = load(DATA / "building-survey-records.json")
    with (REPORTS / "纠正门牌_逐条配对.csv").open(encoding="utf-8-sig", newline="") as stream:
        active = {
            row["门牌文字句柄"] for row in csv.DictReader(stream)
            if row["配对状态"] not in {"新版已删除", "范围外标注", "图面说明"}
        }
    if not active <= labels.keys():
        raise ValueError("逐条配对表与优化版 CAD 的门牌句柄不一致")
    points, names = [], []
    owner = defaultdict(set)
    for label, (text, x, y) in labels.items():
        sid = door_key(text)
        if label not in active or not sid:
            continue
        point = Point(x, y)
        points.append(point)
        names.append(sid)
        for i in footprint_tree.query(point, predicate="intersects"):
            owner[handles[i]].add(sid)
    for handle, pair in pairs.items():
        if pair["paired"] and (sid := door_key(pair["paired"])):
            owner[handle].add(sid)
    counts = Counter(names)
    occupied = defaultdict(set)
    for sid, members in verified.items():
        for h in members:
            occupied[h].add(sid)

    def conflict(sid, members):
        return any((owner[h] | occupied[h]) - {sid} for h in members)

    def sort_members(members):
        return sorted(members, key=lambda h:properties[h]["cad_code"])

    result = {}
    for sid, verified_members in verified.items():
        members = sort_members(verified_members)
        survey = surveys.get(sid, {})
        door_seen = sid in counts and (counts[sid] == 1 or any(sid in owner[h] for h in members))
        if (door_seen and 2 <= len(members) <= 9 and courtyard_field(survey)
                and not conflict(sid,members) and members_connected(members, walls, 8)):
            result[sid] = {"members":members,"evidence":"survey"}

    for sid, observations in court_pockets(walls, handles, points, names, owner).items():
        if sid in result or verified[sid] or counts[sid] != 1:
            continue
        field = surveys.get(sid, {}).get("fields", {}).get("院落组成", "")
        if field and (field.startswith("无") or field in {"单体", "独栋"}):
            continue
        stable = Counter(members for members, _ in observations)
        members, count = stable.most_common(1)[0]
        if count < 2 or sum(times >= 2 for times in stable.values()) > 1 or conflict(sid,members):
            continue
        result[sid] = {"members":sort_members(members),"evidence":"enclosure",
                       "courtArea":next(area for group, area in observations if group == members)}

    # The project review image shows the D156 compound on the far side of D155.
    # Use its red outline as a review candidate, including both small roof pieces.
    annotated = ["1AE2AC", "1AEA4A", "1B15A3"]
    if all(h in walls for h in annotated) and "D156" in owner[annotated[0]] and not conflict("D156",annotated):
        result["D156"] = {"members":sort_members(annotated),"evidence":"annotation"}

    by_building = Counter(h for record in result.values() for h in record["members"])
    result = {sid:r for sid,r in result.items() if not any(by_building[h] > 1 for h in r["members"])}
    trial = REPORTS / "立面校正v2_全量门牌归组试算.csv"
    revisions = []
    with trial.open(encoding="utf-8-sig",newline="") as stream:
        for row in csv.DictReader(stream):
            sid = door_key(row["门牌编号"])
            if sid not in result:
                continue
            before = set(re.findall(r"(?<!\d)\d{4}(?!\d)",row["邻接推测轮廓数"] and row["邻接推测轮廓"] or ""))
            current = {properties[h]["cad_code"] for h in result[sid]["members"]}
            if before - current:
                revisions.append(sid)
    return result, revisions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--export", type=Path, help="复用优化版 CAD 导出的 TSV")
    args = parser.parse_args()
    if args.export:
        result, revisions = build(args.export)
    else:
        with tempfile.TemporaryDirectory(prefix="tongshan_courtyards_") as folder:
            result, revisions = build(extract(Path(folder), "optimized", DRAWING))
    path = DATA / "building-courtyard-groups.json"
    path.write_text(json.dumps(result, ensure_ascii=False, separators=(",",":"), sort_keys=True)+"\n","utf-8")
    print("院落组", len(result), dict(Counter(r["evidence"] for r in result.values())),
          "轮廓", sum(len(r["members"]) for r in result.values()),
          "排除旧邻接跨组的门牌数", len(revisions), revisions,
          "围合门牌", [sid for sid,r in result.items() if r["evidence"] == "enclosure"])


if __name__ == "__main__":
    main()
