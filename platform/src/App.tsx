import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  PlatformController,
  type MeasureMode,
  type MeasureState,
  type TilesetLoadProgress,
  type TilesetStatus,
} from "@/cesium/PlatformController"
import {
  DEFAULT_BASE_LAYER,
  SELECT_OUTLINE_WIDTH_DEFAULT,
  Z_OFFSET_DEFAULT,
  type BaseLayerKind,
} from "@/config"
import type { UnitFeature } from "@/lib/units"
import type { BuildingFeature } from "@/lib/buildings"
import { CURRENT_BUILDING_REVIEW_PREFIX, currentBuildingReviewKey, loadCurrentBuildingDataset, loadSavedDistrictEdits } from "@/lib/currentBuildingReview"
import { TopBar } from "@/components/TopBar"
import { UnitPanel } from "@/components/UnitPanel"
import { DisplaySettings, HelpOverlay, LegendCard, LoadingOverlay, MeasureBar, StatusBar } from "@/components/Overlays"
import { BookmarkPanel } from "@/components/Bookmarks"
import type { BuildingDetailsSelection } from "@/lib/currentBuildings"

const BuildingSurveyCard = lazy(() => import("@/components/BuildingSurveyCard"))
const CurrentBuildingPanel = lazy(() => import("@/components/CurrentBuildingPanel"))
const CulturalRelicCard = lazy(() => import("@/components/CulturalRelicList")
  .then(module => ({ default:module.CulturalRelicCard })))

const EMPTY_MEASURE: MeasureState = { mode: "none", points: 0, finished: false, distanceM: 0, areaM2: 0 }
const INITIAL_LOAD_PROGRESS: TilesetLoadProgress = {
  phase: "connecting",
  percent: 0,
  loaded: 0,
  pending: 0,
  processing: 0,
  elapsedMs: 0,
}

export default function App() {
  const containerRef = useRef<HTMLDivElement>(null)
  const controllerRef = useRef<PlatformController | null>(null)
  const [sceneController, setSceneController] = useState<PlatformController | null>(null)

  const [units, setUnits] = useState<UnitFeature[]>([])
  const [selected, setSelected] = useState<number | null>(null)
  const [showUnassigned, setShowUnassigned] = useState(false)
  const [clipEnabled, setClipEnabled] = useState(false)
  const [extruded, setExtruded] = useState(false)
  const [baseLayer, setBaseLayer] = useState<BaseLayerKind>(DEFAULT_BASE_LAYER)
  const [zOffset, setZOffset] = useState(Z_OFFSET_DEFAULT)
  const [opacity, setOpacity] = useState(1)
  const [tilesetStatus, setTilesetStatus] = useState<TilesetStatus>("loading")
  const [loadProgress, setLoadProgress] = useState<TilesetLoadProgress>(INITIAL_LOAD_PROGRESS)
  const [loadingDismissed, setLoadingDismissed] = useState(false)
  const [progress, setProgress] = useState({ pending: 0, processing: 0 })
  const [measureMode, setMeasureMode] = useState<MeasureMode>("none")
  const [measure, setMeasure] = useState<MeasureState>(EMPTY_MEASURE)
  const [buildings, setBuildings] = useState<BuildingFeature[]>([])
  const [entryParams] = useState(() => new URLSearchParams(window.location.search))
  const [currentSurveyBuilding, setCurrentSurveyBuilding] = useState<BuildingDetailsSelection | null>(null)
  const [currentCulturalRelic, setCurrentCulturalRelic] = useState<string | null>(null)
  const showSurveyBuilding = useCallback((building: BuildingDetailsSelection | null) => {
    setCurrentSurveyBuilding(building)
    if (building) controllerRef.current?.selectCulturalRelic(null)
  },[])
  const [currentMode, setCurrentMode] = useState(() =>
    ["single-buildings", "current-buildings", "building-review", "buildings"].includes(entryParams.get("layer") ?? ""))
  const [outlineWidth, setOutlineWidth] = useState(SELECT_OUTLINE_WIDTH_DEFAULT)

  const flaggedBuildings = useMemo(() => new Set(buildings.filter(b => b.flags.some(flag => flag !== "outside")).map(b => b.id)), [buildings])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    let controller: PlatformController | null = null
    let raf = 0
    let cancelled = false
    // --app 窗口刚创建时容器可能为 0 宽，Cesium 会报 "width must be > 0" 并停止渲染
    const boot = () => {
      if (cancelled) return
      if (el.clientWidth < 2 || el.clientHeight < 2) {
        raf = requestAnimationFrame(boot)
        return
      }
      controller = new PlatformController(el, {
        onUnitsLoaded: setUnits,
        onTilesetStatus: setTilesetStatus,
        onTileProgress: (pending, processing) => setProgress({ pending, processing }),
        onTilesetProgress: setLoadProgress,
        onSelectChange: (unit) => {
          setSelected(unit)
          setShowUnassigned(false)
        },
        onMeasureChange: setMeasure,
        onUnitsChanged: setUnits,
        onEditState: () => {},
        onBuildingsLoaded: setBuildings,
        onBuildingsError: () => {},
        onBuildingSelect: () => {},
        onCulturalRelicSelect: setCurrentCulturalRelic,
      })
      controllerRef.current = controller
      setSceneController(controller)
      void controller.init()
    }
    boot()
    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      controllerRef.current = null
      controller?.destroy()
    }
  }, [])

  useEffect(() => {
    controllerRef.current?.setOutlineWidth(outlineWidth)
  }, [outlineWidth])

  useEffect(() => {
    if (!sceneController || currentMode) return
    let active = true
    async function restore(event?: StorageEvent) {
      if (event?.key && !event.key.startsWith(CURRENT_BUILDING_REVIEW_PREFIX)) return
      if (!event && !Object.keys(localStorage).some(key => key.startsWith(CURRENT_BUILDING_REVIEW_PREFIX))) return
      const data = await loadCurrentBuildingDataset().catch(() => null)
      if (active && data && (!event?.key || event.key === currentBuildingReviewKey(data))) {
        sceneController?.setMergedBuildingDistricts(loadSavedDistrictEdits(data))
      }
    }
    void restore()
    window.addEventListener("storage", restore)
    return () => {
      active = false
      window.removeEventListener("storage", restore)
    }
  }, [currentMode, sceneController])

  const selectedUnit = selected !== null ? units.find((u) => u.unit === selected) : null
  const surveyBuilding = currentMode ? currentSurveyBuilding : null

  return (
    <div className="h-screen w-screen flex flex-col bg-ink-950 text-paper overflow-hidden">
      <TopBar
        clipEnabled={clipEnabled}
        onClipEnabled={(b) => {
          setClipEnabled(b)
          controllerRef.current?.setClipEnabled(b)
        }}
        extruded={extruded}
        onExtruded={(b) => {
          setExtruded(b)
          controllerRef.current?.setExtruded(b)
        }}
        baseLayer={baseLayer}
        onBaseLayer={(k) => {
          setBaseLayer(k)
          controllerRef.current?.setBaseLayer(k)
        }}
        onHome={() => {
          setShowUnassigned(false)
          if (selected === null) controllerRef.current?.flyCity()
          else controllerRef.current?.selectUnit(null)
        }}
        selected={selected}
        onClear={() => controllerRef.current?.selectUnit(null)}
        currentMode={currentMode}
        onCurrentMode={() => {
          if (!currentMode) {
            controllerRef.current?.setMeasureMode("none")
            setMeasureMode("none")
          } else {
            setShowUnassigned(false)
          }
          const url = new URL(window.location.href)
          if (currentMode) {
            url.searchParams.delete("layer")
            url.searchParams.delete("roof")
          } else {
            url.searchParams.set("layer","single-buildings")
          }
          window.history.replaceState(null,"",url)
          setCurrentMode(!currentMode)
        }}
      />
      <div className="flex-1 flex min-h-0">
        {currentMode ? (
          <Suspense fallback={<aside className="w-[330px] p-4">正在打开单体建筑…</aside>}>
            <CurrentBuildingPanel controller={sceneController} flaggedBuildings={flaggedBuildings} units={units}
              unitFilter={selected !== null ? String(selected) : showUnassigned ? "null" : "all"}
              onUnitFilterChange={value => {
                const unit = value === "all" || value === "null" ? null : Number(value)
                if (unit !== selected) controllerRef.current?.selectUnit(unit)
                setShowUnassigned(value === "null")
              }}
              initialRoof={tilesetStatus === "ready" ? new URLSearchParams(window.location.search).get("roof") : null} onSurveyBuilding={showSurveyBuilding} />
          </Suspense>
        ) : (
          <UnitPanel
            units={units}
            selected={selected}
            loaded={units.length > 0}
            onSelect={(u) => controllerRef.current?.selectUnit(u)}
            onClear={() => controllerRef.current?.selectUnit(null)}
          />
        )}
        <main className="relative flex-1 min-w-[420px]">
          <div ref={containerRef} className="absolute inset-0" />
          <StatusBar
            status={tilesetStatus}
            pending={progress.pending}
            processing={progress.processing}
            baseLayer={baseLayer}
            loadPercent={loadProgress.phase === "loading" ? loadProgress.percent : 0}
          />
          {!loadingDismissed && (
            <LoadingOverlay progress={loadProgress} onSkip={() => setLoadingDismissed(true)} />
          )}
          {!currentMode && <LegendCard />}
          {!currentMode && (
            <MeasureBar
              mode={measureMode}
              state={measure}
              onMode={(m) => {
                setMeasureMode(m)
                controllerRef.current?.setMeasureMode(m)
              }}
              onFinish={() => controllerRef.current?.finishMeasure()}
              onClear={() => controllerRef.current?.clearMeasure()}
            />
          )}
          {currentMode && currentCulturalRelic ? (
            <Suspense fallback={null}>
              <CulturalRelicCard key={currentCulturalRelic} name={currentCulturalRelic} onClose={() => controllerRef.current?.selectCulturalRelic(null)} />
            </Suspense>
          ) : surveyBuilding && (
            <Suspense fallback={null}>
              <BuildingSurveyCard
                key={surveyBuilding.group ? surveyBuilding.building.properties.group_id : surveyBuilding.building.properties.id}
                selection={surveyBuilding} />
            </Suspense>
          )}
          <DisplaySettings
            opacity={opacity}
            onOpacity={(v) => {
              setOpacity(v)
              controllerRef.current?.setOpacity(v)
            }}
            zOffset={zOffset}
            onZOffset={(z) => {
              setZOffset(z)
              controllerRef.current?.setZOffset(z)
            }}
            outlineWidth={outlineWidth}
            onOutlineWidth={setOutlineWidth}
          />
          <BookmarkPanel
            defaultName={selectedUnit ? `${selectedUnit.name}视角` : "全城视角"}
            onCapture={() => controllerRef.current!.getCameraView()}
            onRestore={(v) => controllerRef.current?.flyToView(v)}
          />
          <HelpOverlay
            status={tilesetStatus}
            onRetry={() => {
              setLoadingDismissed(false)
              controllerRef.current?.reloadTileset()
            }}
          />
        </main>
      </div>
    </div>
  )
}
