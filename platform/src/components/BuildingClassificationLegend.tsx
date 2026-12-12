import { useState } from "react"
import {
  buildingHeightLimitM,
  classificationUnassigned,
  describeHeightReview,
  classificationViewLabels,
  unlocatedClassifications,
  type ClassificationView,
  type summarizeClassifications,
} from "@/lib/buildingClassification"

const wholeNumber = new Intl.NumberFormat("zh-CN")
const percentage = new Intl.NumberFormat("zh-CN", { style:"percent", minimumFractionDigits:1, maximumFractionDigits:1 })

function share(count: number, total: number) {
  if (total === 0) return "—"
  const fraction = count / total
  return fraction > 0 && fraction < 0.0005 ? "<0.1%" : percentage.format(fraction)
}

export default function BuildingClassificationLegend({ view, unitFilter, statistics, selectedCategory, onCategoryChange }: {
  view: ClassificationView
  unitFilter: string
  statistics: Pick<ReturnType<typeof summarizeClassifications>, "entries" | "total" | "recorded">
  selectedCategory: string | null
  onCategoryChange: (category: string | null) => void
}) {
  const [basis, setBasis] = useState<"all" | "recorded">("all")
  const { entries, total, recorded } = statistics
  const denominator = basis === "recorded" ? recorded : total
  const unlocated = unlocatedClassifications.filter(row => unitFilter === "all" || String(row.unit) === unitFilter)
  const title = classificationViewLabels[view] + "图例"
  const selected = entries.find(entry => entry.label === selectedCategory)

  return <section aria-label={title} className="space-y-1.5 rounded-md border border-ink-700 bg-ink-850 px-2.5 py-2">
    <h3 className="text-xs font-medium text-paper">{title}</h3>
    <p aria-live="polite" className="text-[11px] tabular-nums leading-4 text-sand">
      {selected ? "筛选前轮廓 " : "当前轮廓 "}<strong className="font-medium text-paper">{wholeNumber.format(total)}</strong> ·
      已录入 <strong className="font-medium text-paper">{wholeNumber.format(recorded)}</strong>（{share(recorded,total)}）
    </p>
    {selected && <div className="flex items-start justify-between gap-2 rounded border border-[#537e6d] bg-[#244037] px-2 py-1 text-[11px] leading-4 text-paper">
      <span aria-live="polite">{selected.label} · {wholeNumber.format(selected.count)} 个轮廓</span>
      <button type="button" className="shrink-0 underline underline-offset-2 hover:text-white"
        onClick={() => onCategoryChange(null)}>清除筛选</button>
    </div>}
    <label className="flex items-center justify-between gap-2 text-[11px] text-sand">
      <span>占比基数</span>
      <select value={basis} onChange={e => setBasis(e.target.value === "recorded" ? "recorded" : "all")}
        className="rounded border border-ink-600 bg-ink-900 px-1.5 py-0.5 text-[11px] text-paper">
        <option value="all">当前全部轮廓</option>
        <option value="recorded">当前已录入轮廓</option>
      </select>
    </label>
    {view === "action" && <p className="text-[11px] leading-4 text-sand/85">
      降层按超过 {buildingHeightLimitM} 米初筛，估高项待实测复核。
    </p>}
    <div className="max-h-[36vh] overflow-y-auto">
      <table aria-label={classificationViewLabels[view] + "统计"} className="w-full text-[11px] leading-4 text-sand">
        <thead className="sticky top-0 z-10 bg-ink-850 text-sand/75">
          <tr className="border-b border-ink-700">
            <th scope="col" className="py-0.5 text-left font-medium">类别</th>
            <th scope="col" className="py-0.5 pl-2 text-right font-medium">数量</th>
            <th scope="col" className="py-0.5 pl-2 text-right font-medium">占比</th>
          </tr>
        </thead>
        <tbody>
          {entries.map(({ label,color,count }) => <tr key={label}
            className={`relative border-b border-ink-700/60 hover:bg-[#263b30] ${selectedCategory === label ? "bg-[#244037] text-paper" : ""}`}>
            <th scope="row" className="py-0.5 text-left font-normal">
              <button type="button" aria-pressed={selectedCategory === label}
                onClick={() => onCategoryChange(selectedCategory === label ? null : label)}
                className="flex cursor-pointer items-start gap-1.5 text-left after:absolute after:inset-0 after:content-['']">
                <span aria-hidden="true" className="mt-1 h-2 w-2 shrink-0 rounded-sm" style={{ backgroundColor:color }} />
                <span>{label}</span>
              </button>
            </th>
            <td className="whitespace-nowrap py-0.5 pl-2 text-right tabular-nums">{wholeNumber.format(count)}</td>
            <td className="whitespace-nowrap py-0.5 pl-2 text-right tabular-nums">
              {basis === "recorded" && label === classificationUnassigned.label ? "—" : share(count,denominator)}
            </td>
          </tr>)}
        </tbody>
      </table>
    </div>
    <p className="flex items-center gap-1.5 text-[11px] leading-4 text-sand">
      <span aria-hidden="true" className="h-2 w-2 rounded-sm bg-[#ffc954]" />已选轮廓
    </p>
    {unlocated.length > 0 && <details key={view+"-"+unitFilter} className="border-t border-ink-700 pt-1.5 text-[11px] text-sand/85">
      <summary className="cursor-pointer">待定位档案（{unlocated.length} 条，不计入占比）</summary>
      <ul className="mt-1 max-h-28 space-y-1 overflow-y-auto">
        {unlocated.map((row,index) => <li key={row.unit+"-"+row.door+"-"+index} className="leading-4">
          <span className="font-medium text-paper">{String(row.unit).padStart(2,"0")} 单元 · {row.door}</span>
          <span className="block">{row.name} · {row[view]}</span>
          {view === "action" && row.heightReview && <span className="block text-[#e0b25a]">{describeHeightReview(row.heightReview)}</span>}
        </li>)}
      </ul>
    </details>}
  </section>
}

