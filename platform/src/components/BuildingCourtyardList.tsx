import { courtyardEvidence, type CourtyardEvidence } from "@/lib/courtyardGroups"
import type { CurrentBuilding } from "@/lib/currentBuildings"

export interface CourtyardResult {
  id: string
  evidence: CourtyardEvidence
  courtArea?: number
  buildings: CurrentBuilding[]
}

export default function BuildingCourtyardList({ query, onQueryChange, results, fit, focus }: {
  query: string
  onQueryChange: (query: string) => void
  results: CourtyardResult[]
  fit: () => void
  focus: (ids: string[]) => number
}) {
  return <section aria-label="院落归组结果" className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2 text-xs text-sand">
    <form className="flex gap-2" onSubmit={event => { event.preventDefault(); if (results.length) fit() }}>
      <input type="search" aria-label="搜索院落门牌" placeholder="搜索院落门牌，例如 D156"
        value={query} onChange={event => onQueryChange(event.target.value)}
        className="min-w-0 flex-1 rounded-md border border-ink-600 bg-ink-850 px-2 py-1.5 text-paper" />
      <button type="submit" disabled={!results.length}
        className="shrink-0 rounded border border-ink-600 px-2 py-1.5 text-paper disabled:opacity-50">定位筛选结果</button>
    </form>
    <p aria-live="polite" className="px-1 text-sand/75">{results.length} 组院落</p>
    {results.map(({ id, evidence, courtArea, buildings }) => (
      <button key={id} type="button" onClick={() => focus(buildings.map(({ properties }) => properties.id))}
        className="w-full rounded border border-ink-700 px-2 py-2 text-left hover:bg-ink-850">
        <span className="text-paper">{id} · {buildings.length} 个轮廓</span>
        <span className="mt-1 block" style={{ color: courtyardEvidence[evidence].color }}>
          {courtyardEvidence[evidence].label}{courtArea ? ` · 院内空地约 ${courtArea} ㎡` : ""}
        </span>
        <span className="mt-1 block text-sand/75">{buildings.map(({ properties }) => properties.cad_code).join(" / ")}</span>
      </button>
    ))}
    {!results.length && <p className="px-1 text-sand/75">没有匹配的院落组。</p>}
  </section>
}
