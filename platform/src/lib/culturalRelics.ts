import data from "@/data/cultural-relic-locations.json"

export type CulturalRelicLocation = (typeof data)[number]
export const culturalRelicLocations = data
export const culturalRelicLocationsByName = new Map(data.map(record => [record.name, record]))
