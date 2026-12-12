import clipping, { type MultiPolygon, type Polygon } from "polygon-clipping"
import { pointInRing, ringAreaHa, unitParts, type UnitFeature } from "./units"
import type { SketchKnot } from "./outlineDrawing"

export type BuildingGeometry = { type: "Polygon"; coordinates: Polygon } | { type: "MultiPolygon"; coordinates: MultiPolygon }
export interface HeritageBuildingSource {
  name: string
  part: string
  drawing: string
  handles: string[]
  method?: string
  reference?: boolean
}
interface Properties {
  id: string
  cad_code: string
  wall_edits: number
  display_height_m: number
  previous_edges?: number[][][]
  area_m2: number
  unit: number | null
  cad_handles: string[]
  door_candidates: string[]
  survey_candidates: string[]
  door_number: string | null
  cad_door: string | null
  heritage?: HeritageBuildingSource
  manually_drawn?: boolean
  outline_paths?: SketchKnot[][]
}
export interface CurrentFeature {
  type: "Feature"
  geometry: BuildingGeometry
  properties: Properties
}
export interface CurrentDataset {
  version: string
  features: CurrentFeature[]
}
export interface ReviewEdit {
  members: string[]
  door: string | null
  status: "pending" | "merged" | "confirmed" | "excluded"
  outline?: DrawnOutline
}
export interface DrawnOutline { geometry: BuildingGeometry; display_height_m: number; area_m2: number; outline_paths?: SketchKnot[][] }
export interface CourtyardRef { buildingId: string; polygonIndex: number; ringIndex: number }
export type Edits = Record<string, ReviewEdit>
export type BuildingGroups = Record<string, {
  members: string[]
  door?: string | null
  doorOnly?: true
  unit?: number | null
  boundaryReview?: true
  legacyReview?: ReviewEdit
}>
export interface CurrentBuilding extends CurrentFeature {
  properties: Properties & { members: string[]; status: ReviewEdit["status"]; group_id?: string; group_unit?: number | null; group_door?: string }
}
export interface BuildingDetailsSelection {
  building: CurrentBuilding
  group?: CurrentBuilding[]
}
export const polygons = (g: BuildingGeometry): MultiPolygon => g.type === "Polygon" ? [g.coordinates] : g.coordinates

export function migrateBuildingGroups(edits: Edits, previous?: Edits | null) {
  const groups: BuildingGroups = {}
  const individual = { ...edits }
  for (const [id, edit] of Object.entries(edits)) {
    if (edit.members.length < 2 || (edit.outline && edit.status !== "merged")) continue
    delete individual[id]
    const members = new Set(edit.members)
    for (const [key, prior] of Object.entries(previous ?? {})) {
      if (prior.members.length === 1 && members.has(key)) individual[key] = prior
    }
    groups["legacy-"+id] = { members:[...members], legacyReview:edit }
  }
  return { edits:individual, groups }
}

export function reviewedBuildings(data: CurrentDataset, edits: Edits, created?: CurrentFeature[] | null): CurrentBuilding[] {
  if (created != null && !Array.isArray(created)) throw new Error("本机手绘建筑记录的格式异常，无法保存本次修改。")
  const source = new Map([...data.features, ...(created ?? [])].map(f => [f.properties.id, f]))
  const used = new Set<string>()
  const result: CurrentBuilding[] = []
  for (const [id, edit] of Object.entries(edits)) {
    if (!edit.members.includes(id) || edit.members.some(m => !source.has(m) || used.has(m))) throw new Error("复核记录与候选图层不一致")
    const parts = edit.members.map(m => source.get(m)!)
    for (const m of edit.members) used.add(m)
    const first = source.get(id)!
    const geometry = edit.outline?.geometry ?? unionGeometry(parts)
    const collect = (key: "cad_handles" | "door_candidates" | "survey_candidates") =>
      [...new Set(parts.flatMap(f => f.properties[key]))].sort()
    const numbers = collect("door_candidates")
    result.push({ type: "Feature", geometry,
      properties: { ...first.properties, id, members: edit.members, door_number: edit.door, status: edit.status,
        area_m2: edit.outline?.area_m2 ?? Math.round(parts.reduce((sum, f) => sum + f.properties.area_m2, 0)*100)/100,
        display_height_m: edit.outline?.display_height_m ?? Math.max(...parts.map(f => f.properties.display_height_m)),
        manually_drawn: !!edit.outline || parts.some(f => f.properties.manually_drawn),
        outline_paths: edit.outline ? edit.outline.outline_paths : parts.length === 1 ? first.properties.outline_paths : undefined,
        wall_edits: parts.reduce((sum, f) => sum + f.properties.wall_edits, 0),
        previous_edges: edit.outline ? parts.flatMap(f => polygons(f.geometry).flat()) : parts.flatMap(f => f.properties.previous_edges ?? []),
        cad_handles: collect("cad_handles"), door_candidates: numbers, survey_candidates: collect("survey_candidates"),
        cad_door: numbers.length === 1 && parts.some(f => f.properties.cad_door === numbers[0]) ? numbers[0] : null } })
  }
  for (const f of source.values()) {
    if (!used.has(f.properties.id)) result.push({ ...f, properties: { ...f.properties, members: [f.properties.id], status: "pending" } })
  }
  return result
}

function unionGeometry(parts: CurrentFeature[]): BuildingGeometry {
  if (parts.length === 1) return parts[0].geometry
  const shapes = parts.map(p => polygons(p.geometry))
  const merged = clipping.union(shapes[0], ...shapes.slice(1))
  if (!merged.length) throw new Error("未能生成合并轮廓")
  return merged.length === 1 ? { type: "Polygon", coordinates: merged[0] } : { type: "MultiPolygon", coordinates: merged }
}

export function areaM2(g: BuildingGeometry) {
  const ha = polygons(g).reduce((sum, [outer, ...holes]) =>
    sum + ringAreaHa(outer) - holes.reduce((a, h) => a + ringAreaHa(h), 0), 0)
  return Math.round(ha * 1e6) / 100
}

export function findBuildingUnit(geometry: BuildingGeometry, units: UnitFeature[]): number | null {
  const parts = polygons(geometry)
  let unit = null
  let largest = 0
  for (const candidate of units) {
    const overlap = clipping.intersection(parts,unitParts(candidate))
    const area = areaM2({ type:"MultiPolygon", coordinates:overlap })
    if (area > largest) {
      largest = area
      unit = candidate.unit
    }
  }
  return unit
}

export function removeCourtyard(building: CurrentBuilding, ref: CourtyardRef): DrawnOutline | null {
  const parts = polygons(building.geometry)
  const original = parts[ref.polygonIndex]
  const ring = original?.[ref.ringIndex]
  if (ref.buildingId !== building.properties.id || ref.ringIndex < 1 || !ring) return null
  const remaining = parts.map((part,i) => i === ref.polygonIndex ? part.filter((_,j) => j !== ref.ringIndex) : part)
  // A separate polygon inside the filled hole becomes part of the surrounding polygon.
  const hasIsland = parts.some((part,i) => i !== ref.polygonIndex && pointInRing(part[0][0][0],part[0][0][1],ring))
  const coordinates = hasIsland ? clipping.union(remaining[0],...remaining.slice(1)) : remaining
  const geometry: BuildingGeometry = coordinates.length === 1
    ? { type:"Polygon", coordinates:coordinates[0] }
    : { type:"MultiPolygon", coordinates }
  const { display_height_m, outline_paths } = building.properties
  return { geometry, display_height_m, area_m2:areaM2(geometry),
    outline_paths: parts.length === 1 && outline_paths?.length === original.length
      ? outline_paths.filter((_,i) => i !== ref.ringIndex) : undefined }
}

export function editBuildings(edits: Edits, selected: CurrentBuilding[], status: ReviewEdit["status"], door: string | null, outline?: DrawnOutline): Edits {
  const changes = { ...edits }
  if (!outline && selected.length === 1) outline = edits[selected[0].properties.id]?.outline
  if (!outline && selected.length > 1 && selected.some(b => edits[b.properties.id]?.outline)) {
    const geometry = unionGeometry(selected)
    outline = { geometry, area_m2: areaM2(geometry), display_height_m: Math.max(...selected.map(b => b.properties.display_height_m)) }
  }
  for (const b of selected) delete changes[b.properties.id]
  const members = selected.flatMap(b => b.properties.members)
  changes[selected[0].properties.id] = { members, status, door, outline }
  return changes
}
