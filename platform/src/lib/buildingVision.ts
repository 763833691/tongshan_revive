import { z } from "zod"
import type { CurrentBuilding, DrawnOutline } from "./currentBuildings"
import type { MapPoint } from "./outlineDrawing"

const imageCoordinate = z.number().min(0).max(1000)
const imagePoint = z.tuple([imageCoordinate, imageCoordinate])
const suggestion = z.object({
  action: z.enum(["remove", "add", "redraw", "uncertain"]).catch("uncertain"),
  location: z.string().trim().min(1).max(180),
  evidence: z.string().trim().min(1).max(400),
  anchor: imagePoint.nullable().catch(null),
  target: z.preprocess(value => typeof value === "string" && /^\d{1,2}$/.test(value.trim())
    ? Number(value) : value, z.number().int().min(1).max(30).nullish().catch(null)),
  ring: z.array(imagePoint).min(3).max(16).nullish().catch(null),
})

export const buildingVisionResult = z.object({
  summary: z.string().trim().min(1).max(600),
  suggestions: z.array(z.unknown()).transform(items => items.slice(0,8).flatMap(item => {
    const parsed = suggestion.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })),
})

export type BuildingVisionResult = z.infer<typeof buildingVisionResult>
export type VisionSuggestion = BuildingVisionResult["suggestions"][number]
export interface BuildingVisionOverlay {
  id: number
  action: VisionSuggestion["action"]
  anchor: MapPoint
  rings: MapPoint[][]
}
export interface MapVisionSuggestion {
  id: number
  suggestion: VisionSuggestion
  overlay?: BuildingVisionOverlay
  target?: CurrentBuilding
  outline?: DrawnOutline
  reviewReason?: string
}
