"""Generate the building review layer from the unregistered Tongshan CAD export."""
import argparse
import json
from math import cos, radians, sin
from pathlib import Path

from pyproj import Transformer
from pyproj.enums import TransformDirection
from shapely.geometry import Point, shape


PLATFORM = Path(__file__).resolve().parents[1]
PUBLIC_DATA = PLATFORM / "public" / "data"
CAD_SOURCE = PLATFORM.parent / "单元边界" / "buildings_wgs84.geojson"

# Origin of the tileset's east-north frame. Rigid fit to the roof relief in 17 blocks.
LOCAL = Transformer.from_crs(
    "EPSG:4326", "+proj=aeqd +lon_0=117.528772527 +lat_0=23.740030622 +ellps=WGS84",
    always_xy=True,
)
ANGLE = radians(0.198052)
EAST_M, NORTH_M = 118.423, -4.887


def registered_point(lon, lat):
    east, north = LOCAL.transform(lon, lat)
    x = cos(ANGLE) * east - sin(ANGLE) * north + EAST_M
    y = sin(ANGLE) * east + cos(ANGLE) * north + NORTH_M
    lon, lat = LOCAL.transform(x, y, direction=TransformDirection.INVERSE)
    return [round(lon, 8), round(lat, 8)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=CAD_SOURCE)
    parser.add_argument("--out", type=Path, default=PUBLIC_DATA / "buildings.geojson")
    args = parser.parse_args()
    if args.source.resolve() == args.out.resolve():
        parser.error("源建筑 CAD 导出与配准产物必须使用不同路径")
    data = json.loads(args.source.read_text(encoding="utf-8"))
    if "registration" in data:
        parser.error("输入数据已配准，请使用原始 WGS84 建筑 CAD 导出")
    units = json.loads((PUBLIC_DATA / "units.geojson").read_text(encoding="utf-8"))
    zones = [(f["properties"]["unit"], shape(f["geometry"])) for f in units["features"]]
    for f in data["features"]:
        geometry, props = f["geometry"], f["properties"]
        if geometry["type"] != "Polygon":
            raise ValueError(f"非建筑多边形 {props['id']}")
        geometry["coordinates"] = [
            [registered_point(*point) for point in ring] for ring in geometry["coordinates"]
        ]
        footprint = shape(geometry)
        props["bbox"] = list(footprint.bounds)
        # The CAD extractor stores a point inside the footprint under 'centroid'.
        center = registered_point(*props["centroid"])
        props["centroid"] = center
        point = Point(center)
        props["unit"] = next((uid for uid, zone in zones if zone.covers(point)), None)
        props["flags"] = [flag for flag in props["flags"] if flag != "outside"]
        if props["unit"] is None:
            props["flags"].append("outside")
        if "clip_ring" in props:
            props["clip_ring"] = [registered_point(*p) for p in props["clip_ring"]]
    data["registration"] = "tongshan-building-cad-to-model-2026-11"
    args.out.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    inside = sum(f["properties"]["unit"] is not None for f in data["features"])
    print(f"{len(data['features'])} buildings registered, {inside} inside planning units")


if __name__ == "__main__":
    main()
