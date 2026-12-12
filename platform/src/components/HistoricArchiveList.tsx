import { useState } from "react"
import { historicArchives, type HistoricArchive } from "@/lib/historicArchives"

export function HistoricArchiveDetails({ record }: { record: HistoricArchive }) {
  const url = import.meta.env.BASE_URL + `data/historic-archives/${record.id}.pdf`
  return <div className="space-y-2 text-xs leading-relaxed">
    <p className="text-paper">{record.title}</p>
    <p className="text-sand/75">
      档案 {record.id} · {record.status}{record.codes.length > 0 && ` · ${record.codes.join("、")}`}
    </p>
    {record.surveyIds.length > 0 && (
      <p className={record.surveyAligned ? "text-[#83cfac]" : "text-[#e0b25a]"}>
        {record.surveyAligned ? "与已有普查对应" : "与已有普查同号，位置待核"} · {record.surveyIds.join("、")}
      </p>
    )}
    {!record.targets.length && <p className="text-[#e0b25a]">{record.note}</p>}
    <dl className="space-y-1">
      {Object.entries(record.fields).filter(([, value]) => value).map(([label, value]) => (
        <div key={label}><dt className="inline text-sand/65">{label} · </dt><dd className="inline text-paper">{value}</dd></div>
      ))}
    </dl>
    <a href={url} target="_blank" rel="noreferrer" className="inline-block text-[#e0b25a] underline underline-offset-2">
      打开档案 {record.id} PDF（测绘图与照片）
    </a>
    <p className="text-[10px] text-sand/55">西建大历史建筑建档资料 · 2022 年 · 原 PDF 第 {record.page} 页起</p>
  </div>
}

export default function HistoricArchiveList({ focus, clearSelection }: {
  focus: (handle: string) => boolean
  clearSelection: () => void
}) {
  const [search, setSearch] = useState("")
  const [pendingOnly, setPendingOnly] = useState(false)
  const [opened, setOpened] = useState<string | null>(null)
  const [notice, setNotice] = useState("")
  const query = search.replace(/\s+/g,"").toUpperCase()
  const matches = historicArchives.filter(record => (!pendingOnly || !record.targets.length) &&
    [record.id, record.title, record.address, ...record.codes,
      ...[...record.targets, ...record.candidates].map(target => target.building)]
      .some(value => value.replace(/\s+/g,"").toUpperCase().includes(query)))

  function toggleRecord(record: HistoricArchive) {
    setNotice("")
    if (opened === record.id) {
      setOpened(null)
      return
    }
    setOpened(record.id)
    if (record.targets.some(target => focus(target.handle))) return
    clearSelection()
    if (record.targets.length) setNotice("关联建筑当前不可定位，请检查现状图层。")
  }

  return <section aria-label="历史建筑档案" className="min-h-0 flex-1 overflow-y-auto space-y-2 p-2 text-xs text-sand">
    <input type="search" aria-label="搜索历史建筑档案" placeholder="档案号、街巷、门牌或建筑名称" value={search}
      onChange={e => { setSearch(e.target.value); setNotice("") }}
      className="w-full rounded-md border border-ink-600 bg-ink-850 px-2 py-1.5 text-paper" />
    <div className="flex items-center justify-between">
      <label><input type="checkbox" checked={pendingOnly} onChange={e => setPendingOnly(e.target.checked)} /> 只看待核</label>
      <span>{matches.length} / {historicArchives.length} 条</span>
    </div>
    {matches.map(record => <div key={record.id} className={`rounded border ${opened === record.id ? "border-ink-600 bg-ink-850" : "border-ink-700"}`}>
      <button type="button" aria-expanded={opened === record.id} onClick={() => toggleRecord(record)}
        className="w-full px-2 py-2 text-left text-paper">
        {record.id} · {record.title} <span className={record.targets.length ? "text-[#83cfac]" : "text-[#e0b25a]"}>· {record.status}</span>
      </button>
      {opened === record.id && <div className="space-y-2 border-t border-ink-700 p-2">
        <HistoricArchiveDetails record={record} />
        {notice && <p role="alert" className="text-[#e0b25a]">{notice}</p>}
        {!record.targets.length && <p className="text-sand/75">
          {record.candidates.length ? "点击候选建筑，在地图上核对位置。" : "该档案暂无可定位的 CAD 轮廓。"}
        </p>}
        {[...record.targets.map(value => ({ ...value, confirmed: true })),
          ...record.candidates.map(value => ({ ...value, confirmed: false }))].map(target => (
          <button key={target.handle} type="button" className="mr-1 rounded border border-ink-600 px-2 py-1"
            onClick={() => setNotice(focus(target.handle) ? "" : `建筑 ${target.building} 当前不可定位，请检查现状图层。`)}>
            {target.confirmed ? "定位建筑" : "查看候选"} {target.building}
          </button>
        ))}
      </div>}
    </div>)}
  </section>
}
