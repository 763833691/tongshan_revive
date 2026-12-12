"""Pair corrected CAD labels in native drawing coordinates with both footprint editions."""
import argparse
import csv
import json
import math
from collections import Counter, defaultdict
from pathlib import Path
import re
import tempfile
import unicodedata

from shapely.geometry import Point, Polygon, box, shape
from shapely.strtree import STRtree
from door_source import read, extract

PLATFORM = Path(__file__).resolve().parents[2]
ROOT = PLATFORM.parent
DATA = PLATFORM / "public/data"
SURVEYS = PLATFORM / "src/data"
CORRECTED = ROOT / "0922铜山古城（纠正门牌）.dwg"
REPORTS = ROOT / "CAD/现状修订"
MATCH = "已配对"
def get(path):
    return json.loads(path.read_text("utf8"))

def save(path, data):
    path.write_text(json.dumps(data,ensure_ascii=False,separators=(",",":")),"utf8")

def door_key(text):
    cleaned = unicodedata.normalize("NFKC",text).strip().upper()
    m = re.fullmatch(r"([A-Z]+)-?(\d+(?:-\d+)*)",cleaned)
    return "".join(m.groups()) if m else None

def linkable_survey(records, sid):
    record = records.get(sid)
    return bool(record and not record.get("reportedId") and record["fields"].get("权属") != "拆除")

def save_outside_candidates(records, features):
    handles = {f["properties"]["cad_code"]:f["properties"]["id"] for f in features}
    registered = {
        f["properties"]["survey"] for f in get(PLATFORM/"scripts/survey-plan-areas.geojson")["features"]
    }
    candidates = {}
    with (REPORTS/"纠正门牌_逐条配对.csv").open(encoding="utf-8-sig",newline="") as stream:
        rows = list(csv.DictReader(stream))
        active_counts = Counter(door_key(row["图上原文"]) for row in rows if row["配对状态"] != "新版已删除")
        for row in rows:
            if row["配对状态"] != "轮廓外待核":
                continue
            sid = door_key(row["图上原文"])
            if sid is None:
                continue
            entry = candidates.setdefault(sid, {
                "survey":linkable_survey(records,sid), "registered":sid in registered, "nearby":[], "previous":[],
                "labelCount":active_counts[sid],
            })
            for key, column in (("nearby","2.5米内待看建筑"),("previous","旧标注原落建筑")):
                for code in filter(None,row[column].split(" / ")):
                    handle = handles[code]
                    if handle not in entry[key]:
                        entry[key].append(handle)
    save(SURVEYS/"building-door-outside-candidates.json",dict(sorted(candidates.items())))
    print("轮廓外门牌",len(candidates),"号，有邻近或旧版落栋线索",
          sum(bool(candidate["nearby"] or candidate["previous"]) for candidate in candidates.values()),"号")


def save_review_catalog():
    by_number = defaultdict(list)
    with (REPORTS/"纠正门牌_逐条配对.csv").open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            number = door_key(row["图上原文"])
            if number and row["配对状态"] not in {"新版已删除", "范围外标注", "图面说明"}:
                by_number[number].append(row)

    pairs = get(SURVEYS/"building-door-pairs.json")
    plans = get(SURVEYS/"building-survey-links.json")
    courtyards = get(SURVEYS/"building-courtyard-groups.json")
    outside = get(SURVEYS/"building-door-outside-candidates.json")
    source = {f["properties"]["id"]:shape(f["geometry"])
              for f in get(ROOT/"单元边界/buildings_epsg4548.geojson")["features"]}
    dataset = get(DATA/"cad-walls.geojson")
    handles = {f["properties"]["cad_code"]:f["properties"]["id"] for f in dataset["features"]}
    paired_numbers = {door_key(p["paired"]) for p in pairs.values() if p["paired"]}
    verified = defaultdict(set)
    for handle, records in plans.items():
        for number, strong in records.items():
            if strong and handle in source:
                verified[number].add(handle)
    proposed = {}

    def codes(row, column):
        return {handles[code] for code in row[column].split(" / ") if code}

    def competing(number, handle):
        pair = pairs.get(handle, {})
        return ((pair.get("paired") and door_key(pair["paired"]) != number)
                or any(strong and sid != number for sid, strong in plans.get(handle, {}).items()))

    for number, rows in by_number.items():
        if number in paired_numbers or len(rows) != 1:
            continue
        row = rows[0]
        point = Point(float(row["原图坐标X"]), float(row["原图坐标Y"]))
        current = codes(row, "立面修订建筑编号")
        near = set(outside.get(number, {}).get("nearby", []))
        previous = codes(row, "旧标注原落建筑")
        surveyed = verified[number]
        court = courtyards.get(number, {})
        members = court.get("members", [])
        evidence = court.get("evidence")
        if evidence == "survey" and min(source[h].distance(point) for h in members) <= 4:
            proposed[number] = (members, "survey-courtyard")
        elif evidence == "enclosure":
            proposed[number] = (members, "cad-courtyard")
        elif len(surveyed) == 1 and surveyed <= (current | near | previous) and all(source[h].distance(point) <= 2.5 for h in surveyed):
            proposed[number] = (sorted(surveyed), "survey")
        else:
            stable = current if (row["配对状态"] == "靠近边界待核" and len(current) == 1
                                 and current == codes(row, "新版底图建筑编号")) else set()
            stable = stable or (near if len(near) == 1 and near == previous and not current else set())
            if (stable and (not surveyed or surveyed == stable) and all(
                    {door_key(raw) for raw in pairs.get(h, {}).get("numbers", [])} <= {number} for h in stable)):
                proposed[number] = (sorted(stable), "cad")

    proposed = {number:(members,evidence) for number,(members,evidence) in proposed.items()
                if members and all(not competing(number,h) for h in members)}
    claims = Counter(handle for members,_ in proposed.values() for handle in members)
    approved = {number:{"handles":members, "evidence":evidence} for number,(members,evidence) in sorted(proposed.items())
                if all(claims[h] == 1 for h in members)}
    save(SURVEYS/"building-door-review.json", {"version":dataset["version"], "numbers":sorted(by_number), "approved":approved})
    print("范围内门牌",len(by_number),"批量配对",len(approved),dict(Counter(r["evidence"] for r in approved.values())))


def pair(stage):
    previous, old_vertices = read(stage/"old.tsv")
    labels, vertices = read(stage/"new.tsv")
    _, walls = read(stage/"walls.tsv")
    data = get(DATA/"cad-walls.geojson")
    features = data["features"]
    sources = {f["properties"]["id"]:shape(f["geometry"]) for f in get(ROOT/"单元边界/buildings_epsg4548.geojson")["features"]}
    handles = [f["properties"]["id"] for f in features]
    assert len(set(handles))==len(handles) and set(handles)==set(sources)
    codes = {f["properties"]["id"]:f["properties"]["cad_code"] for f in features}
    original, revised = [],[]
    for h in handles:
        if vertices[h]!=old_vertices[h]:
            raise ValueError(f"新版轮廓已改变，请重新核对立面修线 {h}")
        poly = Polygon(vertices[h])
        original.append(poly if poly.is_valid else sources[h])
        wall = Polygon(walls[h])
        if not wall.is_valid and vertices[h]!=walls[h]:
            raise ValueError("无效的修订轮廓 "+h)
        revised.append(wall if wall.is_valid else sources[h])
    old_tree, tree = STRtree(original), STRtree(revised)
    extents = [g.bounds for g in original]
    scope = box(min(e[0] for e in extents)-20,min(e[1] for e in extents)-20,
                max(e[2] for e in extents)+20,max(e[3] for e in extents)+20)
    records = get(SURVEYS/"building-survey-records.json")
    plans = get(SURVEYS/"building-survey-links.json")
    by_plan = defaultdict(set)
    for h, pairs in plans.items():
        for sid in pairs:
            by_plan[sid].add(h)
    def hit(tree,pt):
        return sorted(map(int,tree.query(pt,predicate="intersects")))
    rows=[]
    owner_keys, key_targets = defaultdict(set),defaultdict(set)
    numbers=defaultdict(set)
    for label_h,(raw,x,y) in sorted(labels.items()):
        text=" ".join(raw.splitlines())
        pt=Point(x,y)
        key=door_key(text)
        src, dst = hit(old_tree,pt),hit(tree,pt)
        candidates=sorted(set(src+dst))
        status=None
        near=[]
        if not scope.covers(pt):
            status="范围外标注"
        elif not key:
            status="图面说明"
        elif not candidates:
            status="轮廓外待核"
            near=sorted(map(int,tree.query(pt.buffer(2.5))),key=lambda i:revised[i].distance(pt))
            near=[i for i in near if revised[i].distance(pt)<=2.5][:3]
        elif src!=dst:
            status="修线前后归属不同"
        elif len(dst)!=1:
            status="覆盖多个轮廓"
        elif min(original[dst[0]].boundary.distance(pt),revised[dst[0]].boundary.distance(pt)) <= .2:
            status="靠近边界待核"
        if key and scope.covers(pt):
            key_targets[key].update(candidates or [("outside",round(x,2),round(y,2))])
            for i in candidates:
                owner_keys[i].add(key)
                numbers[handles[i]].add(text)
        rows.append((label_h,text,key,pt,src,dst,candidates,status,near))
    paired, statuses, detail, prior = {},Counter(),[],{}
    for h,(raw,x,y) in previous.items():
        prior[h]=hit(old_tree,Point(x,y))
    def display(ii):
        return " / ".join(codes[handles[i]] for i in ii)
    def keys(ii):
        return " / ".join(handles[i] for i in ii)
    def report_row(h,text,key,pt,src,dst,candidates,status,near):
        plan=""
        if key and linkable_survey(records,key):
            if status!=MATCH: plan="同号普查表，建筑待核"
            elif key in plans.get(handles[dst[0]],{}): plan="门牌与普查定位图相符"
            elif by_plan[key]: plan="同号普查表，定位图指向其他轮廓"
            else: plan="同号普查表，定位图未落栋"
        old=previous.get(h)
        return [h,text,status,display(src),display(dst),keys(candidates),display(near),display(prior.get(h,[])),
                round(math.dist(old[1:],pt.coords[0]),3) if old else "",round(pt.x,4),round(pt.y,4),
                key if key and linkable_survey(records,key) else "",plan]
    for h,text,key,pt,src,dst,candidates,status,near in rows:
        if status is None:
            if len(key_targets[key])!=1: status="同号多处待核"
            elif len(owner_keys[dst[0]])!=1: status="一块多号待核"
            else: status=MATCH
        if status==MATCH:
            paired[handles[dst[0]]]=text
        statuses[status]+=1
        detail.append(report_row(h,text,key,pt,src,dst,candidates,status,near))
    for h in sorted(previous.keys()-labels.keys()):
        raw,x,y=previous[h]
        detail.append(report_row(h,raw,door_key(raw),Point(x,y),[],[],[],"新版已删除",[]))
    fields=["门牌文字句柄","图上原文","配对状态","新版底图建筑编号","立面修订建筑编号","候选建筑句柄","2.5米内待看建筑","旧标注原落建筑","标注移动_米","原图坐标X","原图坐标Y","同号普查表","普查对应依据"]
    def write_csv(name,header,body):
        with (REPORTS/name).open("w",encoding="utf-8-sig",newline="") as stream:
            writer=csv.writer(stream)
            writer.writerow(header)
            writer.writerows(body)
    write_csv("纠正门牌_逐条配对.csv",fields,detail)
    write_csv("纠正门牌_待人工核对.csv",fields,[r for r in detail if r[2] not in (MATCH,"范围外标注","图面说明","新版已删除") or r[-1]=="同号普查表，定位图指向其他轮廓"])
    save_outside_candidates(records,features)
    index={}
    summary=[]
    for f in features:
        p=f["properties"]; h=p["id"]
        definite=paired.get(h)
        choices=sorted(numbers[h])
        sid=door_key(definite) if definite else None
        if not sid or not linkable_survey(records,sid): sid=None
        if choices:
            index[h]={"numbers":choices,"paired":definite,"survey":sid}
        p.update(door_candidates=choices,cad_door=definite,
                 survey_candidates=sorted(set(plans.get(h,{}))|({sid} if sid else set())))
        summary.append([p["cad_code"],h,p["unit"],definite or ""," / ".join(choices),
                        MATCH if definite else ("待核" if choices else "无落入门牌"),sid or "",
                        " / ".join(sorted(plans.get(h,{})))])
    write_csv("纠正门牌_逐栋配对.csv",["建筑编号","CAD句柄","单元","配对门牌","原图门牌候选","状态","门牌同号普查表","原普查定位图关联"],summary)
    save(SURVEYS/"building-door-pairs.json",index)
    # Local review storage is keyed on this footprint version; only annotation metadata changed.
    data["door_source"]=CORRECTED.name
    save(DATA/"cad-walls.geojson",data)
    print("标注状态",dict(statuses),"有候选建筑",len(index),"已配对建筑",len(paired),"关联同号普查表",len({v["survey"] for v in index.values() if v["survey"]}),flush=True)

if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--exports",type=Path,help="已生成的 new.tsv、old.tsv 和 walls.tsv 所在目录")
    modes.add_argument("--outside-candidates-only",action="store_true",help="从当前逐条配对表刷新轮廓外门牌候选")
    modes.add_argument("--review-catalog-only",action="store_true",help="从最新门牌明细、院落和普查定位图生成配对清单")
    args=parser.parse_args()
    if args.outside_candidates_only:
        save_outside_candidates(get(SURVEYS/"building-survey-records.json"),get(DATA/"cad-walls.geojson")["features"])
    elif args.review_catalog_only:
        save_review_catalog()
    elif args.exports:
        pair(args.exports)
    else:
        with tempfile.TemporaryDirectory(prefix="tongshan_pairs_") as tmp:
            stage=Path(tmp)
            extract(stage,"new",CORRECTED)
            extract(stage,"old",ROOT/"CAD/0922铜山古城（带门牌号）.dwg")
            extract(stage,"walls",REPORTS/"0922铜山古城（带门牌号）_立面校正_v1.dwg")
            pair(stage)
