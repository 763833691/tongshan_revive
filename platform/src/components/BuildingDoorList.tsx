import { useState } from "react"
import { doorStatuses, type BuildingDoorInfo, type DoorFilter } from "@/lib/buildingDoorFilter"
import type { UnmatchedDoor } from "@/lib/doorReview"

export default function BuildingDoorList({ filter, results, unmatched, focus, focusCandidates, canFit, fit, showAll, onFilterChange }: {
  filter: DoorFilter
  results: BuildingDoorInfo[]
  unmatched?: { rows: UnmatchedDoor[]; total: number; withoutCandidates: number }
  focus: (id: string) => boolean
  focusCandidates: (ids: string[]) => number
  canFit: boolean
  fit: () => void
  showAll: () => void
  onFilterChange: (filter: DoorFilter) => void
}) {
  const [limit, setLimit] = useState(100)
  const total = unmatched?.rows.length ?? results.length
  const field = "w-full rounded-md border border-ink-600 bg-ink-850 px-2 py-1.5 text-paper"

  function change(next: DoorFilter) {
    setLimit(100)
    onFilterChange(next)
  }

  return <section aria-label="门牌筛选结果" className="min-h-0 flex-1 overflow-y-auto space-y-2 p-2 text-xs text-sand">
    <button type="button" onClick={() => { setLimit(100); showAll() }}
      className="w-full rounded border border-ink-600 px-2 py-2 text-left text-paper">
      查看全部有门牌的建筑
    </button>
    <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (canFit) fit() }}>
      <input type="search" aria-label="搜索门牌号" placeholder="输入门牌号，例如 D14" className={field}
        value={filter.query} disabled={filter.status === "missing"}
        onChange={event => change({ ...filter, query: event.target.value })} />
      <div className="flex gap-2">
        <select aria-label="门牌状态" className={field} value={filter.status} onChange={event => {
          const status = event.target.value as DoorFilter["status"]
          change({ query: status === "missing" ? "" : filter.query, status })
        }}>
          <option value="with-door">全部有门牌线索</option>
          <option value="unmatched">未对上</option>
          {(Object.keys(doorStatuses) as (keyof typeof doorStatuses)[]).map(status =>
            <option key={status} value={status}>{doorStatuses[status].label}</option>)}
        </select>
        <button type="submit" disabled={!canFit}
          className="shrink-0 rounded border border-ink-600 px-2 py-1.5 text-paper disabled:opacity-50">定位筛选结果</button>
      </div>
    </form>
    <p aria-live="polite" className="px-1 text-sand/75">{unmatched
      ? `${unmatched.total} 个未对上 · ${unmatched.total - unmatched.withoutCandidates} 个有候选 · ${unmatched.withoutCandidates} 个暂无轮廓`
      : `${total} 个匹配建筑轮廓`}</p>
    {unmatched && <label className="flex items-center gap-1.5 px-1 text-sand">
      <input type="checkbox" checked={!!filter.withoutCandidates}
        onChange={event => change({ ...filter, withoutCandidates:event.target.checked })} />
      只看暂无轮廓
    </label>}
    {unmatched?.rows.slice(0, limit).map(({ number, candidates }) => candidates.length ? (
      <button key={number} type="button" onClick={() => focusCandidates(candidates.map(({ building }) => building.properties.id))}
        className="w-full rounded border border-ink-700 px-2 py-2 text-left text-paper hover:bg-ink-850">
        <span>{number}</span>
        <span className="mt-1 block text-[11px]" style={{ color:doorStatuses.review.color }}>
          {candidates.length} 个候选 · 建筑 {candidates.map(({ building }) => building.properties.cad_code).join("、")}
        </span>
      </button>
    ) : (
      <div key={number} className="rounded border border-ink-700 px-2 py-2 text-paper">
        {number}<span className="ml-2 text-[11px] text-sand/75">暂无候选轮廓</span>
      </div>
    ))}
    {results.slice(0, limit).map(({ building: { properties: p }, primary, candidates, status }) => (
      <button key={p.id} type="button" onClick={() => focus(p.id)}
        className="w-full rounded border border-ink-700 px-2 py-2 text-left text-paper hover:bg-ink-850">
        <span>{primary || candidates.join(" / ") || `建筑 ${p.cad_code}`}</span>
        {primary && candidates.length > 0 && <span className="ml-2 text-sand/70">候选 {candidates.join(" / ")}</span>}
        <span className="mt-1 block text-[11px] text-sand/75">
          <span style={{ color: doorStatuses[status].color }}>{doorStatuses[status].label}</span>
          {status !== "missing" && ` · 建筑 ${p.cad_code}`}
          {p.unit !== null && ` · ${p.unit} 单元`}
        </span>
      </button>
    ))}
    {!total && <p className="px-1">{unmatched ? "没有符合条件的未对上门牌。" : "没有符合条件的建筑轮廓。"}</p>}
    {limit < total && <button type="button" className="rounded border border-ink-600 px-2 py-1.5"
      onClick={() => setLimit(limit + 100)}>显示更多（{limit} / {total}）</button>}
  </section>
}
