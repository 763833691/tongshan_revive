import type { CurrentBuilding } from "./currentBuildings"
import { doorSearchKey, relatedDoorNumbers } from "./surveys"

export const doorStatuses = {
  paired: { label: "已配对", color: "#45e6bc" },
  review: { label: "门牌待核", color: "#c6a6ff" },
  missing: { label: "暂无门牌候选", color: "#85b6ce" },
} as const

export type DoorStatus = keyof typeof doorStatuses
export type DoorFilter = { query: string; status: "with-door" | "unmatched" | DoorStatus; withoutCandidates?: boolean }

export function buildingDoorInfo(building: CurrentBuilding) {
  const p = building.properties
  const groupDoor = p.group_door?.trim()
  const primary = groupDoor || p.door_number?.trim() || p.cad_door?.trim() || ""
  const keys = new Set(primary ? [doorSearchKey(primary)] : [])
  const sourceNumbers = groupDoor ? [p.door_number ?? "", p.cad_door ?? ""] : []
  const candidates = [...sourceNumbers, ...p.door_candidates, ...p.cad_handles.flatMap(relatedDoorNumbers)].map(text => text.trim()).filter(text => {
    const key = doorSearchKey(text)
    if (!key || keys.has(key)) return false
    keys.add(key)
    return true
  })
  const status: DoorStatus = primary ? "paired" : candidates.length ? "review" : "missing"
  return { building, primary, candidates, status, keys: [...keys] }
}

export type BuildingDoorInfo = ReturnType<typeof buildingDoorInfo>

export function matchesDoorFilter(info: BuildingDoorInfo, filter: DoorFilter) {
  if (filter.status === "with-door" ? info.status === "missing" : info.status !== filter.status) return false
  const query = doorSearchKey(filter.query)
  return !query || info.keys.some(key => key.includes(query))
}
