import { useCallback, useEffect, useRef, useState } from "react"
import type { PlatformController } from "@/cesium/PlatformController"
import { buildingVisionResult, type MapVisionSuggestion } from "@/lib/buildingVision"
import type { CurrentBuilding } from "@/lib/currentBuildings"

const labels = { remove: "疑似多画", add: "疑似漏画", redraw: "疑似画偏", uncertain: "待核" }

export default function BuildingVisionReview({ controller, buildings, buttonClass, enabled, open, onOpenChange, onConfirm }: {
  controller: PlatformController | null
  buildings: CurrentBuilding[]
  buttonClass: string
  enabled: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (suggestion: MapVisionSuggestion) => boolean
}) {
  const request = useRef<AbortController | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState("")
  const [review, setReview] = useState<MapVisionSuggestion[] | null>(null)
  const [active, setActive] = useState<number | null>(null)
  const selected = review?.find(item => item.id === active)
  const select = useCallback((id: number | null) => {
    if (id !== null) onOpenChange(true)
    setActive(id)
  }, [onOpenChange])
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    if (!controller) return
    const overlays = enabled ? review?.flatMap(item => item.overlay ?? []) ?? [] : []
    controller.showBuildingVision(overlays,active,select)
    return () => controller.showBuildingVision([],null)
  }, [controller, enabled, review, active, select])

  const dismiss = useCallback((id: number) => {
    setReview(old => old?.filter(item => item.id !== id) ?? null)
    setActive(null)
  }, [])
  useEffect(() => {
    if (!enabled || active === null) return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
          (event.key !== "Delete" && event.key !== "Backspace")) return
      const target = event.target
      if (target instanceof HTMLElement &&
          (target.isContentEditable || target.closest("input,textarea,select,[role='textbox']"))) return
      event.preventDefault()
      if (!event.repeat) dismiss(active)
    }
    window.addEventListener("keydown",onKey,true)
    return () => window.removeEventListener("keydown",onKey,true)
  }, [active, dismiss, enabled])

  async function analyze() {
    if (!controller || request.current) return
    const abort = new AbortController()
    request.current = abort
    setRunning(true)
    setError("")
    setReview(null)
    setActive(null)
    controller.showBuildingVision([],null)
    try {
      const { image, labelCount, project } = controller.captureBuildingReview(buildings)
      const response = await fetch(import.meta.env.BASE_URL + "api/building-vision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image, labelCount }),
        signal: abort.signal,
      })
      if (!response.headers.get("content-type")?.includes("application/json")) {
        throw new Error("当前部署未启用 DeepSeek 识别接口。")
      }
      const body = await response.json()
      if (!response.ok) throw new Error(typeof body?.error === "string" ? body.error : "DeepSeek 识别失败。")
      const parsed = buildingVisionResult.safeParse(body)
      if (!parsed.success) throw new Error("无法读取建筑识别结果。")
      setReview(project(parsed.data.suggestions))
    } catch (err) {
      if (!abort.signal.aborted) setError(err instanceof Error ? err.message : "DeepSeek 识别失败。")
    } finally {
      request.current = null
      if (!abort.signal.aborted) setRunning(false)
    }
  }

  const isActionable = (item: MapVisionSuggestion) => item.overlay && item.overlay.action !== "uncertain"
  const actionable = selected && isActionable(selected)
  const applicableCount = review?.filter(isActionable).length ?? 0
  return <section id="building-vision-tools" hidden={!open || !enabled} aria-label="DeepSeek 辅助识别"
    className="max-h-[32%] shrink-0 space-y-2 overflow-y-auto border-t border-ink-700 px-3 py-2 text-xs text-sand">
    <h3 className="font-medium text-paper">DeepSeek 辅助识别</h3>
    <p>将俯视截图发送给 DeepSeek。通过 CAD 和实景高差检查的候选会显示虚线，点编号复核。</p>
    <div className="flex flex-wrap gap-2">
      <button type="button" className={buttonClass} disabled={!controller || running} onClick={() => controller?.frameBuildingVision()}>切到俯视</button>
      <button type="button" className={buttonClass} disabled={!controller || running} onClick={analyze}>识别当前视图</button>
    </div>
    {running && <p role="status">DeepSeek 正在识别，请保持当前视角…</p>}
    {error && <p role="alert" className="text-red-300">{error}</p>}
    {review && <div className="space-y-2" aria-label="建筑识别建议">
      <p aria-live="polite">{review.length ? `可确认 ${applicableCount} 条 · 仅定位待核 ${review.length-applicableCount} 条` : "当前没有待复核建议。"}</p>
      {selected && <div className="space-y-2 rounded border border-ink-600 p-2" aria-label="所选识别建议">
        <strong className="text-paper">{selected.id} · {labels[selected.overlay?.action ?? "uncertain"]} · {selected.suggestion.location}</strong>
        <p>模型判断 · {selected.suggestion.evidence}</p>
        {selected.target && <p>现有轮廓 {selected.target.properties.cad_code}</p>}
        {!actionable && <p>{selected.reviewReason ??
          (selected.overlay ? "此处需结合俯视图、侧视图或 CAD 核实。" : "此处未能定位到地图表面。")}</p>}
        <div className="flex gap-2">
          {actionable && <button type="button" className={buttonClass} onClick={() => {
            if (onConfirm(selected)) dismiss(selected.id)
          }}>{selected.suggestion.action === "remove" ? "确认移除轮廓" : "确认轮廓修改"}</button>}
          <button type="button" className={buttonClass} onClick={() => dismiss(selected.id)}>删除建议</button>
        </div>
      </div>}
      <ul className="space-y-1">
        {review.map(item => <li key={item.id}>
          <button type="button" className={buttonClass+" w-full text-left"} aria-pressed={item.id === active} onClick={() => select(item.id)}>
            {item.id} · {labels[item.overlay?.action ?? "uncertain"]} · {item.suggestion.location}
          </button>
        </li>)}
      </ul>
    </div>}
  </section>
}
