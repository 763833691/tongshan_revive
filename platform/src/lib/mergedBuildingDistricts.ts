import clipping, { type MultiPolygon } from "polygon-clipping"
import { polygons, type BuildingGroups, type CurrentBuilding } from "./currentBuildings"
import { unitParts, unitsFromGeoJson, type UnitFeature } from "./units"

export type DistrictEdits = Partial<Record<number, MultiPolygon>>
export const groupDistrictAlgorithm = 3
const minimumAreaM2 = 0.01
const clearanceM = 0.7
const maxGroupGapM = 10
const metresPerDegree = 111_132.92
type Point = [number, number]

function bounds(parts: MultiPolygon): UnitFeature["bbox"] {
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity
  for (const [outer] of parts) {
    for (const [x,y] of outer) {
      west = Math.min(west, x)
      south = Math.min(south, y)
      east = Math.max(east, x)
      north = Math.max(north, y)
    }
  }
  return { west, south, east, north }
}

function overlaps(a: UnitFeature["bbox"], b: UnitFeature["bbox"]) {
  return a.west <= b.east && b.west <= a.east && a.south <= b.north && b.south <= a.north
}

function area(parts: MultiPolygon) {
  let total = 0
  for (const [outer, ...holes] of parts) {
    for (const [i, ring] of [outer, ...holes].entries()) {
      const [x,y] = ring[0]
      let twiceArea = 0
      for (let j = 1; j < ring.length; j++) {
        const [a,b] = ring[j-1]
        const [c,d] = ring[j]
        twiceArea += (a-x)*(d-y) - (c-x)*(b-y)
      }
      total += (i === 0 ? 1 : -1) * Math.abs(twiceArea)
    }
  }
  return total / 2
}

function transform(parts: MultiPolygon, point: (x: number, y: number) => Point): MultiPolygon {
  return parts.map(polygon => polygon.map(ring => ring.map(([x,y]) => point(x,y))))
}

function buffer(parts: MultiPolygon, distanceM: number) {
  const strips: MultiPolygon = []
  for (const [ring] of parts) {
    for (let i = 1; i < ring.length; i++) {
      const [x,y] = ring[i-1]
      const [a,b] = ring[i]
      strips.push([Array.from({ length:9 }, (_,j): Point => {
        const angle = (j % 8) * Math.PI / 4
        return [x + distanceM*Math.cos(angle), y + distanceM*Math.sin(angle)]
      })])
      const length = Math.hypot(a-x,b-y)
      if (!length) continue
      const nx = -(b-y) / length * distanceM
      const ny = (a-x) / length * distanceM
      const start: Point = [x+nx,y+ny]
      strips.push([[start, [a+nx,b+ny], [a-nx,b-ny], [x-nx,y-ny], start]])
    }
  }
  return clipping.union(parts, strips)
}

function enclosingRing(parts: MultiPolygon): Point[] {
  const points = parts.flatMap(([outer]) => outer.slice(0,-1))
    .sort(([x,y],[a,b]) => x-a || y-b)
  const chain = (ordered: Point[]) => {
    const result: Point[] = []
    for (const p of ordered) {
      while (result.length >= 2) {
        const [a,b] = result.slice(-2)
        if ((b[0]-a[0])*(p[1]-a[1]) - (b[1]-a[1])*(p[0]-a[0]) > 0) break
        result.pop()
      }
      result.push(p)
    }
    return result.slice(0,-1)
  }
  const ring = [...chain(points), ...chain(points.reverse())]
  return [...ring, ring[0]]
}

export function unitsWithDistrictEdits(units: UnitFeature[], edits: DistrictEdits) {
  return units.map(unit => {
    const coordinates = edits[unit.unit]
    if (!coordinates?.length) return unit
    return unitsFromGeoJson({ type:"FeatureCollection", features:[{
      properties:{ unit:unit.unit, name:unit.name, grade:unit.grade, area_ha:unit.areaHa },
      geometry:{ type:"MultiPolygon", coordinates },
    }] })[0]
  })
}

export function adjustMergedBuildingDistricts(targets: CurrentBuilding[], buildings: CurrentBuilding[], units: UnitFeature[], group = false) {
  const [first, ...rest] = targets.map(target => polygons(target.geometry))
  const box = bounds(first.concat(...rest))
  const metresPerLongitude = 111_320 * Math.cos((box.north + box.south) * Math.PI / 360)
  // Use a nearby metric origin so floating-point rounding does not merge distinct offset vertices.
  const local = (parts: MultiPolygon) => transform(parts,(lon,lat) =>
    [(lon-box.west)*metresPerLongitude,(lat-box.south)*metresPerDegree])
  const geographic = (parts: MultiPolygon) => transform(parts,(x,y) =>
    [box.west+x/metresPerLongitude,box.south+y/metresPerDegree])
  // Distinct metric vertices can coincide after converting back to longitude and latitude.
  const exportShape = (parts: MultiPolygon) => clipping.union(geographic(parts))
  const footprint = clipping.union(local(first), ...rest.map(local))
  // A district boundary should not pass through an interior courtyard either.
  const core = clipping.union(footprint.map(([outer]) => [outer]))
  const candidates = units.filter(unit => overlaps(box, unit.bbox)).map(unit => ({
    unit,
    area:area(clipping.intersection(footprint, local(unitParts(unit)))),
  })).sort((a,b) => b.area-a.area || a.unit.unit-b.unit.unit)
  const owner = candidates[0]
  if (!owner || owner.area <= minimumAreaM2) return { kind:"outside", owner:null } as const
  const ownerShape = local(unitParts(owner.unit))
  const missing = clipping.difference(core, ownerShape)
  if (!group && area(missing) <= minimumAreaM2) return { kind:"unchanged", owner:owner.unit.unit } as const

  // Fill narrow gaps within the group's envelope, without treating its entire convex hull as a building.
  const gaps = group && core.length > 1
    ? clipping.intersection([enclosingRing(core)], buffer(core, maxGroupGapM / 2))
    : core
  let mask = clipping.difference(clipping.union(gaps, buffer(core, clearanceM)), ownerShape)
  const maskBox = bounds(geographic(mask))
  const blockers: MultiPolygon[] = []
  const targetIds = new Set(targets.map(target => target.properties.id))
  let blocked = false
  for (const building of buildings) {
    if (targetIds.has(building.properties.id) || building.properties.status === "excluded") continue
    const shape = polygons(building.geometry).map(([outer]) => [outer])
    if (!overlaps(maskBox, bounds(shape))) continue
    const hit = clipping.intersection(mask, local(shape))
    if (area(hit) <= minimumAreaM2) continue
    if (area(clipping.intersection(missing, hit)) > minimumAreaM2) {
      if (!group) return { kind:"conflict", owner:owner.unit.unit } as const
      blocked = true
    }
    blockers.push(hit)
  }
  if (blockers.length) mask = clipping.difference(mask, ...blockers)

  const edits: DistrictEdits = {}
  const transfers: MultiPolygon[] = []
  for (const unit of units) {
    if (unit === owner.unit || !overlaps(maskBox, unit.bbox)) continue
    const shape = local(unitParts(unit))
    const transfer = clipping.intersection(shape, mask)
    if (area(transfer) <= minimumAreaM2) continue
    const remainder = clipping.difference(shape, transfer)
    if (area(remainder) <= minimumAreaM2) {
      if (!group) return { kind:"conflict", owner:owner.unit.unit } as const
      blocked = true
      continue
    }
    transfers.push(transfer)
    edits[unit.unit] = exportShape(remainder)
  }
  const uncovered = area(transfers.length ? clipping.difference(missing, ...transfers) : missing) > minimumAreaM2
  if (uncovered && !group) return { kind:"outside", owner:owner.unit.unit } as const
  if (transfers.length) edits[owner.unit.unit] = exportShape(clipping.union(ownerShape, ...transfers))
  const kind = blocked ? "conflict" : uncovered ? "outside" : transfers.length ? "adjusted" : "unchanged"
  return { kind, edits, owner:owner.unit.unit } as const
}

export function reflowBuildingGroups(groups: BuildingGroups, buildings: CurrentBuilding[], units: UnitFeature[], base: DistrictEdits) {
  const byId = new Map(buildings.map(building => [building.properties.id, building]))
  let districts = base
  const updated: BuildingGroups = {}
  type Result = ReturnType<typeof adjustMergedBuildingDistricts> | { kind:"geometry"; owner:null }
  const results = new Map<string, Result>()
  for (const [id, group] of Object.entries(groups)) {
    const members = group.members.map(key => byId.get(key)).filter((member): member is CurrentBuilding =>
      member !== undefined && member.properties.status !== "excluded")
    updated[id] = { ...group, unit:undefined, boundaryReview:undefined }
    if (group.doorOnly || members.length < 2) continue
    try {
      const result = adjustMergedBuildingDistricts(members, buildings, unitsWithDistrictEdits(units,districts), true)
      updated[id] = { ...updated[id], unit:result.owner,
        boundaryReview:result.kind === "conflict" || result.kind === "outside" ? true : undefined }
      results.set(id,result)
      if (result.edits) districts = { ...districts, ...result.edits }
    } catch (error) {
      console.warn("建筑组分区边界计算失败", id, error)
      updated[id].boundaryReview = true
      results.set(id,{ kind:"geometry", owner:null })
    }
  }
  return { groups:updated, districts, results }
}
