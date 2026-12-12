import { currentBuildingReviewKey } from "./currentBuildingReview"
import { migrateBuildingGroups, reviewedBuildings, type BuildingGroups, type CurrentDataset, type CurrentFeature, type Edits, type ReviewEdit } from "./currentBuildings"
import type { DistrictEdits } from "./mergedBuildingDistricts"
import { readLegacySurveyAssociationReviews } from "./surveyAssociationReview"
import type { SurveyAssociationDecision, SurveyAssociationReviews } from "./surveys"

export interface BuildingRevision {
  edits: Edits
  created?: CurrentFeature[]
  districts?: DistrictEdits
  districtBase?: DistrictEdits
  districtAlgorithm?: number
  groups?: BuildingGroups
  surveyReviews: SurveyAssociationReviews
}

type Change<T> = [before: T | null, after: T | null]
type RecordChange<T> = { entries: Record<string, Change<T>>; present: [boolean, boolean] }
interface EditStep {
  action: string
  edits?: RecordChange<ReviewEdit>
  groups?: RecordChange<BuildingGroups[string]>
  districts?: RecordChange<DistrictEdits[number]>
  districtBase?: RecordChange<DistrictEdits[number]>
  surveyReviews?: RecordChange<SurveyAssociationDecision>
  created?: Change<CurrentFeature[]>
  districtAlgorithm?: Change<number>
}

export interface BuildingEditHistory extends BuildingRevision {
  importedLegacyReview: true
  doorBatchApplied?: true
  past: EditStep[]
  future: EditStep[]
}

type LegacySnapshot = Omit<BuildingRevision, "surveyReviews" | "created"> & {
  created?: CurrentFeature[] | null
  surveyReviews?: SurveyAssociationReviews
  importedLegacyReview?: boolean
  doorBatchApplied?: true
  past?: EditStep[]
  future?: EditStep[]
  previous?: Edits | null
  previousCreated?: CurrentFeature[] | null
  previousDistricts?: DistrictEdits
  previousDistrictBase?: DistrictEdits
  previousDistrictAlgorithm?: number
  previousGroups?: BuildingGroups
  next?: Edits
  nextCreated?: CurrentFeature[] | null
  nextDistricts?: DistrictEdits
  nextDistrictBase?: DistrictEdits
  nextDistrictAlgorithm?: number
  nextGroups?: BuildingGroups
}

const equal = (a: unknown,b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
function change<T>(before: T | undefined, after: T | undefined): Change<T> | undefined {
  return equal(before,after) ? undefined : [before ?? null,after ?? null]
}

function recordChange<T>(before?: Readonly<Record<string,T>>, after?: Readonly<Record<string,T>>): RecordChange<T> | undefined {
  const entries: Record<string, Change<T>> = {}
  for (const key of new Set([...Object.keys(before ?? {}),...Object.keys(after ?? {})])) {
    const delta = change(before?.[key],after?.[key])
    if (delta) entries[key] = delta
  }
  if (!Object.keys(entries).length && !!before === !!after) return undefined
  return { entries, present:[!!before,!!after] }
}

function applyRecord<T>(current: Readonly<Record<string,T>> | undefined, delta: RecordChange<T> | undefined, direction: 0 | 1) {
  if (!delta) return current
  if (!delta.present[direction]) return undefined
  const next = { ...current }
  for (const [key, pair] of Object.entries(delta.entries)) {
    const value = pair[direction]
    if (value === null) delete next[key]
    else next[key] = value
  }
  return next
}

function operation(before: BuildingRevision, after: BuildingRevision, action: string): EditStep | undefined {
  const edits = recordChange(before.edits,after.edits)
  const groups = recordChange(before.groups,after.groups)
  const districts = recordChange(before.districts,after.districts)
  const districtBase = recordChange(before.districtBase,after.districtBase)
  const surveyReviews = recordChange(before.surveyReviews,after.surveyReviews)
  const created = change(before.created,after.created)
  const districtAlgorithm = change(before.districtAlgorithm,after.districtAlgorithm)
  if (!edits && !groups && !districts && !districtBase && !surveyReviews && !created && !districtAlgorithm) return undefined
  return { action, edits, groups, districts, districtBase, surveyReviews, created, districtAlgorithm }
}

function applyStep(revision: BuildingRevision, step: EditStep, direction: 0 | 1): BuildingRevision {
  return {
    edits:applyRecord(revision.edits,step.edits,direction) ?? {},
    created:step.created ? step.created[direction] ?? undefined : revision.created,
    districts:applyRecord(revision.districts,step.districts,direction),
    districtBase:applyRecord(revision.districtBase,step.districtBase,direction),
    districtAlgorithm:step.districtAlgorithm ? step.districtAlgorithm[direction] ?? undefined : revision.districtAlgorithm,
    groups:applyRecord(revision.groups,step.groups,direction),
    surveyReviews:applyRecord(revision.surveyReviews,step.surveyReviews,direction) ?? {},
  }
}

export const emptyBuildingHistory: BuildingEditHistory = { edits:{}, surveyReviews:{}, importedLegacyReview:true, past:[], future:[] }

export function appendBuildingEdit(history: BuildingEditHistory, revision: BuildingRevision, action: string) {
  const step = operation(history,revision,action)
  return step ? { ...revision, importedLegacyReview:true as const, doorBatchApplied:history.doorBatchApplied,
    past:[...history.past,step], future:[] } : undefined
}

export function previousBuildingRevision(history: BuildingEditHistory) {
  const step = history.past.at(-1)
  return step && applyStep(history,step,0)
}

export function traverseBuildingHistory(history: BuildingEditHistory, undo: boolean) {
  const step = (undo ? history.past : history.future).at(-1)
  if (!step) return undefined
  return {
    action:step.action, history:{
      ...applyStep(history,step,undo ? 0 : 1), importedLegacyReview:true as const, doorBatchApplied:history.doorBatchApplied,
      past:undo ? history.past.slice(0,-1) : [...history.past,step],
      future:undo ? [...history.future,step] : history.future.slice(0,-1),
    },
  }
}

export function loadBuildingHistory(data: CurrentDataset): BuildingEditHistory {
  const saved = localStorage.getItem(currentBuildingReviewKey(data))
  const raw: LegacySnapshot = saved ? JSON.parse(saved) : { edits:{} }
  if (!raw || !raw.edits || typeof raw.edits !== "object") throw new Error("现状建筑的本机复核记录无法读取")
  const surveyReviews = raw.surveyReviews ?? readLegacySurveyAssociationReviews()
  let statuses: Record<string, unknown> = {}
  if (!raw.importedLegacyReview) {
    try {
      const prior = JSON.parse(localStorage.getItem("tongshan.buildings.review.v1") ?? "null")
      if (prior?.version === 1 && prior.statuses && typeof prior.statuses === "object") statuses = prior.statuses
    } catch { /* Older unreadable status files must not block the current layer. */ }
  }
  function revision(edits: Edits, original: BuildingRevision, preceding?: Edits | null): BuildingRevision {
    const migrated = migrateBuildingGroups(edits,preceding)
    const normalized = migrated.edits
    const editedIds = new Set(Object.values(normalized).flatMap(edit => edit.members))
    if (Object.keys(statuses).length) {
      for (const { properties:p } of data.features) {
        const status = statuses[p.id]
        if (!editedIds.has(p.id) && (status === "confirmed" || status === "rejected")) {
          normalized[p.id] = { members:[p.id], door:p.door_number, status:status === "rejected" ? "excluded" : status }
        }
      }
    }
    const groups = Object.keys(migrated.groups).length ? { ...original.groups, ...migrated.groups } : original.groups
    return { ...original, edits:normalized, groups }
  }
  const current = revision(raw.edits,{
    edits:raw.edits, created:raw.created ?? undefined, districts:raw.districts, districtBase:raw.districtBase,
    districtAlgorithm:raw.districtAlgorithm, groups:raw.groups, surveyReviews,
  },raw.previous)
  reviewedBuildings(data,current.edits,current.created)
  const previous = raw.previous && revision(raw.previous,{
    edits:raw.previous, created:raw.previousCreated ?? undefined, districts:raw.previousDistricts, districtBase:raw.previousDistrictBase,
    districtAlgorithm:raw.previousDistrictAlgorithm, groups:raw.previousGroups, surveyReviews,
  })
  const next = raw.next && revision(raw.next,{
    edits:raw.next, created:raw.nextCreated ?? undefined, districts:raw.nextDistricts, districtBase:raw.nextDistrictBase,
    districtAlgorithm:raw.nextDistrictAlgorithm, groups:raw.nextGroups, surveyReviews,
  },raw.edits)
  const legacyUndo = previous && operation(previous,current,"上一笔本机修改")
  const legacyRedo = next && operation(current,next,"上一笔本机修改")
  return {
    ...current, importedLegacyReview:true, doorBatchApplied:raw.doorBatchApplied,
    past:raw.past ?? (legacyUndo ? [legacyUndo] : []),
    future:raw.future ?? (legacyRedo ? [legacyRedo] : []),
  }
}
