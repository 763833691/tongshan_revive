import data from "@/data/building-classifications.json"
import type { CurrentBuilding } from "@/lib/currentBuildings"

interface BuildingHeightReview {
  heightM: number
  source: string
  originalAction: string
  heritageReview: boolean
}

export const buildingHeightLimitM = 15

export interface BuildingClassification {
  unit: number
  door: string
  name: string
  type: string
  action: string
  confidence: string
  heightReview?: BuildingHeightReview
}

export const classificationViewLabels = { type: "建筑类型", action: "更新手段" } as const
export type ClassificationView = keyof typeof classificationViewLabels

export const classificationColors: Record<ClassificationView, Readonly<Record<string, string>>> = {
  type: {
    "文保": "#a96bd3",
    "历史建筑": "#e34350",
    "传统风貌建筑（古厝）": "#76ba49",
    "中西结合风貌建筑": "#538cef",
    "风貌较好现代建筑": "#f5a528",
    "风貌一般现代建筑": "#fff000",
    "风貌较差现代建筑": "#b1b7bb",
    "待核实": "#f2f2f2",
  },
  action: {
    "文物保护": "#a96bd3",
    "历史建筑保护修缮": "#d32850",
    "传统建筑保护修缮（风貌改善）": "#76ba49",
    "节点改造": "#c4e3af",
    "降层": "#ff735b",
    "控制体量": "#ffb629",
    "待复核": "#f2f2f2",
  },
}

export const classificationUnassigned = { label:"未录入", color:"#768391" }
const classificationMixed = { label:"合并轮廓待复核", color:"#f48cca" }
const recordsByHandle: Readonly<Record<string, BuildingClassification | undefined>> = data.byHandle
export const unlocatedClassifications: readonly BuildingClassification[] = data.unlocated

export function describeHeightReview(review: BuildingHeightReview) {
  const height = review.source === "model" ? `模型估高约 ${review.heightM.toFixed(1)} 米` : `档案高度 ${review.heightM} 米`
  const status = review.heritageReview
    ? "超高需保护专项复核，保留原保护修缮手段。"
    : "列入降层初筛，实测复核后确定。"
  const prior = !review.heritageReview && review.originalAction !== "待复核" && review.originalAction !== "降层"
    ? `原建议「${review.originalAction}」保留供复核。` : ""
  return `${height}，超过 ${buildingHeightLimitM} 米限高。${status}${prior}`
}

export function classificationsFor(handles: readonly string[]) {
  return handles.flatMap(handle => {
    const record = recordsByHandle[handle.toUpperCase()]
    return record ? [record] : []
  })
}

function classificationLabel(handles: readonly string[], view: ClassificationView) {
  const records = classificationsFor(handles)
  if (!records.length) return classificationUnassigned.label
  const label = records[0][view]
  return records.length === handles.length && records.every(record => record[view] === label)
    ? label
    : classificationMixed.label
}

export function summarizeClassifications(buildings: readonly CurrentBuilding[], view: ClassificationView) {
  const palette = {
    ...classificationColors[view],
    [classificationMixed.label]:classificationMixed.color,
    [classificationUnassigned.label]:classificationUnassigned.color,
  }
  const counts = new Map<string, number>()
  const highlights = new Map<string, string>()
  const labelsByBuilding = new Map<string, string>()
  let total = 0
  for (const { properties } of buildings) {
    if (properties.status === "excluded") continue
    const label = classificationLabel(properties.cad_handles, view)
    labelsByBuilding.set(properties.id, label)
    counts.set(label, (counts.get(label) ?? 0) + 1)
    if (label !== classificationUnassigned.label) highlights.set(properties.id, palette[label])
    total++
  }
  const entries = Object.entries(palette).map(([label,color]) => ({ label,color,count:counts.get(label) ?? 0 }))
  return { entries, highlights, labelsByBuilding, total, recorded:highlights.size }
}
