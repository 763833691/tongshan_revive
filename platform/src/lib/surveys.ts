import index from "@/data/building-survey-links.json"
import doorIndex from "@/data/building-door-pairs.json"
import outsideDoorIndex from "@/data/building-door-outside-candidates.json"
import { courtyardGroups } from "@/lib/courtyardGroups"

const plans: Record<string, Record<string, boolean>> = index
export type SurveyEvidence = "verified" | "review"
export type SurveyAssociationDecision = "confirmed" | "rejected"
export type SurveyAssociationReviews = Readonly<Record<string, SurveyAssociationDecision>>
export const surveyEvidenceColors = { verified: "#45e6bc", review: "#c6a6ff" } satisfies Record<SurveyEvidence, string>
interface DoorPair { numbers: string[]; paired: string | null; survey: string | null }
const doors: Record<string, DoorPair> = doorIndex
const outsideDoors: Record<string, { survey: boolean; registered: boolean; nearby: string[]; previous: string[]; labelCount: number } | undefined> = outsideDoorIndex
const none: string[] = []
const surveyIds: Record<string, string[]> = {}
const surveyHandles = new Map<string, string[]>()
const outsideSurveyHandles = new Map<string, string[]>()
const outsideSurveysByHandle = new Map<string, string[]>()
const outsideNumbersByHandle = new Map<string, string[]>()
const singleOutsideDoorLabels = new Map<string, string[]>()
const planIds = new Set(Object.values(plans).flatMap(ids => Object.keys(ids)))
for (const handle of new Set([...Object.keys(plans), ...Object.keys(doors)])) {
  const matched = doors[handle]?.survey
  const ids = new Set(matched ? [matched, ...Object.keys(plans[handle] ?? {})] : Object.keys(plans[handle] ?? {}))
  surveyIds[handle] = [...ids]
  for (const id of ids) {
    const handles = surveyHandles.get(id) ?? []
    handles.push(handle)
    surveyHandles.set(id, handles)
  }
}
const pairedNumbers = new Set(Object.values(doors).flatMap(({ paired }) => paired ? [doorSearchKey(paired)] : []))
for (const [id, record] of Object.entries(outsideDoors)) {
  if (!record || pairedNumbers.has(id)) continue
  const known = surveyHandles.get(id) ?? none
  const verified = known.filter(handle => plans[handle]?.[id] === true)
  const courtyard = courtyardGroups[id]
  const candidates = [...new Set([
    ...(courtyard?.evidence === "enclosure" ? courtyard.members : none),
    ...record.nearby, ...record.previous,
  ])]
  const labelHandles = verified.length ? verified : candidates
  if (record.labelCount === 1) singleOutsideDoorLabels.set(id, labelHandles)
  for (const handle of labelHandles) {
    const numbers = outsideNumbersByHandle.get(handle) ?? []
    numbers.push(id)
    outsideNumbersByHandle.set(handle, numbers)
  }
  if (!record.survey || known.length || !candidates.length) continue
  outsideSurveyHandles.set(id, candidates)
  for (const handle of candidates) {
    const ids = outsideSurveysByHandle.get(handle) ?? []
    ids.push(id)
    outsideSurveysByHandle.set(handle, ids)
  }
}
for (const [id, group] of Object.entries(courtyardGroups)) {
  for (const handle of group?.members ?? none) {
    const numbers = outsideNumbersByHandle.get(handle) ?? []
    if (!numbers.includes(id)) numbers.push(id)
    outsideNumbersByHandle.set(handle, numbers)
  }
}

export function doorPair(handle: string) { return doors[handle] }
export function doorSearchKey(text: string) { return text.trim().toUpperCase().replace(/^([A-Z]+)-(?=\d)/, "$1") }
export function surveyAssociationKey(handle: string, survey: string) { return `${survey}\t${handle}` }
export function relatedDoorNumbers(handle: string) { return outsideNumbersByHandle.get(handle) ?? none }
export function singleOutsideDoorCandidates(number: string) { return singleOutsideDoorLabels.get(doorSearchKey(number)) ?? none }
export function hasOutsideSurveyDoor(survey: string) { return !!outsideDoors[survey]?.survey }
export function hasRegisteredOutsidePlan(survey: string) { return !!outsideDoors[survey]?.registered }

export function surveyAssociationStatus(handle: string, survey: string, reviews?: SurveyAssociationReviews) {
  return reviews?.[surveyAssociationKey(handle, survey)] ?? (plans[handle]?.[survey] ? "verified" : "review")
}

export function surveysForBuilding(handle: string, reviews?: SurveyAssociationReviews): string[] {
  const surveys = surveyIds[handle] ?? none
  if (!reviews) return surveys
  return [
    ...surveys.filter(survey => surveyAssociationStatus(handle, survey, reviews) !== "rejected"),
    ...(outsideSurveysByHandle.get(handle) ?? none).filter(survey => surveyAssociationStatus(handle, survey, reviews) === "confirmed"),
  ]
}

export function surveyBuildingHandles(survey: string, reviews?: SurveyAssociationReviews): string[] {
  const handles = surveyHandles.get(survey) ?? none
  if (!reviews) return handles
  return [
    ...handles.filter(handle => surveyAssociationStatus(handle, survey, reviews) !== "rejected"),
    ...(outsideSurveyHandles.get(survey) ?? none).filter(handle => surveyAssociationStatus(handle, survey, reviews) === "confirmed"),
  ]
}

export function surveyCandidateBuildingHandles(survey: string) {
  return surveyHandles.get(survey) ?? outsideSurveyHandles.get(survey) ?? none
}

export function surveyOutlineCount(survey: string, reviews?: SurveyAssociationReviews) {
  return surveyBuildingHandles(survey, reviews).length
}

export function surveyEvidenceForBuilding(handles: readonly string[], reviews?: SurveyAssociationReviews): SurveyEvidence | undefined {
  let hasPending = false
  for (const handle of handles) {
    for (const survey of surveysForBuilding(handle)) {
      const status = surveyAssociationStatus(handle, survey, reviews)
      if (status === "verified" || status === "confirmed") return "verified"
      if (status === "review") hasPending = true
    }
  }
  if (hasPending) return "review"
}

export function surveyMatchLabel(handle: string, survey: string, reviews?: SurveyAssociationReviews) {
  const status = surveyAssociationStatus(handle, survey, reviews)
  if (status === "confirmed") return "已确认关联"
  if (status === "rejected") return "关联已否定"
  const plan = plans[handle]?.[survey]
  if (doors[handle]?.survey === survey) {
    if (plan) return "门牌与定位图相符"
    if (plan === false) return "门牌同号 · 定位图待核"
    return planIds.has(survey) ? "门牌同号 · 定位图指向其他建筑" : "门牌同号 · 定位图待核"
  }
  if (outsideSurveyHandles.get(survey)?.includes(handle)) {
    const group = courtyardGroups[survey]
    if (group?.evidence === "enclosure" && group.members.includes(handle)) return "同号门牌在院内 · 围合候选"
    return outsideDoors[survey]?.nearby.includes(handle) ? "门牌在轮廓外 · 2.5 米内候选" : "门牌在轮廓外 · 旧版落栋候选"
  }
  return plan ? "定位图匹配" : "定位图部分重叠或涉及多个门牌"
}
