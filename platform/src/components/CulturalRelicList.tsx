import { useState } from "react"
import { ArrowUpRight, Maximize2, X } from "lucide-react"
import records from "@/data/cultural-relics.json"
import media from "@/data/cultural-relic-media.json"
import { culturalRelicBuildingLinks, culturalRelicFootprints } from "@/lib/currentBuildingReview"
import { culturalRelicLocations, culturalRelicLocationsByName } from "@/lib/culturalRelics"

const levels = ["国家级", "省级", "县级", "未定级", "总图另列"] as const
const officialNames = new Set(records.map(record => record.name))
const entries = [...records, ...culturalRelicLocations.filter(site => !officialNames.has(site.name)).map(site => ({
  name: site.name, level: "总图另列", drawingName: null, pdf: null,
}))]
const newParts = culturalRelicFootprints.flatMap(({ properties }) =>
  properties.heritage && !properties.heritage.reference ? [[properties.id, properties.heritage] as const] : [])
const parts = [...newParts, ...Object.entries(culturalRelicBuildingLinks)]
const pendingBuildings = new Set(["欧氏宗祠", "东宫"])
interface RelicImage {
  file: string
  label: string
  caption?: string
}
const drawingPreviews: Readonly<Record<string, readonly string[] | undefined>> = media.drawings
const relicImages: Readonly<Record<string, readonly RelicImage[] | undefined>> = media.images
const relicAssetUrl = (file: string) => `${import.meta.env.BASE_URL}data/cultural-relics/${file}`

function RelicPreview({ image, name }: { image: RelicImage; name: string }) {
  const url = relicAssetUrl("previews/" + encodeURIComponent(image.file))
  return <figure className="overflow-hidden rounded-md border border-ink-700 bg-ink-950">
    <a href={url} target="_blank" rel="noreferrer" aria-label={`放大查看 ${name} ${image.label}（新窗口）`}
      className="relative block cursor-zoom-in focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#8cd4b9]">
      <img src={url} alt={`${name} · ${image.label}`} loading="lazy" decoding="async"
        className="block max-h-[22rem] w-full object-contain" />
      <span aria-hidden="true" className="absolute bottom-2 right-2 rounded border border-ink-600 bg-ink-950/90 p-1 text-paper">
        <Maximize2 size={13} />
      </span>
    </a>
    <figcaption className="px-2 py-1.5 text-[11px] leading-4 text-sand">
      <span className="font-medium text-paper">{image.label}</span>
      {image.caption && <span className="mt-0.5 block text-sand/75">{image.caption}</span>}
    </figcaption>
  </figure>
}

export function CulturalRelicCard({ name, onClose }: { name: string; onClose: () => void }) {
  const record = entries.find(item => item.name === name)
  const site = culturalRelicLocationsByName.get(name)
  if (!record || !site) return null
  const pdf = record.pdf
  const drawings = pdf ? drawingPreviews[pdf] ?? [] : []
  const images = relicImages[name] ?? []

  return <aside aria-label="文物资料"
    className="absolute right-3 top-14 z-20 max-h-[calc(100%-8rem)] w-[min(24rem,55%)] overflow-y-auto overscroll-contain rounded-xl border border-ink-600 bg-ink-900/95 text-paper shadow-xl">
    <header className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-ink-700 bg-ink-900 px-3 py-2">
      <h2 className="font-serif2 text-sm">文物资料</h2>
      <button type="button" onClick={onClose} aria-label="关闭文物资料"
        className="rounded p-1 text-sand hover:bg-ink-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#8cd4b9]">
        <X size={16} aria-hidden="true" />
      </button>
    </header>
    <div className="space-y-2.5 px-3 py-3">
      <h3 className="font-serif2 text-base text-[#ffd486]">{name}</h3>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs leading-relaxed">
        <dt className="text-sand/65">保护级别</dt><dd>{record.level}</dd>
        <dt className="text-sand/65">定位依据</dt><dd>{site.location}</dd>
        <dt className="text-sand/65">来源</dt><dd className="break-words">{site.source}</dd>
      </dl>
      {pdf && <section aria-label="图纸预览" className="space-y-1.5 border-t border-ink-700 pt-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="font-serif2 text-sm">图纸预览</h4>
          <a href={relicAssetUrl(encodeURIComponent(pdf))} target="_blank" rel="noreferrer"
            aria-label={`打开 ${record.drawingName ?? name} 图纸原件 PDF（新窗口）`}
            className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] text-[#e0b25a] underline underline-offset-2">
            原 PDF <ArrowUpRight size={12} aria-hidden="true" />
          </a>
        </div>
        {drawings.map((file, index) => <RelicPreview key={file} name={name}
          image={{ file, label:`图纸第 ${index + 1} 页`, caption:record.drawingName ?? undefined }} />)}
      </section>}
      {images.length > 0 && <section aria-label="文物图像" className="space-y-1.5 border-t border-ink-700 pt-2">
        <h4 className="font-serif2 text-sm">文物图像</h4>
        {images.map(image => <RelicPreview key={image.file} name={name} image={image} />)}
      </section>}
      {!pdf && images.length === 0 && <p className="text-xs text-sand/75">暂无关联图纸或影像。</p>}
    </div>
  </aside>
}

export default function CulturalRelicList({ focus, focusSite }: { focus: (id: string) => boolean; focusSite: (name: string) => boolean }) {
  const [search, setSearch] = useState("")
  const [level, setLevel] = useState("")
  const [notice, setNotice] = useState("")
  const query = search.replace(/\s+/g, "")
  const visible = entries.filter(record =>
    (!level || record.level === level) &&
    [record.name, record.drawingName].some(value => value?.replace(/\s+/g, "").includes(query)))
  const drawingCount = visible.filter(record => record.pdf).length
  const locatedCount = visible.filter(record => culturalRelicLocationsByName.has(record.name)).length

  return (
    <section aria-label="不可移动文物名录" className="min-h-0 flex-1 overflow-y-auto p-2 text-xs text-sand">
      <h3 className="px-1 py-1.5 font-serif2 text-sm text-paper">不可移动文物名录</h3>
      <div className="my-2 flex flex-wrap gap-2">
        <input type="search" aria-label="搜索文物名称" placeholder="搜索文物或图纸名称" value={search}
          onChange={event => setSearch(event.target.value)}
          className="min-w-0 flex-1 rounded-md border border-ink-600 bg-ink-850 px-2 py-1.5 text-paper" />
        <select aria-label="文物保护级别" value={level} onChange={event => setLevel(event.target.value)}
          className="rounded-md border border-ink-600 bg-ink-850 px-2 py-1.5 text-paper">
          <option value="">全部级别</option>
          {levels.map(item => <option key={item}>{item}</option>)}
        </select>
      </div>
      <p aria-live="polite" className="mb-2 px-1 text-sand/75">{visible.length} / {entries.length} 处 · {locatedCount} 处可定位 · {drawingCount} 处有图纸</p>
      <table aria-label="不可移动文物清单" className="w-full border-collapse text-left">
        <thead className="sticky top-0 border-b border-ink-600 bg-ink-900 text-sand/75">
          <tr>
            <th scope="col" className="px-1 py-2 font-medium">文物名称</th>
            <th scope="col" className="whitespace-nowrap px-1 py-2 font-medium">级别</th>
            <th scope="col" className="whitespace-nowrap px-1 py-2 font-medium">图纸</th>
          </tr>
        </thead>
        <tbody>
          {visible.map(record => {
            const location = culturalRelicLocationsByName.get(record.name)
            const buildingParts = parts.filter(([, part]) => part.name === record.name)
            return (
            <tr key={record.name} className="border-b border-ink-700 align-top">
              <th scope="row" className="px-1 py-2 font-normal text-paper">
                {record.name}
                {record.drawingName && record.drawingName !== record.name && (
                  <span className="mt-1 block text-[11px] text-sand/70">图纸名 {record.drawingName}</span>
                )}
                <div className="mt-1">
                  {location ? <button type="button" aria-label={`定位${record.name}文物`}
                    className="mr-2 cursor-pointer text-[#e0b25a] underline underline-offset-2"
                    onClick={() => setNotice(focusSite(record.name) ? "" : "当前图层无法定位该文物。")}>
                    {location.location === "总图标注点" ? "定位总图标注" : "定位文物"}
                  </button> : <span className="text-sand/70">位置待核</span>}
                {buildingParts.map(([id, part]) => (
                  <button key={id} type="button"
                    aria-label={`定位${record.name}${part.part}`}
                    className="mr-2 mt-1 cursor-pointer text-[#e0b25a] underline underline-offset-2"
                    onClick={() => setNotice(focus(id) ? "" : "当前图层无法定位该轮廓。")}>
                    {part.part}
                  </button>
                ))}
                  {!buildingParts.length && pendingBuildings.has(record.name) && <span className="text-sand/70">建筑轮廓待核</span>}
                </div>
              </th>
              <td className="whitespace-nowrap px-1 py-2">{record.level}</td>
              <td className="whitespace-nowrap px-1 py-2">
                {record.pdf ? (
                  <a href={`${import.meta.env.BASE_URL}data/cultural-relics/${record.pdf}`} target="_blank" rel="noreferrer"
                    aria-label={`打开${record.name}图纸 PDF（新窗口）`} className="text-[#e0b25a] underline underline-offset-2">
                    PDF
                  </a>
                ) : <span className="text-sand/70">暂无</span>}
              </td>
            </tr>
            )
          })}
          {visible.length === 0 && <tr><td colSpan={3} className="px-1 py-3">没有符合条件的文物。</td></tr>}
        </tbody>
      </table>
      {notice && <p role="status" className="px-1 pt-2">{notice}</p>}
      <p className="px-1 pt-2 text-[11px] text-sand/70">来源 · 30 处不可移动文物名录、配套图纸及《铜陵文化遗产保护总图》</p>
    </section>
  )
}
