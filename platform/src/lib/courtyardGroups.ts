import data from "@/data/building-courtyard-groups.json"

export type CourtyardEvidence = "survey" | "enclosure" | "annotation"
export interface CourtyardGroup {
  members: string[]
  evidence: CourtyardEvidence
  courtArea?: number
}

export const courtyardGroups = data as Record<string, CourtyardGroup | undefined>
export const courtyardEvidence = {
  survey: { label: "定位图支持", color: "#45e6bc" },
  enclosure: { label: "院落围合待核", color: "#c6a6ff" },
  annotation: { label: "CAD 圈注待核", color: "#f4c16e" },
} satisfies Record<CourtyardEvidence, { label: string; color: string }>
