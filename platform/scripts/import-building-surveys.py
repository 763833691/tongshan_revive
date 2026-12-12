"""Import survey fields and small images; link plan footprints in the original CAD frame."""

import argparse
import hashlib
import io
import json
import posixpath
import re
from collections import defaultdict
from pathlib import Path
from zipfile import ZipFile
from xml.etree import ElementTree as ET

from PIL import Image, ImageOps
from shapely.geometry import shape
from shapely.strtree import STRtree


PLATFORM = Path(__file__).resolve().parents[1]
NS = {
    "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "v": "urn:schemas-microsoft-com:vml",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
}
FIELDS = {
    "建筑层数", "建筑结构", "建设年代", "现状用途", "建筑风貌", "建筑面积", "占地面积",
    "院落组成", "建筑高度", "建筑面宽", "建筑材料", "建筑色彩", "屋顶", "所属片区",
    "形制", "结构", "使用状况", "保护价值", "权属",
}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")


def selected_value(value):
    if "☑" in value or "□" in value:
        return "、".join(dict.fromkeys(x.strip() for x in re.findall(r"☑\s*([^☑□]+)", value) if x.strip()))
    return "" if value in {"㎡", "米", "m²", "m"} else value


def first_image(z, row, relations):
    for el in row.iter():
        if el.tag == f"{{{NS['a']}}}blip":
            rid = el.get(f"{{{NS['r']}}}embed")
        elif el.tag == f"{{{NS['v']}}}imagedata":
            rid = el.get(f"{{{NS['r']}}}id")
        else:
            continue
        if rid in relations:
            return z.read(posixpath.normpath(posixpath.join("word", relations[rid])))
    return None


def read_form(path):
    fields, images = {}, {}
    survey_id = None
    with ZipFile(path) as z:
        table = ET.fromstring(z.read("word/document.xml")).find(".//w:tbl", NS)
        relations = {r.get("Id"): r.get("Target") for r in ET.fromstring(z.read("word/_rels/document.xml.rels"))
                     if r.get("TargetMode") != "External"}
        for row in table.findall("w:tr", NS):
            cells = ["".join(t.text or "" for t in c.findall(".//w:t", NS)).strip() for c in row.findall("w:tc", NS)]
            if cells[0] in {"照片", "平面定位", "建筑主体对象"}:
                images[cells[0]] = first_image(z, row, relations)
                continue
            pairs = [(cells[1], cells[2])] if len(cells) == 3 else zip(cells[::2], cells[1::2])
            for key, value in pairs:
                key = key.lstrip("0123456789a")
                if key == "名称/编号":
                    survey_id = value.upper()
                if key in FIELDS and (value := selected_value(value)):
                    fields[key] = value
    if not survey_id or not re.fullmatch(r"[A-Z0-9\u3400-\u9FFF]+(?:-[A-Z0-9\u3400-\u9FFF]+)*", survey_id):
        raise ValueError(f"{path.name}: 无有效普查编号或建筑名称")
    return survey_id, fields, images


def write_preview(content, path, limit):
    with Image.open(io.BytesIO(content)) as image:
        image = ImageOps.exif_transpose(image).convert("RGB")
        image.thumbnail((limit, limit), Image.Resampling.LANCZOS)
        image.save(path, format="WEBP", quality=83, method=4)


def match_plan(plan, tree, footprints, handles):
    for index in tree.query(plan, predicate="intersects"):
        footprint = footprints[index]
        overlap = footprint.intersection(plan).area
        if overlap < 3:
            continue
        building_share, plan_share = overlap / footprint.area, overlap / plan.area
        if building_share >= .75:
            yield handles[index], True
        elif (building_share >= .35 and plan_share >= .10) or (building_share >= .18 and plan_share >= .60):
            yield handles[index], False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--forms", type=Path, action="append", help="普查表目录，可按批次多次指定")
    parser.add_argument("--footprints", type=Path, default=PLATFORM.parent / "单元边界/buildings_epsg4548.geojson")
    args = parser.parse_args()
    published = {f["properties"]["id"] for f in read_json(PLATFORM / "public/data/buildings.geojson")["features"]}
    features = read_json(args.footprints)["features"]
    handles = [f["properties"]["id"] for f in features]
    if len(handles) != len(set(handles)) or set(handles) != published:
        raise ValueError("CAD 源轮廓与平台建筑句柄不一致，请重新核对基底。")
    footprints = [shape(f["geometry"]) for f in features]
    tree = STRtree(footprints)
    plans = {f["properties"]["survey"]: f for f in read_json(PLATFORM / "scripts/survey-plan-areas.geojson")["features"]}
    image_dir = PLATFORM / "public/data/survey-images"
    image_dir.mkdir(parents=True, exist_ok=True)
    records, links = {}, defaultdict(dict)
    folders = args.forms or [PLATFORM.parent / "铜山古镇普查表", PLATFORM.parent / "调研普查表word文档合集"]
    supplemental_folder = (PLATFORM.parent / "崔150").resolve()
    if not args.forms and supplemental_folder.is_dir():
        folders.append(supplemental_folder)
    files = []
    for folder in folders:
        supplemental = folder.resolve() == supplemental_folder
        batch = sorted(p for p in folder.glob("*.docx") if not p.name.startswith("~$"))
        grouped = sorted(p for p in folder.glob("*/*.docx")
                         if re.fullmatch(r"\d+普查表", p.parent.name) and not p.name.startswith("~$"))
        if not (batch or grouped):
            raise ValueError(f"找不到普查表：{folder}")
        files.extend((path, False, supplemental) for path in batch)
        files.extend((path, True, supplemental) for path in grouped)
    skipped = 0
    skipped_supplemental = 0
    for path, grouped, supplemental in files:
        try:
            sid, fields, images = read_form(path)
        except ValueError as error:
            if not supplemental:
                raise
            print(f"补录待核：{path.name}（{error}）")
            skipped_supplemental += 1
            continue
        record = {"source": path.name, "fields": fields}
        if grouped or supplemental:
            file_id = path.stem.removesuffix("普查表").strip().upper()
            if file_id != sid:
                print(f"编号待核，暂缓导入：{path.parent.name}/{path.name}（表内 {sid}）")
                if supplemental:
                    skipped_supplemental += 1
                else:
                    skipped += 1
                continue
            record["source"] = (
                path.resolve().relative_to(supplemental_folder.parent).as_posix()
                if supplemental else f"{path.parent.name}/{path.name}"
            )
        if path.stem == "G35" and sid == "G36":
            record["reportedId"] = sid
            sid = path.stem
        if sid in records:
            if supplemental:
                print(f"补录待核：{record['source']} 与已收录的 {records[sid]['source']} 同号（{sid}）")
                skipped_supplemental += 1
                continue
            raise ValueError(f"重复的普查编号：{sid}")
        records[sid] = record
        previews = [("照片", "photo", 840), ("平面定位", "plan", 1000)]
        if (grouped or supplemental) and images.get("建筑主体对象"):
            previews.append(("建筑主体对象", "subject", 1000))
        for key, name, limit in previews:
            if content := images.get(key):
                filename = f"{sid}-{name}.webp"
                write_preview(content, image_dir / filename, limit)
                record[name] = filename
        feature = plans.get(sid)
        if not feature or not images.get("平面定位") or record.get("reportedId"):
            continue
        if feature["properties"]["planSha256"] != hashlib.sha256(images["平面定位"]).hexdigest():
            print(f"{sid}: 定位图已更换，等待重新配准")
            continue
        for handle, strong in match_plan(shape(feature["geometry"]), tree, footprints, handles):
            links[handle][sid] = strong

    # Shared footprints can carry several door numbers. Show each as a candidate.
    ambiguous = {h for h, by_form in links.items() if len(by_form) > 1}
    for h in ambiguous:
        links[h] = dict.fromkeys(links[h], False)
    by_form = defaultdict(list)
    for h, matches in links.items():
        for sid, strong in matches.items():
            by_form[sid].append(strong)
    for sid, record in records.items():
        record["linkedOutlines"] = len(by_form[sid])
    out = PLATFORM / "src/data"
    write_json(out / "building-survey-links.json", dict(sorted(links.items())))
    write_json(out / "building-survey-records.json", records)
    matched = sum(any(v) for v in by_form.values())
    possible = sum(bool(v) and not any(v) for v in by_form.values())
    print(f"{len(records)} 份表；{matched} 份有高重合轮廓，{possible} 份仅部分重合或多门牌，"
          f"{len(records)-matched-possible} 份未关联；共涉及 {len(links)} 个建筑轮廓。")
    if skipped:
        print(f"{skipped} 份分组普查表因编号冲突暂缓导入。")
    if skipped_supplemental:
        print(f"崔150 有 {skipped_supplemental} 份资料待核。")


if __name__ == "__main__":
    main()
