import catalog from "@/data/building-door-review.json"
import { appendBuildingEdit, type BuildingEditHistory } from "./buildingEditHistory"
import { buildingDoorInfo, type BuildingDoorInfo } from "./buildingDoorFilter"
import { reviewedBuildings, type CurrentDataset } from "./currentBuildings"
import { doorSearchKey, surveyAssociationKey } from "./surveys"

export interface UnmatchedDoor {
  number: string
  candidates: BuildingDoorInfo[]
}

export function unmatchedDoors(entries: BuildingDoorInfo[]): UnmatchedDoor[] {
  const paired = new Set<string>()
  const candidates = new Map<string, BuildingDoorInfo[]>()
  for (const entry of entries) {
    if (entry.primary) paired.add(doorSearchKey(entry.primary))
    for (const key of entry.keys) {
      const roofs = candidates.get(key) ?? []
      roofs.push(entry)
      candidates.set(key, roofs)
    }
  }
  return catalog.numbers.filter(number => !paired.has(number)).map(number => ({
    number, candidates:candidates.get(number) ?? [],
  })).sort((a,b) => a.number.localeCompare(b.number,"zh",{ numeric:true }))
}

export function applyPreparedDoorMatches(data: CurrentDataset, history: BuildingEditHistory) {
  if (history.doorBatchApplied || data.version !== catalog.version || history.future.length) return history
  const groups = { ...history.groups }
  const edits = { ...history.edits }
  const claimed = new Set(Object.values(groups).flatMap(group => group.members))
  const paired = new Set(Object.values(groups).map(group =>
    doorSearchKey((group.door !== undefined ? group.door : group.legacyReview?.door) ?? "")))
  const active = reviewedBuildings(data, history.edits, history.created)
    .filter(building => building.properties.status !== "excluded")
  const byId = new Map(active.map(building => {
    const info = buildingDoorInfo(building)
    if (info.primary) paired.add(doorSearchKey(info.primary))
    return [building.properties.id, info] as const
  }))
  let count = 0
  for (const [number, { handles }] of Object.entries(catalog.approved)) {
    if (paired.has(number) || handles.some(handle => {
      const entry = byId.get(handle)
      return !entry || claimed.has(handle) || !!edits[handle] || !!entry.primary ||
        !entry.building.properties.cad_handles.includes(handle) ||
        history.surveyReviews[surveyAssociationKey(handle, number)] === "rejected"
    })) continue
    if (handles.length === 1) {
      const [id] = handles
      edits[id] = { members:[id], door:number, status:"pending" }
    } else {
      groups[`D-CAD-${number}`] = { members:handles, door:number, doorOnly:true }
    }
    count++
  }
  const next = count ? appendBuildingEdit(history,{
    ...history, edits, groups:Object.keys(groups).length ? groups : history.groups,
  },`批量配对 ${count} 个门牌`) : undefined
  return { ...(next ?? history), doorBatchApplied:true as const }
}
