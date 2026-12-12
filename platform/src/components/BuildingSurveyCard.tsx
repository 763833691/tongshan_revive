import { useState } from "react"
import records from "@/data/building-survey-records.json"
import { doorPair, doorSearchKey, hasOutsideSurveyDoor, hasRegisteredOutsidePlan, surveyAssociationStatus, surveyBuildingHandles, surveyCandidateBuildingHandles, surveyMatchLabel, surveyOutlineCount, surveysForBuilding, type SurveyAssociationDecision, type SurveyAssociationReviews } from "@/lib/surveys"
import { buildingDoorInfo, doorStatuses } from "@/lib/buildingDoorFilter"
import { classificationsFor, describeHeightReview } from "@/lib/buildingClassification"
import type { BuildingDetailsSelection } from "@/lib/currentBuildings"
import { useSurveyAssociationReviews } from "@/lib/surveyAssociationReview"
import { historicArchivesFor } from "@/lib/historicArchives"
import { HistoricArchiveDetails } from "./HistoricArchiveList"

interface SurveyRecord {
  source: string
  fields: Record<string, string | undefined>
  linkedOutlines: number
  reportedId?: string
  photo?: string
  plan?: string
  subject?: string
}

const surveys: Record<string, SurveyRecord> = records
const surveyEntries = Object.entries(surveys).sort(([a], [b]) => a.localeCompare(b, "zh", { numeric: true }))
const summaryFields = ["建设年代", "现状用途", "建筑层数", "建筑结构", "屋顶", "院落组成"]
const detailFields = ["建筑风貌", "所属片区", "建筑面积", "占地面积", "建筑高度", "建筑面宽", "建筑材料", "建筑色彩", "形制", "结构", "使用状况"]
const labels: Record<string, string> = { 形制: "形制状况", 结构: "结构状况", 建筑面积: "普查建筑面积", 占地面积: "普查占地面积" }
const imageLabels = { photo: "现场照片", plan: "平面定位图", subject: "建筑主体对象图" } as const
const imageViews = ["photo", "plan", "subject"] as const

function Fields({ names, values }: { names: string[]; values: SurveyRecord["fields"] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs leading-relaxed">
      {names.map(name => (
        <div key={name} className="contents">
          <dt className="text-sand/65">{labels[name] ?? name}</dt>
          <dd className="text-paper break-words">{values[name] ? values[name] + (name === "建筑层数" ? " 层" : "") : "未填写"}</dd>
        </div>
      ))}
    </dl>
  )
}

function SurveyDetails({ record, id }: { record: SurveyRecord; id: string }) {
  const [view, setView] = useState<keyof typeof imageLabels>(imageViews.find(item => record[item]) ?? "photo")
  const image = record[view]
  const caption = imageLabels[view]
  const url = image && `${import.meta.env.BASE_URL}data/survey-images/${encodeURIComponent(image)}`
  return (
    <>
      {url && (
        <div className="space-y-1.5">
          <div role="group" aria-label="普查图像" className="flex gap-3">
            {imageViews.filter(item => record[item]).map(item => (
              <button key={item} type="button" aria-pressed={view === item} onClick={() => setView(item)}
                className={`border-b pb-0.5 text-[11px] cursor-pointer ${view === item ? "text-paper border-[#e0b25a]" : "text-sand/60 border-transparent"}`}>
                {imageLabels[item]}
              </button>
            ))}
          </div>
          <a href={url} target="_blank" rel="noreferrer" aria-label={`放大查看 ${id} ${caption}（新窗口）`} className="block rounded-md overflow-hidden bg-ink-950">
            <img src={url} alt={`${id} 普查表中的${caption}`} className="w-full h-32 object-contain" />
          </a>
        </div>
      )}
      <Fields names={summaryFields} values={record.fields} />
      {record.reportedId && <p className="text-[11px] text-[#e0b25a]">文件名编号 {id}，表内填写 {record.reportedId}，需核对原件和位置。</p>}
      <details className="border-t border-ink-700 pt-2 text-xs">
        <summary className="cursor-pointer text-sand">更多普查信息</summary>
        <div className="pt-2.5 space-y-2.5">
          <Fields names={record.fields["权属"] ? [...detailFields, "权属"] : detailFields} values={record.fields} />
          {record.fields["保护价值"] && <div><p className="text-sand/65 mb-1">保护价值</p><p className="text-paper leading-relaxed">{record.fields["保护价值"]}</p></div>}
        </div>
      </details>
      <p className="text-[10px] text-sand/55">来源 · {record.source}</p>
    </>
  )
}

export function BuildingSurveyList({ focus, clearSelection, overviewCount, focusOverview, buildingName, reviews, onReview }: {
  focus: (handles: readonly string[]) => number
  clearSelection: () => void
  overviewCount: number
  focusOverview: () => void
  buildingName: (handle: string) => string
  reviews: SurveyAssociationReviews
  onReview: (handle: string, id: string, decision: SurveyAssociationDecision | null) => SurveyAssociationReviews
}) {
  const [search, setSearch] = useState("")
  const [pendingOnly, setPendingOnly] = useState(false)
  const [outsideOnly, setOutsideOnly] = useState(false)
  const [opened, setOpened] = useState<string | null>(null)
  const [notice, setNotice] = useState("")
  const query = doorSearchKey(search)
  const matches = surveyEntries.filter(([id, record]) =>
    (!pendingOnly || !surveyBuildingHandles(id, reviews).length) &&
    (!outsideOnly || hasOutsideSurveyDoor(id)) &&
    [id, record.source, record.reportedId].some(value => value && doorSearchKey(value).includes(query)))

  function locate(handles: readonly string[], candidates = false) {
    const count = focus(handles)
    if (!count) clearSelection()
    setNotice(count ? `已在地图高亮 ${count} 个${candidates ? "待核候选" : "关联轮廓"}。` :
      handles.length ? "这些建筑在当前图层不可定位。" : "这份普查表暂未关联地图位置。")
  }

  function review(handle: string, id: string, decision: SurveyAssociationDecision | null) {
    try {
      const next = onReview(handle, id, decision)
      const remaining = surveyBuildingHandles(id, next)
      const targets = remaining.length ? remaining : surveyCandidateBuildingHandles(id).filter(candidate =>
        surveyAssociationStatus(candidate, id, next) !== "rejected")
      if (!focus(targets)) clearSelection()
      setNotice(decision === "confirmed" ? "已确认此关联，核对结果已保存到本机。" :
        decision === "rejected" ? "已否定此关联，核对结果已保存到本机。" : "已恢复自动判定。")
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法保存核对结果。")
    }
  }

  return <section aria-label="建筑普查表目录" className="min-h-0 flex-1 overflow-y-auto space-y-2 p-2 text-xs text-sand">
    <button type="button" disabled={!overviewCount}
      onClick={() => { setOpened(null); setNotice(""); focusOverview() }}
      className="w-full rounded border border-ink-600 px-2 py-2 text-left text-paper disabled:opacity-50">
      查看全部关联建筑 · {overviewCount} 个
    </button>
    <input type="search" aria-label="搜索建筑普查表" placeholder="普查编号或建筑名称" value={search}
      onChange={event => { setSearch(event.target.value); setOpened(null); setNotice("") }}
      className="w-full rounded-md border border-ink-600 bg-ink-850 px-2 py-1.5 text-paper" />
    <div className="flex items-center justify-between">
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <label><input type="checkbox" checked={pendingOnly} onChange={event => setPendingOnly(event.target.checked)} /> 只看未关联</label>
        <label><input type="checkbox" checked={outsideOnly} onChange={event => setOutsideOnly(event.target.checked)} /> 轮廓外门牌</label>
      </div>
      <span>{matches.length} / {surveyEntries.length} 份</span>
    </div>
    {matches.length === 0 && <p>没有符合条件的普查表。</p>}
    {matches.map(([id, record]) => {
      const candidates = surveyCandidateBuildingHandles(id)
      const handles = surveyBuildingHandles(id, reviews)
      const targets = handles.length ? handles : candidates.filter(handle => surveyAssociationStatus(handle, id, reviews) !== "rejected")
      const candidateOnly = !handles.length && targets.length > 0
      const states = handles.map(handle => surveyAssociationStatus(handle, id, reviews))
      const verified = states.length > 0 && !states.includes("review")
      const status = record.reportedId ? "编号待核" : record.fields["权属"] === "拆除" ? "原表标注拆除" :
        verified ? (states.includes("confirmed") ? "已确认关联" : "定位图匹配") :
        handles.length ? "关联待核" : candidateOnly ? "轮廓外候选待核" :
        candidates.length ? "关联已否定" : hasOutsideSurveyDoor(id) ? "轮廓外未定位" : "未关联"
      return <div key={id} className="rounded border border-ink-700">
        <button type="button" aria-expanded={opened === id} className="w-full px-2 py-2 text-left text-paper"
          onClick={() => {
            if (opened === id) {
              setOpened(null)
              setNotice("")
            } else {
              setOpened(id)
              locate(targets, candidateOnly)
            }
          }}>
          {id} <span className={verified ? "text-[#83cfac]" : "text-[#e0b25a]"}>· {status}</span>
        </button>
        {opened === id && <div className="space-y-2 border-t border-ink-700 p-2">
          {targets.length > 0 && <button type="button" className="rounded border border-ink-600 px-2 py-1"
            onClick={() => locate(targets, candidateOnly)}>{candidateOnly ? "定位待核候选" : "定位关联建筑"}</button>}
          {hasOutsideSurveyDoor(id) && !handles.length && hasRegisteredOutsidePlan(id) && <p className="text-sand/75">
            定位图已配准，红框与现有建筑轮廓的重叠未达到自动关联条件。
          </p>}
          {hasOutsideSurveyDoor(id) && !candidates.length && <p className="text-sand/75">新版 CAD 有同号门牌，标注点在建筑轮廓外，暂缺可核对的候选。</p>}
          {notice && <p role="status">{notice}</p>}
          {candidates.length > 0 && <section aria-label="关联核对" className="space-y-2 border-t border-ink-700 pt-2">
            <h4 className="font-medium text-paper">关联核对</h4>
            {candidates.map(handle => {
              const state = surveyAssociationStatus(handle, id, reviews)
              const name = buildingName(handle)
              const decided = state === "confirmed" || state === "rejected"
              return <div key={handle} className="space-y-1">
                <p className="text-sand/80">{name} · {surveyMatchLabel(handle, id, reviews)}</p>
                <div className="flex flex-wrap gap-1">
                  {state !== "rejected" && candidates.length > 1 && <button type="button"
                    aria-label={`定位 ${name}`} className="rounded border border-ink-600 px-2 py-1"
                    onClick={() => locate([handle])}>定位</button>}
                  {state === "review" && <>
                    <button type="button" aria-label={`确认关联 ${name}`} className="rounded border border-ink-600 px-2 py-1 text-[#83cfac]"
                      onClick={() => review(handle, id, "confirmed")}>确认关联</button>
                    <button type="button" aria-label={`否定关联 ${name}`} className="rounded border border-ink-600 px-2 py-1 text-red-300"
                      onClick={() => review(handle, id, "rejected")}>否定关联</button>
                  </>}
                  {decided && <button type="button" aria-label={`恢复待核 ${name}`} className="rounded border border-ink-600 px-2 py-1"
                    onClick={() => review(handle, id, null)}>恢复待核</button>}
                </div>
              </div>
            })}
          </section>}
          <SurveyDetails record={record} id={id} />
        </div>}
      </div>
    })}
  </section>
}

export default function BuildingSurveyCard({ selection: {building, group} }: { selection: BuildingDetailsSelection }) {
  const reviews = useSurveyAssociationReviews()
  const p = building.properties
  const members = group ?? [building]
  const handles = [...new Set(members.flatMap(({ properties }) => properties.cad_handles))]
  const door = buildingDoorInfo(building)
  const doorCandidates = group ?
    [...new Set(members.flatMap(member => buildingDoorInfo(member).candidates))] : door.candidates
  const area = members.reduce((sum, { properties }) => sum + properties.area_m2, 0)
  const unit = p.group_unit ?? p.unit
  const ids = [...new Set(handles.flatMap(handle => surveysForBuilding(handle, reviews)))]
  const archives = historicArchivesFor(handles)
  const classifications = classificationsFor(handles)
  const [selection, setId] = useState(ids[0])
  const id = ids.includes(selection) ? selection : ids[0]
  const [expanded, setExpanded] = useState(true)
  const record = surveys[id]
  const sources = handles.filter(handle => surveysForBuilding(handle, reviews).includes(id))
  const source = sources.find(handle => surveyAssociationStatus(handle, id, reviews) === "confirmed") ??
    sources.find(handle => doorPair(handle)?.survey === id) ?? sources[0]
  const match = source ? surveyMatchLabel(source, id, reviews) : ""
  const count = surveyOutlineCount(id, reviews)
  return (
    <aside aria-label="建筑资料" data-building-survey
      className="absolute top-14 right-3 w-[min(17rem,46%)] max-h-[calc(100%-10rem)] overflow-y-auto overscroll-contain rounded-xl border border-ink-600 bg-ink-900/95 text-paper shadow-xl">
      <button type="button" aria-expanded={expanded} aria-label={expanded ? "收起建筑资料" : "展开建筑资料"} onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between gap-2 px-3 py-2.5 cursor-pointer text-left">
        <span className="font-serif2 text-sm">建筑资料</span>
        <span className="ml-auto text-[11px] text-sand/70">{group ? `${group.length} 个轮廓` : `建筑 ${p.cad_code}`}</span>
        <span aria-hidden className="text-sand/70">{expanded ? "−" : "+"}</span>
      </button>
      {expanded && (
        <div className="px-3 py-3 border-t border-ink-700 space-y-3">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            {door.primary && <>
              <dt className="text-sand/65">{group ? "组门牌" : "门牌"}</dt>
              <dd>{door.primary} {!group && <span style={{ color: doorStatuses.paired.color }}>{doorStatuses.paired.label}</span>}</dd>
            </>}
            {doorCandidates.length > 0 && <>
              <dt className="text-sand/65">{group ? "来源门牌线索" : "门牌候选"}</dt>
              <dd className="break-words" style={{ color: doorStatuses.review.color }}>{doorCandidates.join("、")}</dd>
            </>}
            {group && <>
              <dt className="text-sand/65">建筑编号</dt>
              <dd className="break-words">{group.map(({ properties }) => properties.cad_code).join("、")}</dd>
            </>}
            <dt className="text-sand/65">所在单元</dt>
            <dd>{unit === null ? "未分区" : `${String(unit).padStart(2,"0")} 单元`}</dd>
            <dt className="text-sand/65">轮廓面积</dt>
            <dd>{area.toLocaleString("zh-CN",{ maximumFractionDigits:1 })} ㎡</dd>
          </dl>
          <section aria-label="建筑分类与更新手段" className="space-y-2 border-t border-ink-700 pt-2.5">
            <h3 className="font-serif2 text-sm text-paper">建筑分类与更新手段</h3>
            {classifications.length ? classifications.map((item, index) => <div key={index} className="space-y-1 text-xs">
              {classifications.length > 1 && <p className="font-medium text-sand">{item.door}</p>}
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                <dt className="text-sand/65">建筑类型</dt><dd>{item.type}</dd>
                <dt className="text-sand/65">更新手段</dt><dd>{item.action}</dd>
              </dl>
              <p className="text-[11px] text-sand/75">初分 · {item.confidence}</p>
              {item.heightReview && <p className="text-[11px] leading-relaxed text-[#e0b25a]">{describeHeightReview(item.heightReview)}</p>}
            </div>) : <p className="text-xs text-sand/75">当前轮廓暂无分类记录。</p>}
          </section>
          {record ? (
            <>
              <div className="flex items-center justify-between gap-1">
                {ids.length > 1 ? (
                  <label className="flex items-center gap-1.5 text-xs text-sand/75">普查编号
                    <select value={id} onChange={e => setId(e.target.value)} className="bg-ink-850 border border-ink-600 rounded px-1 py-0.5 text-paper">
                      {ids.map(v => <option key={v}>{v}</option>)}
                    </select>
                  </label>
                ) : <span className="text-xs text-sand/75">普查编号 <strong className="ml-1 text-paper">{id}</strong></span>}
                <span className={`text-[10px] ${source && surveyAssociationStatus(source, id, reviews) !== "review" ? "text-[#83cfac]" : "text-[#e0b25a]"}`}>
                  {match}
                </span>
              </div>
              {ids.length > 1 && <p className="text-[11px] leading-relaxed text-[#e0b25a]">{group ? "整组" : "此轮廓"}涉及 {ids.length} 份普查表，可切换编号核对。</p>}
              {ids.length === 1 && match.startsWith("定位图部分重叠") && <p className="text-[11px] text-[#e0b25a]">请核对普查定位图中标红的范围。</p>}
              {count > 1 && <p className="text-[11px] leading-relaxed text-sand/70">本表关联 {count} 个建筑轮廓，面积按整份普查表记录。</p>}
              <SurveyDetails key={id} record={record} id={id} />
            </>
            ) : !archives.length && <p className="text-xs leading-relaxed text-sand/75">暂无关联的普查表或历史档案。</p>}
          {archives.length > 0 && <section aria-label="2022 年历史建筑档案" className={record ? "border-t border-ink-700 pt-3" : ""}>
            <h3 className="mb-2 font-serif2 text-sm text-paper">2022 年历史建筑档案</h3>
            {archives.map(archive => <details key={archive.id} open={archives.length === 1}
              className="mb-2 rounded border border-ink-700 p-2">
              <summary className="mb-1 cursor-pointer text-xs text-sand">{archive.id} · {archive.address}</summary>
              <HistoricArchiveDetails record={archive} />
            </details>)}
          </section>}
        </div>
      )}
    </aside>
  )
}
