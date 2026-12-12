import records from "@/data/historic-building-archives.json"

export const historicArchives = records
export type HistoricArchive = (typeof historicArchives)[number]
const byHandle = new Map<string, HistoricArchive[]>()
for (const record of historicArchives) {
  for (const { handle } of record.targets) {
    const matches = byHandle.get(handle) ?? []
    matches.push(record)
    byHandle.set(handle, matches)
  }
}

export function historicArchivesFor(handles: string[]) {
  return [...new Set(handles.flatMap(handle => byHandle.get(handle) ?? []))]
}

export function hasHistoricArchive(handles: string[]) {
  return handles.some(handle => byHandle.has(handle))
}
