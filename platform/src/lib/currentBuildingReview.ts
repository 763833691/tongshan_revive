import relicFootprints from "@/data/cultural-relic-footprints.json"
import relicLinks from "@/data/cultural-relic-building-links.json"
import type { CurrentDataset, CurrentFeature, HeritageBuildingSource } from "./currentBuildings"
import type { DistrictEdits } from "./mergedBuildingDistricts"

export const CURRENT_BUILDING_REVIEW_PREFIX = "tongshan.current-buildings."
export const culturalRelicBuildingLinks: Record<string, HeritageBuildingSource> = relicLinks
export const culturalRelicFootprints: CurrentFeature[] = relicFootprints.map(({ geometry, properties }) => {
  if (geometry.type !== "Polygon") throw new Error(`文保轮廓格式无效：${properties.id}`)
  return {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: geometry.coordinates.map(ring => ring.map(([lon, lat]) => [lon, lat])) },
    properties,
  }
})

export function currentBuildingReviewKey(data: CurrentDataset) {
  return CURRENT_BUILDING_REVIEW_PREFIX + data.version
}

export function loadSavedDistrictEdits(data: CurrentDataset): DistrictEdits {
  try {
    return JSON.parse(localStorage.getItem(currentBuildingReviewKey(data)) ?? "null")?.districts ?? {}
  } catch {
    return {}
  }
}

let datasetRequest: Promise<CurrentDataset> | undefined

export function loadCurrentBuildingDataset(): Promise<CurrentDataset> {
  datasetRequest ??= (async () => {
    try {
      const response = await fetch(import.meta.env.BASE_URL + "data/cad-walls.geojson")
      if (!response.ok) throw new Error("无法读取现状建筑图层")
      const dataset: CurrentDataset = await response.json()
      if (!dataset.version || !dataset.features.length) throw new Error("现状建筑图层为空")
      const ids = new Set(dataset.features.map(feature => feature.properties.id))
      const linkedFeatures = dataset.features.map(feature => {
        const heritage = culturalRelicBuildingLinks[feature.properties.id]
        return heritage ? { ...feature, properties: { ...feature.properties, heritage } } : feature
      })
      return { ...dataset, features: [...linkedFeatures, ...culturalRelicFootprints.filter(feature => !ids.has(feature.properties.id))] }
    } catch (err) {
      datasetRequest = undefined
      throw err
    }
  })()
  return datasetRequest
}
