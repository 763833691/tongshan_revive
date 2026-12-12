"""Route existing planning boundaries around building footprints in a metric CRS."""
import argparse
import json
from collections import defaultdict
from pathlib import Path

from pyproj import Transformer
from shapely import make_valid, set_precision, union_all, voronoi_polygons
from shapely.geometry import MultiPoint, Polygon, mapping, shape
from shapely.ops import polygonize, transform
from shapely.strtree import STRtree

GRID = 0.02
SETBACK = 0.7
SAMPLE_STEP = 0.35
MIN_SPLIT_AREA = 0.05
PROJECT = Transformer.from_crs(4326, 32650, always_xy=True).transform
UNPROJECT = Transformer.from_crs(32650, 4326, always_xy=True).transform


def polygons(geometry):
    if geometry.is_empty:
        return []
    if geometry.geom_type == "Polygon":
        return [geometry]
    if geometry.geom_type in ("MultiPolygon", "GeometryCollection"):
        return [part for child in geometry.geoms for part in polygons(child)]
    return []


def to_metric(feature):
    return set_precision(union_all(polygons(make_valid(transform(PROJECT, shape(feature["geometry"]))))), GRID)


def paint_units(units):
    """Make the input an exclusive mosaic before making local transfers."""
    coverage = Polygon()
    exclusive = []
    for unit in units:
        exclusive.append(union_all(polygons(unit.difference(coverage)), grid_size=GRID))
        coverage = coverage.union(unit)
    # Close precision slivers in the source coverage, leaving larger mapped openings.
    tree = STRtree(exclusive)
    for part in polygons(coverage):
        for ring in part.interiors:
            gap = set_precision(Polygon(ring), GRID)
            if gap.is_empty or gap.area > 0.15:
                continue
            touching = tree.query(gap, predicate="intersects")
            if len(touching):
                owner = max(map(int, touching), key=lambda index: exclusive[index].boundary.intersection(gap.boundary).length)
                exclusive[owner] = exclusive[owner].union(gap)
    return exclusive


def polygon_owner(obstacle, units, tree):
    areas = [(obstacle.intersection(units[index]).area, int(index)) for index in tree.query(obstacle, predicate="intersects")]
    areas.append((max(0, obstacle.area-sum(area for area, _ in areas)), -1))
    return max(areas, key=lambda entry: (entry[0], entry[1]))[1]


def obstacle_groups(buildings):
    # Gaps below 8 cm are below the useful resolution of these source outlines.
    joined = union_all([b.buffer(0.04, quad_segs=2, join_style="mitre") for b in buildings], grid_size=GRID)
    return [set_precision(Polygon(part.exterior), GRID) for part in polygons(joined)]


def corridor_patches(groups, owners, original_boundaries):
    """Use sampled building edges as Voronoi sites where preferred setbacks compete."""
    active = set(map(int, STRtree(groups).query(original_boundaries, predicate="dwithin", distance=SETBACK)))
    group_tree = STRtree(groups)
    contested = set()
    sites_for = set()
    for index in active:
        rivals = [int(other) for other in group_tree.query(groups[index], predicate="dwithin", distance=2*SETBACK)
                  if owners[other] != owners[index]]
        if rivals:
            contested.add(index)
            sites_for.update([index, *rivals])
    points = {}
    for index in sorted(sites_for):
        ring = groups[index].exterior
        count = max(3, int(ring.length / SAMPLE_STEP) + 1)
        for step in range(count):
            sample = ring.interpolate(step/count, normalized=True)
            points.setdefault((sample.x, sample.y), index)
    territories = defaultdict(list)
    if len(points) > 1:
        cells = voronoi_polygons(MultiPoint(list(points)), ordered=True)
        for index, cell in zip(points.values(), cells.geoms, strict=True):
            if index in contested:
                territories[index].append(cell)

    patches = []
    for index in sorted(active):
        group = groups[index]
        envelope = group.buffer(SETBACK, join_style="mitre", mitre_limit=1.5)
        if territories[index]:
            envelope = union_all([envelope.intersection(cell,grid_size=GRID) for cell in territories[index]], grid_size=GRID)
        envelope = set_precision(envelope, GRID)
        others = [groups[other] for other in group_tree.query(envelope, predicate="intersects")
                  if owners[other] != owners[index]]
        if others:
            envelope = envelope.difference(union_all(others))
        patch = envelope.union(group)
        touching = [part for part in polygons(patch) if part.intersects(group)]
        patches.append((owners[index], union_all(touching)))
    return patches


def transfer(units, patches):
    by_owner = defaultdict(list)
    for owner, patch in patches:
        by_owner[owner].append(patch)
    all_patches = union_all([patch for _, patch in patches])
    claimed = Polygon()
    output = []
    # Apply the same patch mosaic to every unit so neighbouring boundaries remain shared.
    for index, unit in enumerate(units):
        own = union_all(by_owner[index]).difference(claimed)
        claimed = claimed.union(own)
        output.append(union_all(polygons(unit.difference(all_patches).union(own)), grid_size=GRID))
    return output


def count_splits(buildings, units):
    tree = STRtree(units)
    splits = []
    for index, building in enumerate(buildings):
        hits = [building.intersection(units[other]).area for other in tree.query(building, predicate="intersects")]
        if hits and max(hits) > MIN_SPLIT_AREA and building.area-max(hits) > MIN_SPLIT_AREA:
            splits.append(index)
    return splits


def finish_mosaic(units):
    """Node and dissolve the final faces once so both sides use identical vertices."""
    edges = union_all([unit.boundary for unit in units], grid_size=GRID)
    tree = STRtree(units)
    faces = defaultdict(list)
    for face in polygonize(edges):
        point = face.representative_point()
        candidates = tree.query(point, predicate="intersects")
        if len(candidates):
            owner = max(map(int,candidates), key=lambda index: face.intersection(units[index]).area)
            faces[owner].append(face)
    return [union_all(faces[index],grid_size=GRID) for index in range(len(units))]


def optimize(units_file, buildings_file):
    source = json.loads(units_file.read_text(encoding="utf-8-sig"))
    building_source = json.loads(buildings_file.read_text(encoding="utf-8-sig"))
    building_features = [f for f in building_source["features"] if f["properties"].get("status") != "excluded"]
    original = [to_metric(f) for f in source["features"]]
    footprints = [to_metric(f) for f in building_features]
    # Treat courtyards as part of the same building for district routing.
    buildings = [union_all([Polygon(part.exterior) for part in polygons(b)]) for b in footprints]
    units = paint_units(original)
    tree = STRtree(units)
    groups = obstacle_groups(buildings)
    owners = [polygon_owner(group, units, tree) for group in groups]
    boundaries = union_all([unit.boundary for unit in units])
    patches = corridor_patches(groups, owners, boundaries)
    result = finish_mosaic(transfer(units, patches))
    before, after = count_splits(buildings, original), count_splits(buildings, result)
    result_tree = STRtree(result)
    unit_numbers = [f["properties"]["unit"] for f in source["features"]]
    assignments = {}
    for feature, footprint in zip(building_features,buildings,strict=True):
        owner = polygon_owner(footprint,result,result_tree)
        assignments[feature["properties"]["id"]] = unit_numbers[owner] if owner >= 0 else None
    overlap = round(sum(u.area for u in result)-union_all(result).area, 3)
    if overlap > GRID:
        raise ValueError(f"Revised units overlap by {overlap} square metres")
    for feature, revised in zip(source["features"], result, strict=True):
        if revised.is_empty or not revised.is_valid:
            raise ValueError(f"Invalid revised unit {feature['properties']['unit']}")
        feature["geometry"] = mapping(transform(UNPROJECT, revised))
        feature["properties"]["area_ha"] = round(revised.area/10000, 4)
    return source, assignments, {
        "units": len(units),
        "building_count": len(buildings),
        "split_before": len(before),
        "split_after": len(after),
        "remaining_buildings": [building_features[index]["properties"].get("cad_code", str(index)) for index in after],
        "multi_units": [f["properties"]["unit"] for f, u in zip(source["features"], result) if len(polygons(u)) > 1],
        "holes": sum(len(p.interiors) for u in result for p in polygons(u)),
        "overlap_m2": overlap,
        "changed_m2": round(sum(a.symmetric_difference(b).area for a, b in zip(units,result)), 2),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("units", type=Path)
    parser.add_argument("buildings", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--assignments", type=Path)
    args = parser.parse_args()
    if args.output.resolve() in {args.units.resolve(), args.buildings.resolve()}:
        parser.error("Use a separate output path.")
    optimized, assignments, report = optimize(args.units, args.buildings)
    args.output.write_text(json.dumps(optimized, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    if args.assignments:
        args.assignments.write_text(json.dumps(assignments, separators=(",", ":")) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False))
