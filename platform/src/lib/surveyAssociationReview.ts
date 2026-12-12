import { useSyncExternalStore } from "react"
import { surveyAssociationKey, surveyCandidateBuildingHandles, type SurveyAssociationDecision, type SurveyAssociationReviews } from "./surveys"

const storageKey = "tongshan.survey-association-review.v1"
const empty: SurveyAssociationReviews = {}
const listeners = new Set<() => void>()

export function readLegacySurveyAssociationReviews(): SurveyAssociationReviews {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "null")
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return empty
    return Object.fromEntries(Object.entries(saved).filter(([key,value]) =>
      key.includes("\t") && (value === "confirmed" || value === "rejected")))
  } catch {
    return empty
  }
}

let reviews = readLegacySurveyAssociationReviews()
let workbenchActive = false
export function publishSurveyAssociationReviews(next: SurveyAssociationReviews) {
  workbenchActive = true
  if (reviews === next) return
  reviews = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (!workbenchActive && (event.key === storageKey || event.key === null)) {
      reviews = readLegacySurveyAssociationReviews()
      for (const listener of listeners) listener()
    }
  })
}

export function useSurveyAssociationReviews() {
  return useSyncExternalStore(subscribe, () => reviews, () => empty)
}

export function withSurveyAssociationDecision(current: SurveyAssociationReviews, handle: string, survey: string, decision: SurveyAssociationDecision | null) {
  if (!surveyCandidateBuildingHandles(survey).includes(handle)) throw new Error("该轮廓不在这份普查表的关联候选中。")
  const key = surveyAssociationKey(handle, survey)
  const next = { ...current }
  if (decision) next[key] = decision
  else delete next[key]
  return next
}
