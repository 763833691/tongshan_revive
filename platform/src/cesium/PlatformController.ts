import * as Cesium from "cesium"
import { CurrentRoofLayer } from "./CurrentRoofLayer"
import type { DoorAction } from "./CurrentDoorLabels"
import { CulturalRelicLayer } from "./CulturalRelicLayer"
import { DISTRICT_BADGE_HEIGHT, DISTRICT_BADGE_WIDTH, districtBadge } from "./districtBadge"
import { constrainDistrictPosition, districtCameraBounds, districtViewSphere } from "./districtCamera"
import "cesium/Build/Cesium/Widgets/widgets.css"
import {
  BUILDING_CLIP_DEFAULT,
  BUILDING_STATUS_META,
  BUILDINGS_URL,
  CAMERA_MIN_PITCH_DEG,
  CITY_CAMERA_RADIUS,
  GLOBE_HIDE_BELOW_HEIGHT,
  GRADE_COLOR,
  HOME_CENTER,
  HOME_HEIGHT,
  MEASURE_AREA_COLOR,
  MEASURE_DISTANCE_COLOR,
  SATELLITE_CREDIT,
  SATELLITE_MAX_LEVEL,
  SATELLITE_URL,
  SELECT_COLOR,
  SELECT_OUTLINE_COLOR,
  SELECT_OUTLINE_WIDTH_DEFAULT,
  SELECT_OUTLINE_WIDTH_MAX,
  SELECT_OUTLINE_WIDTH_MIN,
  SURVEY_OUTLINE_COLOR,
  TILESET_CACHE_BYTES,
  TILESET_MAX_CACHE_OVERFLOW_BYTES,
  TILESET_MAX_SSE,
  TILESET_PATH,
  TILESET_SKIP_LOD,
  UNITS_URL,
  Z_OFFSET_DEFAULT,
  type BaseLayerKind,
  type BuildingStatus,
} from "@/config"
import { loadBuildings, type BuildingFeature } from "@/lib/buildings"
import { polygons, type CourtyardRef, type CurrentBuilding } from "@/lib/currentBuildings"
import { unitsWithDistrictEdits, type DistrictEdits } from "@/lib/mergedBuildingDistricts"
import { finishOutline, type MapPoint, type OutlineClick } from "@/lib/outlineDrawing"
import type { BuildingVisionOverlay, MapVisionSuggestion, VisionSuggestion } from "@/lib/buildingVision"
import { hasDuplicateFootprint, hasModelEdges, overlapBlocksEdit } from "@/lib/buildingVisionEvidence"
import { doorPair } from "@/lib/surveys"
import { culturalRelicLocationsByName } from "@/lib/culturalRelics"
import {
  clearStoredUnits,
  computeUnitMetrics,
  loadStoredUnits,
  loadUnits,
  normalizeRing,
  pointInRing,
  pointInUnit,
  storeUnits,
  unitParts,
  unitsToGeoJson,
  type UnitFeature,
} from "@/lib/units"

export type TilesetStatus = "loading" | "ready" | "missing" | "error"
export type MeasureMode = "none" | "distance" | "area"

export type TilesetLoadPhase = "connecting" | "loading" | "done" | "error"

/** 模型加载进度：connecting 阶段（等待 tileset.json）没有百分比，由前端显示为不确定进度 */
export interface TilesetLoadProgress {
  phase: TilesetLoadPhase
  percent: number
  loaded: number
  pending: number
  processing: number
  elapsedMs: number
}

export interface MeasureState {
  mode: MeasureMode
  points: number
  finished: boolean
  distanceM: number
  areaM2: number
}

export interface CameraView {
  lon: number
  lat: number
  height: number
  heading: number
  pitch: number
  roll: number
}

export interface EditState {
  editMode: boolean
  drawing: boolean
  selected: number | null
}

export interface ControllerCallbacks {
  onUnitsLoaded: (units: UnitFeature[]) => void
  onTilesetStatus: (status: TilesetStatus) => void
  onTileProgress: (pending: number, processing: number) => void
  onTilesetProgress: (progress: TilesetLoadProgress) => void
  onSelectChange: (unit: number | null) => void
  onMeasureChange: (state: MeasureState) => void
  onUnitsChanged: (units: UnitFeature[]) => void
  onEditState: (state: EditState) => void
  onBuildingsLoaded: (buildings: BuildingFeature[]) => void
  onBuildingsError: (message: string) => void
  onBuildingSelect: (id: string | null) => void
  onCulturalRelicSelect: (name: string | null) => void
}

const EARTH_RADIUS = 6371008.8
const CITY_CAMERA_BOUNDS = new Cesium.BoundingSphere(
  Cesium.Cartesian3.fromDegrees(HOME_CENTER.lon, HOME_CENTER.lat), CITY_CAMERA_RADIUS,
)

function withinCityView(position: Cesium.Cartesian3) {
  return Cesium.Cartesian3.distanceSquared(position, CITY_CAMERA_BOUNDS.center) <= CITY_CAMERA_RADIUS ** 2
}

const STATUS_COLORS: Record<BuildingStatus, Cesium.Color> = {
  pending: Cesium.Color.fromCssColorString(BUILDING_STATUS_META.pending.color),
  confirmed: Cesium.Color.fromCssColorString(BUILDING_STATUS_META.confirmed.color),
  rejected: Cesium.Color.fromCssColorString(BUILDING_STATUS_META.rejected.color),
}
const GOLD = Cesium.Color.fromCssColorString(SELECT_OUTLINE_COLOR)
const SURVEY_COLOR = Cesium.Color.fromCssColorString(SURVEY_OUTLINE_COLOR)
const REVIEW_LINE_WIDTH = 1.5
const REVIEW_UNIT_BOUNDARY_COLOR = Cesium.Color.fromCssColorString("#fff5dc")
const REVIEW_UNIT_BOUNDARY_STROKE = Cesium.Color.fromCssColorString("#192128")
const REVIEW_UNIT_BOUNDARY_WIDTH = 5
/** 选中高亮时，未选中分界线用浅色，压暗后仍能从模型上分开 */
const DIM_OUTLINE_COLOR = "#f4f1e8"
const DIM_OUTLINE_WIDTH = 1.6
/** 只略压暗，选中范围在 updateWash 里挖空，贴图亮度不变 */
const WASH_COLOR = "#1a2228"
const WASH_ALPHA = 0.34
const OUTLINE_FRAME_BUDGET_MS = 4
const MOVING_TILESET_SSE = 24
const BUILDING_CONTEXT_MARGIN_METERS = 24
const DISTRICT_PITCH_LIMIT = -30

type OutlineSamples = Generator<void, Cesium.Cartesian3[] | null>

export class PlatformController {
  private viewer: Cesium.Viewer
  private culturalRelics: CulturalRelicLayer | null = null
  private selectedCulturalRelic: string | null = null
  private currentRoofLayer: CurrentRoofLayer | null = null
  private tileset: Cesium.Cesium3DTileset | null = null
  private units: UnitFeature[] = []
  private districtBase: UnitFeature[] = []
  private districtEdits: DistrictEdits = {}
  private fills = new Map<number, Cesium.Entity>()
  private outlines = new Map<number, Cesium.Entity>()
  private additionalUnitOutlines = new Map<number, Cesium.Entity[]>()
  private additionalUnitFills = new Map<number, Cesium.Entity[]>()
  private labels = new Map<number, Cesium.Entity>()
  private clipColl: Cesium.ClippingPolygonCollection | null = null
  private selected: number | null = null
  private clipEnabled = false
  private extruded = false
  private wash: Cesium.Entity | null = null
  private editMode = false
  private drawing = false
  private drawPoints: [number, number][] = []
  private vertexEntities: Cesium.Entity[] = []
  private dragIndex: number | null = null
  private dragGroup: { unit: number; index: number }[] = []
  private suppressClickUntil = 0
  private editTool: "drag" | "add" | "delete" = "drag"
  private undoStack: { unit: number; ring: [number, number][] }[][] = []
  private drawPolyline: Cesium.Entity | null = null
  private drawPolygon: Cesium.Entity | null = null
  private drawPointEntities: Cesium.Entity[] = []
  private zOffset = Z_OFFSET_DEFAULT
  private opacity = 1
  private baseKind: BaseLayerKind = "satellite"
  private buildings: BuildingFeature[] = []
  private buildingOutlines: Cesium.GroundPolylinePrimitive | null = null
  private buildingOutlineStylesDirty = false
  private buildingMode = false
  private surveyMapIds: Set<string> | null = null
  private buildingClip = BUILDING_CLIP_DEFAULT
  private selectedBuilding: string | null = null
  private buildingStatuses = new Map<string, BuildingStatus>()
  private buildingOutline: Cesium.GroundPolylinePrimitive | null = null
  private hoveredBuilding: string | null = null
  private buildingHoverLabel = document.createElement("span")
  private buildingHoverOutline: Cesium.GroundPolylinePrimitive | null = null
  private buildingHoverFill: Cesium.GroundPrimitive | null = null
  private buildingHoverPosition: Cesium.Cartesian2 | null = null
  private buildingHoverFrame = 0
  private buildingHeights = new Map<string, number>()
  private viewRefineTimer = 0
  private viewRefineAttempts = 0
  private selectedViewHeight = 0
  private outlineWidth = SELECT_OUTLINE_WIDTH_DEFAULT
  private selectedUnitOutline: Cesium.Entity | null = null
  private selectedOutlineFrame = 0
  private selectedOutlineUnit: number | null = null
  private cameraMoving = false
  private osmLayer: Cesium.ImageryLayer | null = null
  private satelliteLayer: Cesium.ImageryLayer | null = null
  private destroyed = false
  private cb: ControllerCallbacks
  private handler: Cesium.ScreenSpaceEventHandler

  private measureMode: MeasureMode = "none"
  private measurePoints: Cesium.Cartesian3[] = []
  private measureFinished = false
  private measureEntities: Cesium.Entity[] = []
  private lastProgressEmit = 0
  private loadStartAt = 0
  private tilesLoaded = 0
  private lastPending = 0
  private lastProcessing = 0
  private loadPhase: TilesetLoadPhase = "connecting"
  private loadProgressEmit = 0
  private outlineRefreshTimer = 0
  private dimOutlineCache = new Map<number, Cesium.Cartesian3[]>()
  private dimOutlineRetry = new Map<number, number>()
  private dimPump = 0
  private flightEndsAt = 0
  private lastCityPosition?: Cesium.Cartesian3
  private districtView?: { unit: UnitFeature; bounds: ReturnType<typeof districtCameraBounds> }
  private enteringDistrict = false
  private districtPress?: Cesium.Cartesian2
  private districtPressDragged = false
  private nearGlobeHidden = false

  constructor(container: HTMLElement, cb: ControllerCallbacks) {
    this.cb = cb
    Cesium.Ion.defaultAccessToken = ""
    this.viewer = new Cesium.Viewer(container, {
      baseLayer: false,
      baseLayerPicker: false,
      geocoder: false,
      homeButton: false,
      sceneModePicker: false,
      navigationHelpButton: false,
      animation: false,
      timeline: false,
      fullscreenButton: false,
      infoBox: false,
      selectionIndicator: false,
      contextOptions: { webgl: { stencil: true } },
    })
    this.viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString("#0e2a30")
    // 固定为当地时间正午，避免按当前时间把天空/受光材质渲染成夜景
    this.viewer.clock.currentTime = Cesium.JulianDate.fromIso8601("2026-11-21T04:00:00Z")
    this.viewer.clock.shouldAnimate = false
    this.viewer.scene.globe.enableLighting = false
    this.viewer.scene.screenSpaceCameraController.enableCollisionDetection = false
    this.viewer.scene.screenSpaceCameraController.maximumZoomDistance = CITY_CAMERA_RADIUS
    this.viewer.screenSpaceEventHandler.removeInputAction(Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK)
    // 卫星底图贴在椭球面上，必须让球面不参与深度遮挡，
    // 否则模型地表略低于椭球面时会被底图盖住（看起来像“卫星图在模型上面”）。
    this.viewer.scene.globe.depthTestAgainstTerrain = false
    this.setBaseLayer("satellite")

    if (import.meta.env.DEV) {
      const w = window as unknown as { __tsController: PlatformController; Cesium: typeof Cesium }
      w.__tsController = this
      w.Cesium = Cesium
    }

    this.handler = new Cesium.ScreenSpaceEventHandler(this.viewer.scene.canvas)
    this.handler.setInputAction(
      (e: Cesium.ScreenSpaceEventHandler.PositionedEvent) => this.onLeftClick(e.position),
      Cesium.ScreenSpaceEventType.LEFT_CLICK,
    )
    this.handler.setInputAction(
      (e: Cesium.ScreenSpaceEventHandler.PositionedEvent) => this.onLeftClick(e.position, "right-angle"),
      Cesium.ScreenSpaceEventType.LEFT_CLICK,
      Cesium.KeyboardEventModifier.SHIFT,
    )
    this.handler.setInputAction(
      (e: Cesium.ScreenSpaceEventHandler.PositionedEvent) => this.onLeftClick(e.position, "courtyard"),
      Cesium.ScreenSpaceEventType.LEFT_CLICK,
      Cesium.KeyboardEventModifier.ALT,
    )
    this.handler.setInputAction(
      (e: Cesium.ScreenSpaceEventHandler.MotionEvent) => this.onMouseMove(e.endPosition),
      Cesium.ScreenSpaceEventType.MOUSE_MOVE,
    )
    this.viewer.scene.canvas.addEventListener("pointerleave", this.clearBuildingHover)
    this.buildingHoverLabel.className = "building-hover-label"
    this.buildingHoverLabel.hidden = true
    container.appendChild(this.buildingHoverLabel)
    this.handler.setInputAction(
      (e: Cesium.ScreenSpaceEventHandler.PositionedEvent) => this.onLeftDown(e.position),
      Cesium.ScreenSpaceEventType.LEFT_DOWN,
    )
    this.handler.setInputAction(() => this.onLeftUp(), Cesium.ScreenSpaceEventType.LEFT_UP)
    this.handler.setInputAction(
      (e: Cesium.ScreenSpaceEventHandler.PositionedEvent) => this.onRightClick(e.position),
      Cesium.ScreenSpaceEventType.RIGHT_CLICK,
    )
    this.handler.setInputAction(() => {
      if (this.drawing) this.finishDrawing()
    }, Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK)
    this.viewer.scene.postUpdate.addEventListener(this.constrainCamera)
    this.viewer.scene.preRender.addEventListener(this.updateGlobeVisibility)
    this.viewer.scene.postRender.addEventListener(this.applyBuildingOutlineStyles)
    this.viewer.camera.moveStart.addEventListener(this.onCameraMoveStart)
    this.viewer.camera.moveEnd.addEventListener(this.onCameraMoveEnd)
    window.addEventListener("keydown", this.onKeyDown)
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return
    if (this.selectedCulturalRelic !== null) {
      this.selectCulturalRelic(null)
      return
    }
    if (this.drawing) {
      this.cancelDrawing()
      return
    }
    if (this.buildingMode) {
      if (this.selectedBuilding) this.selectBuilding(null)
      return
    }
    if (this.editMode) {
      this.setEditMode(false)
    }
  }

  private onLeftClick(screen: Cesium.Cartesian2, mode: OutlineClick = "free") {
    if (performance.now() < this.suppressClickUntil || this.enteringDistrict) return
    if (mode === "free" && this.districtPressDragged) return
    if (mode !== "free" && !this.currentRoofLayer?.drawing) return
    const district = this.activeDistrict
    if (this.currentRoofLayer) {
      if (mode === "free" && !this.currentRoofLayer.editingOnMap) {
        const relic = this.culturalRelics?.pick(screen)
        this.selectCulturalRelic(relic ?? null)
        if (relic) return
      }
      if (!this.currentRoofLayer.drawing && this.selected === null) {
        const entity = this.viewer.scene.pick(screen)?.id
        if (entity instanceof Cesium.Entity && /^unit-(label|outline)-\d+(?:-\d+)?$/.test(entity.id)) {
          const unit = entity.properties?.unit?.getValue()
          if (typeof unit === "number") {
            this.selectUnit(unit)
            return
          }
        }
      }
      let surface: Cesium.Cartesian3 | null | undefined
      if (!this.currentRoofLayer.pick(screen, () => surface ??= this.pickSurface(screen), mode) && district) {
        this.leaveDistrictIfOutside(screen, district, surface)
      }
      return
    }
    if (this.buildingMode) {
      const outlineId = this.pickBuildingOutlineId(screen)
      if (outlineId !== null) {
        this.toggleBuilding(outlineId)
        return
      }
      const hit = this.pickBuildingAt(screen)
      this.selectBuilding(hit ? hit.id : null)
      return
    }
    if (this.drawing) {
      this.addDrawPoint(screen)
      return
    }
    if (this.editMode && this.editTool === "add") {
      this.addVertexAtPoint(screen)
      return
    }
    if (this.editMode && this.editTool === "delete") {
      this.deleteVertexAt(screen)
      return
    }
    if (this.measureMode !== "none" && !this.measureFinished) {
      this.addMeasurePoint(screen)
      return
    }
    if (district) this.leaveDistrictIfOutside(screen, district)
    else this.selectUnit(this.pickUnitAt(screen))
  }

  private leaveDistrictIfOutside(screen: Cesium.Cartesian2, district: UnitFeature, surface?: Cesium.Cartesian3 | null) {
    if (this.pickUnitAt(screen, district, surface) === district.unit) return
    this.selectUnit(null)
    // Wait until the overview is back before accepting another map click.
    this.suppressClickUntil = this.flightEndsAt
  }

  private onMouseMove(screen: Cesium.Cartesian2) {
    if (this.districtPress && Cesium.Cartesian2.distanceSquared(this.districtPress, screen) > 25) {
      this.districtPressDragged = true
    }
    const canvas = this.viewer.scene.canvas
    if (this.currentRoofLayer?.drawing) {
      canvas.style.cursor = "crosshair"
      return
    }
    if (this.dragIndex !== null) {
      this.updateDrag(screen)
      canvas.style.cursor = "grabbing"
      return
    }
    if (this.drawing) {
      this.updateDrawPreview(screen)
      canvas.style.cursor = "crosshair"
      return
    }
    if (this.measureMode !== "none" && !this.measureFinished) {
      canvas.style.cursor = "crosshair"
      return
    }
    if (this.buildingMode) return
    const picked = this.viewer.scene.pick(screen)
    canvas.style.cursor = picked?.id instanceof Cesium.Entity ? "pointer" : "default"
  }

  private onLeftDown(screen: Cesium.Cartesian2) {
    this.districtPress = this.selected === null ? undefined : Cesium.Cartesian2.clone(screen)
    this.districtPressDragged = false
    if (!this.editMode || this.drawing || this.editTool !== "drag") return
    const vertex = this.nearestVertex(screen)
    if (vertex === null) return
    this.dragIndex = vertex
    this.suppressClickUntil = performance.now() + 400
    this.beginDragGroup(vertex)
    this.viewer.scene.screenSpaceCameraController.enableRotate = false
  }

  private onLeftUp() {
    this.districtPress = undefined
    if (this.dragIndex === null) return
    this.dragIndex = null
    this.viewer.scene.screenSpaceCameraController.enableRotate = true
    this.commitDragGroup()
  }

  private onRightClick(screen: Cesium.Cartesian2) {
    if (this.drawing) {
      this.finishDrawing()
      return
    }
    void screen
  }

  async init() {
    this.flyCity(0)
    try {
      this.districtBase = await loadUnits(UNITS_URL)
    } catch (err) {
      console.error("单元数据加载失败", err)
      this.cb.onTilesetStatus("error")
      return
    }
    if (this.destroyed) return
    this.units = unitsWithDistrictEdits(this.districtBase, this.districtEdits)
    this.cb.onUnitsLoaded(this.snapshotUnits())
    this.addUnitEntities()
    if (this.currentRoofLayer) this.applyUnitStyles()
    void this.loadBuildingData()
    await this.tryLoadTileset()
  }

  private async loadBuildingData() {
    try {
      const buildings = await loadBuildings(BUILDINGS_URL)
      if (this.destroyed) return
      this.buildings = buildings
      if (this.buildingMode) this.createBuildingOutlines()
      this.cb.onBuildingsLoaded(buildings)
    } catch (err) {
      console.error("建筑基底数据加载失败", err)
      if (!this.destroyed) this.cb.onBuildingsError(err instanceof Error ? err.message : "建筑基底数据加载失败")
    }
  }

  private addUnitEntities() {
    for (const u of this.units) this.createUnitEntities(u)
  }

  getDistrictBaseUnits(): UnitFeature[] {
    return this.districtBase
  }

  setMergedBuildingDistricts(edits: DistrictEdits = {}) {
    if (this.destroyed) return
    const previous = this.districtEdits
    this.districtEdits = edits
    const changed = this.districtBase.filter(({ unit }) => previous[unit] !== edits[unit])
    if (!changed.length) return
    const revised = new Map(unitsWithDistrictEdits(changed, edits).map(unit => [unit.unit, unit]))
    this.units = this.units.map(unit => revised.get(unit.unit) ?? unit)
    for (const unit of revised.values()) {
      this.removeUnitEntities(unit.unit)
      this.createUnitEntities(unit)
    }
    if (this.selected !== null && revised.has(this.selected)) {
      this.applyClip()
      if (!this.currentRoofLayer) this.renderSelectedUnitOutline(revised.get(this.selected)!)
    }
    this.applyUnitStyles()
    this.updateWash()
    this.cb.onUnitsChanged(this.snapshotUnits())
    this.viewer.scene.requestRender()
  }

  private createUnitEntities(u: UnitFeature) {
    const color = Cesium.Color.fromCssColorString(GRADE_COLOR[u.grade])
    const parts = unitParts(u)
    const world = (ring: UnitFeature["ring"]) => ring.map(([lon,lat]) => Cesium.Cartesian3.fromDegrees(lon,lat))
    const positions = world(u.ring)
    const fill = this.viewer.entities.add({
      id: `unit-fill-${u.unit}`,
      properties: { unit: u.unit },
      polygon: {
        hierarchy: this.unitPolygonHierarchy(parts[0]),
        material: color.withAlpha(0.26),
        outline: false,
      },
    })
    const outline = this.viewer.entities.add({
      id: `unit-outline-${u.unit}`,
      properties: { unit: u.unit },
      polyline: {
        positions,
        width: new Cesium.ConstantProperty(1.6),
        material: color.withAlpha(0.95),
        clampToGround: true,
      },
    })
    const label = this.viewer.entities.add({
      id: `unit-label-${u.unit}`,
      properties: { unit: u.unit },
      position: Cesium.Cartesian3.fromDegrees(u.centroid[0], u.centroid[1]),
      billboard: {
        image: districtBadge(u.unit, "normal"),
        width: DISTRICT_BADGE_WIDTH,
        height: DISTRICT_BADGE_HEIGHT,
        pixelOffset: new Cesium.Cartesian2(0, -2),
        scaleByDistance: new Cesium.NearFarScalar(200, 1.1, 1250, 0.72),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    })
    this.fills.set(u.unit, fill)
    this.outlines.set(u.unit, outline)
    this.labels.set(u.unit, label)
    this.additionalUnitFills.set(u.unit, parts.slice(1).map(part => this.viewer.entities.add({
      properties:{ unit:u.unit },
      polygon:{ hierarchy:this.unitPolygonHierarchy(part), material:color.withAlpha(0.26), outline:false },
    })))
    this.additionalUnitOutlines.set(u.unit, parts.flat().slice(1).map((ring,index) => this.viewer.entities.add({
      id:`unit-outline-${u.unit}-${index}`,
      properties:{ unit:u.unit },
      polyline:{ positions:world(ring), width:1.6, material:color, clampToGround:true },
    })))
  }

  private unitPolygonHierarchy([outer,...holes]: UnitFeature["ring"][]) {
    const world = (ring: UnitFeature["ring"]) => ring.map(([lon,lat]) => Cesium.Cartesian3.fromDegrees(lon,lat))
    return new Cesium.PolygonHierarchy(world(outer),holes.map(ring => new Cesium.PolygonHierarchy(world(ring))))
  }

  /* ---------------- 建筑分割审核 ---------------- */

  private buildingOutlineInstance(b: BuildingFeature, width: number, color: Cesium.Color) {
    return new Cesium.GeometryInstance({
      id: b.id,
      geometry: new Cesium.GroundPolylineGeometry({
        positions: b.ring.slice(0, -1).map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat)),
        loop: true,
        width,
      }),
      attributes: {
        color: Cesium.ColorGeometryInstanceAttribute.fromColor(color),
        show: new Cesium.ShowGeometryInstanceAttribute(true),
      },
    })
  }

  private createBuildingOutlines() {
    if (this.buildingOutlines || !this.buildings.length) return
    this.buildingOutlines = this.viewer.scene.groundPrimitives.add(new Cesium.GroundPolylinePrimitive({
      geometryInstances: this.buildings.map((b) => this.buildingOutlineInstance(
        b, REVIEW_LINE_WIDTH, STATUS_COLORS[this.buildingStatuses.get(b.id) ?? "pending"],
      )),
      appearance: new Cesium.PolylineColorAppearance(),
      classificationType: Cesium.ClassificationType.CESIUM_3D_TILE,
    }))
    this.viewer.scene.groundPrimitives.lowerToBottom(this.buildingOutlines)
    this.updateBuildingOutlineStyles()
  }

  private onBuildingPointerMove = (event: PointerEvent) => {
    if (!this.buildingMode || this.currentRoofLayer) return
    if (event.buttons || event.pointerType === "touch") {
      this.clearBuildingHover()
      return
    }
    const bounds = this.viewer.scene.canvas.getBoundingClientRect()
    const screen = this.buildingHoverPosition ?? new Cesium.Cartesian2()
    screen.x = event.clientX - bounds.left
    screen.y = event.clientY - bounds.top
    this.buildingHoverPosition = screen
    this.scheduleBuildingHover()
  }

  private scheduleBuildingHover() {
    if (this.buildingHoverFrame || !this.buildingHoverPosition) return
    this.buildingHoverFrame = window.requestAnimationFrame(() => {
      this.buildingHoverFrame = 0
      const screen = this.buildingHoverPosition
      if (!screen || !this.buildingMode) return
      const outlineId = this.pickBuildingOutlineId(screen)
      const hit = outlineId
        ? this.buildings.find(b => b.id === outlineId)
        : this.pickBuildingAt(screen)
      const visible = hit && (this.buildingOutlines?.show || hit.id === this.selectedBuilding)
      this.viewer.scene.canvas.style.cursor = visible ? "pointer" : "crosshair"
      this.setBuildingHoverOutline(visible ? hit : null)
      if (visible) {
        const label = this.buildingHoverLabel
        const canvas = this.viewer.scene.canvas
        const width = label.offsetWidth
        const height = label.offsetHeight
        const x = screen.x + 14 + width <= canvas.clientWidth ? screen.x + 14 : Math.max(0, screen.x - 14 - width)
        const y = screen.y + 16 + height <= canvas.clientHeight ? screen.y + 16 : Math.max(0, screen.y - 16 - height)
        label.style.left = `${x}px`
        label.style.top = `${y}px`
      }
    })
  }

  private setBuildingHoverOutline(building: BuildingFeature | null) {
    const id = building?.id ?? null
    if (this.hoveredBuilding === id) return
    const primitives = this.viewer.scene.groundPrimitives
    if (this.buildingHoverOutline) primitives.remove(this.buildingHoverOutline)
    if (this.buildingHoverFill) primitives.remove(this.buildingHoverFill)
    this.buildingHoverOutline = null
    this.buildingHoverFill = null
    this.hoveredBuilding = id
    this.buildingHoverLabel.hidden = !building
    if (!building) {
      this.buildingHoverLabel.textContent = ""
      return
    }
    const color = this.buildingFocusColor(building.id)
    this.buildingHoverLabel.style.borderColor = color.toCssColorString()
    const door = doorPair(building.id)
    let caption = "门牌未匹配"
    if (door?.paired) caption = `门牌 ${door.paired}`
    else if (door?.numbers.length) caption = `门牌 ${door.numbers.join(" / ")}（待核）`
    this.buildingHoverLabel.textContent = `${caption}\n建筑 ${building.code}`
    if (id === this.selectedBuilding) return
    const asynchronous = !this.buildingOutlines?.ready
    if (this.selectedBuilding && !this.buildingClip) {
      const positions = building.ring.slice(0, -1).map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat))
      this.buildingHoverFill = primitives.add(new Cesium.GroundPrimitive({
        geometryInstances: new Cesium.GeometryInstance({
          geometry: Cesium.PolygonGeometry.fromPositions({ positions }),
          attributes: {
            color: Cesium.ColorGeometryInstanceAttribute.fromColor(color.withAlpha(0.42)),
          },
        }),
        classificationType: Cesium.ClassificationType.CESIUM_3D_TILE,
        allowPicking: false,
        asynchronous,
      }))
    }
    this.buildingHoverOutline = primitives.add(new Cesium.GroundPolylinePrimitive({
      geometryInstances: this.buildingOutlineInstance(building, 5, color),
      appearance: new Cesium.PolylineMaterialAppearance({
        material: Cesium.Material.fromType("PolylineOutline", {
          color,
          outlineColor: REVIEW_UNIT_BOUNDARY_STROKE,
          outlineWidth: 2,
        }),
      }),
      classificationType: Cesium.ClassificationType.CESIUM_3D_TILE,
      allowPicking: false,
      asynchronous,
    }))
  }

  private clearBuildingHover = () => {
    if (!this.buildingHoverPosition && !this.buildingHoverFrame && !this.hoveredBuilding) return
    window.cancelAnimationFrame(this.buildingHoverFrame)
    this.buildingHoverFrame = 0
    this.buildingHoverPosition = null
    this.setBuildingHoverOutline(null)
    this.viewer.scene.canvas.style.cursor = ""
  }

  /** 取建筑处的模型表面高度。tileset.getHeight 为毫秒级；未加载处返回 null 待重试 */
  private sampleBuildingHeight(b: BuildingFeature): number | null {
    return this.modelHeightAt(b.centroid[0], b.centroid[1])
  }

  private buildingHeight(b: BuildingFeature): number {
    const cached = this.buildingHeights.get(b.id)
    if (cached !== undefined) return cached
    const h = this.sampleBuildingHeight(b)
    if (h !== null) {
      this.buildingHeights.set(b.id, h)
      return h
    }
    return 0
  }

  private updateBuildingOutlineStyles() {
    if (this.buildingOutlines) {
      this.buildingOutlines.show = this.buildingMode && !(this.buildingClip && this.selectedBuilding !== null)
      this.buildingOutlineStylesDirty = true
      this.applyBuildingOutlineStyles()
    }
  }

  private applyBuildingOutlineStyles = () => {
    const outlines = this.buildingOutlines
    if (!this.buildingOutlineStylesDirty || !outlines?.ready || !outlines.show) return
    this.buildingOutlineStylesDirty = false
    const surveyMode = this.surveyMapIds !== null
    const dimOthers = this.selectedBuilding !== null && this.matchesSurveyFilter(this.selectedBuilding)
    const width = [surveyMode ? 3 : REVIEW_LINE_WIDTH]
    for (const b of this.buildings) {
      const attr = outlines.getGeometryInstanceAttributes(b.id)
      const visible = b.id !== this.selectedBuilding && this.matchesSurveyFilter(b.id)
      attr.show = Cesium.ShowGeometryInstanceAttribute.toValue(visible, attr.show)
      if (!visible) continue
      const color = surveyMode ? SURVEY_COLOR : STATUS_COLORS[this.buildingStatuses.get(b.id) ?? "pending"]
      attr.color = Cesium.ColorGeometryInstanceAttribute.toValue(
        dimOthers ? color.withAlpha(surveyMode ? 0.55 : 0.28) : color, attr.color,
      )
      attr.width = width
    }
    this.scheduleBuildingHover()
  }

  private matchesSurveyFilter(id: string) {
    return this.surveyMapIds === null || this.surveyMapIds.has(id)
  }

  private buildingFocusColor(id: string) {
    return this.surveyMapIds?.has(id) ? SURVEY_COLOR : GOLD
  }

  setSurveyMapBuildings(matches: BuildingFeature[] | null) {
    const previous = this.surveyMapIds
    if ((!matches && !previous) || !this.buildingMode) return
    if (matches && previous?.size === matches.length && matches.every(b => previous.has(b.id))) return
    const selected = this.selectedBuilding && this.buildings.find(b => b.id === this.selectedBuilding)
    const previousColor = selected && this.buildingFocusColor(selected.id)
    this.surveyMapIds = matches ? new Set(matches.map(b => b.id)) : null
    this.clearBuildingHover()
    if (matches && this.selectedBuilding && (!previous || !this.matchesSurveyFilter(this.selectedBuilding))) {
      // 退出单栋预览，让整个普查筛选范围重新可见。
      this.selectBuilding(null)
    } else {
      if (selected && previousColor !== this.buildingFocusColor(selected.id)) this.renderBuildingHighlight(selected)
      this.updateBuildingOutlineStyles()
    }
    if (matches?.length && !this.selectedBuilding) this.flyToSurveyBuildings(matches)
  }

  private flyToSurveyBuildings(matches: BuildingFeature[]) {
    const corners = matches.flatMap(({ bbox }) => [
      Cesium.Cartesian3.fromDegrees(bbox.west, bbox.south),
      Cesium.Cartesian3.fromDegrees(bbox.east, bbox.north),
    ])
    const sphere = Cesium.BoundingSphere.fromPoints(corners)
    const center = Cesium.Cartographic.fromCartesian(sphere.center)
    const lon = Cesium.Math.toDegrees(center.longitude)
    const lat = Cesium.Math.toDegrees(center.latitude)
    sphere.center = Cesium.Cartesian3.fromDegrees(lon, lat, this.modelHeightAt(lon, lat) ?? 0)
    sphere.radius = Math.max(45, sphere.radius * 1.12)
    this.beginFlight(0.85)
    this.viewer.camera.flyToBoundingSphere(sphere, {
      duration: 0.85,
      offset: new Cesium.HeadingPitchRange(this.viewer.camera.heading, Cesium.Math.toRadians(-70), 0),
    })
  }

  /** 建筑审核模式：显示贴合倾斜模型的 CAD 建筑边界。 */
  setBuildingMode(on: boolean) {
    if (this.buildingMode === on) return
    this.buildingMode = on
    if (!on) {
      this.viewer.scene.canvas.removeEventListener("pointermove", this.onBuildingPointerMove)
      this.surveyMapIds = null
      this.clearBuildingHover()
      this.selectedBuilding = null
      window.clearTimeout(this.viewRefineTimer)
      this.removeBuildingHighlight()
      this.cb.onBuildingSelect(null)
    }
    if (on) {
      this.viewer.scene.canvas.addEventListener("pointermove", this.onBuildingPointerMove)
      this.createBuildingOutlines()
    }
    this.updateBuildingOutlineStyles()
    this.applyClip()
    this.applyUnitStyles()
    this.updateWash()
  }

  setBuildingStatuses(statuses: Record<string, BuildingStatus>) {
    this.buildingStatuses = new Map(Object.entries(statuses))
    this.updateBuildingOutlineStyles()
  }

  setBuildingClip(on: boolean) {
    if (this.buildingClip === on) return
    this.clearBuildingHover()
    this.buildingClip = on
    this.updateBuildingOutlineStyles()
    this.applyClip()
    const selected = this.buildings.find((b) => b.id === this.selectedBuilding)
    if (selected) this.flyToBuilding(selected, this.selectedViewHeight, 0.65)
  }

  getSelectedBuilding(): string | null {
    return this.selectedBuilding
  }

  getBuildings(): BuildingFeature[] {
    return this.buildings
  }

  toggleBuilding(id: string) {
    this.selectBuilding(this.selectedBuilding === id ? null : id)
  }

  selectBuilding(id: string | null) {
    const next = id !== null ? this.buildings.find((b) => b.id === id) : null
    const normalized = next ? next.id : null
    if (this.selectedBuilding === normalized) return
    this.clearBuildingHover()
    this.selectedBuilding = normalized
    window.clearTimeout(this.viewRefineTimer)
    this.removeBuildingHighlight()
    if (next) {
      const height = this.buildingHeight(next)
      this.selectedViewHeight = height
      this.flyToBuilding(next, height)
      this.renderBuildingHighlight(next)
      this.scheduleViewRefine(next)
    }
    this.updateBuildingOutlineStyles()
    this.applyClip()
    this.cb.onBuildingSelect(normalized)
  }

  private pickBuildingOutlineId(screen: Cesium.Cartesian2): string | null {
    const picked = this.viewer.scene.pick(screen, 1, 1)
    if (typeof picked?.id === "string" &&
      (picked.primitive === this.buildingOutlines || picked.primitive === this.buildingOutline)) {
      return picked.id
    }
    return null
  }

  private pickBuildingAt(screen: Cesium.Cartesian2): BuildingFeature | null {
    const cartesian = this.pickSurface(screen)
    if (!cartesian) return null
    const carto = Cesium.Cartographic.fromCartesian(cartesian)
    const lon = Cesium.Math.toDegrees(carto.longitude)
    const lat = Cesium.Math.toDegrees(carto.latitude)
    let unhighlighted: BuildingFeature | null = null
    for (const b of this.buildings) {
      if (this.buildingClip && this.selectedBuilding && b.id !== this.selectedBuilding) continue
      const { bbox } = b
      if (lon < bbox.west || lon > bbox.east || lat < bbox.south || lat > bbox.north) continue
      if (!pointInRing(lon, lat, b.ring)) continue
      // CAD 轮廓重叠时优先选中筛选高亮的建筑。
      if (this.matchesSurveyFilter(b.id)) return b
      unhighlighted ??= b
    }
    return unhighlighted
  }

  private flyToBuilding(b: BuildingFeature, height: number, duration = 1.3) {
    // 以模型实际表面高度取景，避免相机目标悬空导致建筑贴到画面边缘
    const positions = b.ring.map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, height + 0.5))
    const sphere = Cesium.BoundingSphere.fromPoints(positions)
    let range = 0
    if (this.buildingClip) {
      range = Math.max(48, Math.min(240, sphere.radius * 3.4))
    } else {
      // range = 0 让 Cesium 按画布短边容纳建筑及周边街巷。
      sphere.radius += BUILDING_CONTEXT_MARGIN_METERS
    }
    this.beginFlight(duration)
    this.viewer.camera.flyToBoundingSphere(sphere, {
      duration,
      offset: new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(this.buildingClip ? -52 : -62), range),
      complete: () => this.scheduleBuildingHover(),
    })
  }

  /** 首帧可能因瓦片未就绪取不到真实高度：相机到位后重采样并微调取景 */
  private scheduleViewRefine(b: BuildingFeature) {
    this.viewRefineAttempts = 0
    const tryRefine = () => {
      if (this.destroyed || this.selectedBuilding !== b.id) return
      this.viewRefineAttempts++
      const h = this.sampleBuildingHeight(b)
      if (h !== null) {
        this.buildingHeights.set(b.id, h)
        if (Math.abs(h - this.selectedViewHeight) > 1.2) {
          this.selectedViewHeight = h
          this.flyToBuilding(b, h, 0.9)
        }
        return
      }
      if (this.viewRefineAttempts < 5) this.viewRefineTimer = window.setTimeout(tryRefine, 1200)
    }
    this.viewRefineTimer = window.setTimeout(tryRefine, 1500)
  }

  private removeBuildingHighlight() {
    if (this.buildingOutline) this.viewer.scene.groundPrimitives.remove(this.buildingOutline)
    this.buildingOutline = null
  }

  /** 取模型表面的实际高度；瓦片尚未加载到该处时返回 null */
  private modelHeightAt(lon: number, lat: number): number | null {
    if (!this.tileset) return null
    try {
      const h = this.tileset.getHeight(Cesium.Cartographic.fromDegrees(lon, lat), this.viewer.scene)
      return h !== undefined && Number.isFinite(h) ? h : null
    } catch {
      return null
    }
  }

  /** 按米级间距把边界折线加密，避免长直线段从一个点的高度“飞”过屋顶 */
  private densifyRing(ring: [number, number][], spacingM: number, maxSamples: number): [number, number][] {
    if (ring.length < 2) return ring.map(([lon, lat]) => [lon, lat] as [number, number])
    const closed = this.samePoint(ring[0], ring[ring.length - 1])
    const count = closed ? ring.length - 1 : ring.length
    const latRad = Cesium.Math.toRadians(ring[0][1])
    const mPerLon = 111320 * Math.cos(latRad)
    const mPerLat = 110540
    const segLen = (a: [number, number], b: [number, number]) =>
      Math.hypot((b[0] - a[0]) * mPerLon, (b[1] - a[1]) * mPerLat)
    let perimeter = 0
    for (let i = 0; i < count; i++) perimeter += segLen(ring[i], ring[(i + 1) % count])
    const step = Math.max(spacingM, perimeter / maxSamples)
    const out: [number, number][] = []
    for (let i = 0; i < count; i++) {
      const a = ring[i]
      const b = ring[(i + 1) % count]
      const parts = Math.max(1, Math.ceil(segLen(a, b) / step))
      for (let s = 0; s < parts; s++) {
        const t = s / parts
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
      }
    }
    if (out.length) out.push([out[0][0], out[0][1]])
    return out
  }

  /**
   * 把采样高度压到地面：先补洞，再取局部低分位数（抑制屋顶高点），最后中值平滑。
   * 旧实现按相邻点逐步限幅，一旦边界跨过屋顶，限幅会形成很长的“坡道”，
   * 描边就悬在空中；局部统计量不会累积误差。
   */
  private surfacePercentileHeights(raw: (number | null)[]): number[] | null {
    const validCount = raw.filter((h): h is number => h !== null).length
    if (validCount < Math.max(3, Math.ceil(raw.length * 0.25))) return null
    const values = raw.map((h) => (h === null ? Number.NaN : h))
    const firstValid = values.findIndex((h) => Number.isFinite(h))
    if (firstValid < 0) return null
    let last = firstValid
    for (let i = firstValid + 1; i < values.length; i++) {
      if (!Number.isFinite(values[i])) continue
      if (i - last > 1) {
        for (let j = last + 1; j < i; j++) {
          values[j] = values[last] + ((values[i] - values[last]) * (j - last)) / (i - last)
        }
      }
      last = i
    }
    for (let i = 0; i < firstValid; i++) values[i] = values[firstValid]
    for (let i = last + 1; i < values.length; i++) values[i] = values[last]
    const w = 3
    const low = values.map((_, i) => {
      const win = values.slice(Math.max(0, i - w), Math.min(values.length, i + w + 1)).sort((a, b) => a - b)
      return win[Math.floor((win.length - 1) * 0.2)]
    })
    return low.map((_, i) => {
      const win = low.slice(Math.max(0, i - 1), Math.min(low.length, i + 2)).sort((a, b) => a - b)
      return win[Math.floor(win.length / 2)]
    })
  }

  /** 沿边界贴模型表面生成折线坐标；瓦片未就绪时返回 null，等加载完成再补绘 */
  private *sampleBoundaryPositions(
    ring: [number, number][],
    spacingM: number,
    maxSamples: number,
    lift: number,
  ): OutlineSamples {
    if (!this.tileset) return null
    const dense = this.densifyRing(ring, spacingM, maxSamples)
    if (dense.length < 3) return null
    const raw: (number | null)[] = []
    for (const [lon, lat] of dense) {
      raw.push(this.modelHeightAt(lon, lat))
      yield
    }
    const heights = this.surfacePercentileHeights(raw)
    if (!heights) return null
    const positions = dense.map(([lon, lat], i) => Cesium.Cartesian3.fromDegrees(lon, lat, heights[i] + lift))
    // 首尾是同一个点，但两端的分位窗口不同，必须强制合并，否则接缝处会出现一条竖线
    if (positions.length > 2 && this.samePoint(dense[0], dense[dense.length - 1])) {
      positions[positions.length - 1] = positions[0]
    }
    return positions
  }

  private samplesForFrame(samples: OutlineSamples) {
    const deadline = performance.now() + OUTLINE_FRAME_BUDGET_MS
    let result = samples.next()
    while (!result.done && performance.now() < deadline) result = samples.next()
    return result
  }

  /** 瓦片调度完成后重贴描边（相机移动会换 LOD，表面高度会变） */
  private scheduleOutlineRefresh(delay = 350) {
    window.clearTimeout(this.outlineRefreshTimer)
    this.outlineRefreshTimer = window.setTimeout(() => {
      if (this.destroyed) return
      if (this.selected !== null) {
        this.renderSelectedUnitOutline(this.units.find((x) => x.unit === this.selected) ?? null)
      }
    }, delay)
  }

  private renderBuildingHighlight(b: BuildingFeature) {
    this.removeBuildingHighlight()
    this.buildingOutline = this.viewer.scene.groundPrimitives.add(new Cesium.GroundPolylinePrimitive({
      geometryInstances: this.buildingOutlineInstance(b, this.outlineWidth, this.buildingFocusColor(b.id)),
      appearance: new Cesium.PolylineColorAppearance(),
      classificationType: Cesium.ClassificationType.CESIUM_3D_TILE,
    }))
  }

  private async tryLoadTileset() {
    const params = new URLSearchParams(window.location.search)
    const override = params.get("tileset")
    const url = override ?? TILESET_PATH
    this.loadStartAt = performance.now()
    this.tilesLoaded = 0
    this.lastPending = 0
    this.lastProcessing = 0
    this.loadPhase = "connecting"
    this.emitTilesetProgress()
    this.cb.onTilesetStatus("loading")
    try {
      const tileset = await Cesium.Cesium3DTileset.fromUrl(url, {
        enableCollision: false,
        maximumScreenSpaceError: TILESET_MAX_SSE,
        cacheBytes: TILESET_CACHE_BYTES,
        maximumCacheOverflowBytes: TILESET_MAX_CACHE_OVERFLOW_BYTES,
        // 父层先出来，再跳过中间层，直接补近景需要的细瓦片
        skipLevelOfDetail: TILESET_SKIP_LOD,
        baseScreenSpaceError: 1024,
        skipScreenSpaceErrorFactor: 16,
        skipLevels: 1,
        immediatelyLoadDesiredLevelOfDetail: false,
        loadSiblings: false,
        cullWithChildrenBounds: true,
        dynamicScreenSpaceError: true,
        dynamicScreenSpaceErrorFactor: 4,
        foveatedScreenSpaceError: true,
        foveatedConeSize: 0.3,
        progressiveResolutionHeightFraction: 0.5,
        cullRequestsWhileMoving: true,
      })
      if (this.destroyed) {
        tileset.destroy()
        return
      }
      this.tileset = tileset
      if (this.cameraMoving) tileset.maximumScreenSpaceError = MOVING_TILESET_SSE
      // 倾斜摄影贴图本身已带光照，再乘环境光会发白
      tileset.imageBasedLighting.imageBasedLightingFactor = new Cesium.Cartesian2(0, 0)
      this.loadPhase = "loading"
      this.viewer.scene.primitives.add(tileset)
      tileset.loadProgress.addEventListener(this.handleLoadProgress)
      tileset.tileLoad.addEventListener(this.handleTileLoad)
      tileset.initialTilesLoaded.addEventListener(this.handleInitialTilesLoaded)
      tileset.allTilesLoaded.addEventListener(this.handleAllTilesLoaded)
      this.emitTilesetProgress()
      this.applyZOffset()
      this.applyOpacity()
      this.applyClip()
      this.cb.onTilesetStatus("ready")
      if (this.selected === null && !this.selectedBuilding && !this.surveyMapIds?.size) this.flyCity(1.8)
      if (this.selected !== null) {
        this.renderSelectedUnitOutline(this.units.find((x) => x.unit === this.selected) ?? null)
      }
    } catch (err) {
      console.error("三维模型加载失败", err)
      this.loadPhase = "error"
        this.emitTilesetProgress()
      if (!this.destroyed) this.cb.onTilesetStatus("missing")
    }
  }

  private loadingPercent(): number {
    if (this.loadPhase === "done") return 100
    if (!this.tileset) return 0
    // 无法预知瓦片总数，用已接收瓦片数估算；initialTilesLoaded 时才到 100%
    const eased = 1 - Math.exp(-this.tilesLoaded / 24)
    return Math.min(95, Math.round(10 + 85 * eased))
  }

  private emitTilesetProgress() {
    if (this.destroyed) return
    const percent = this.loadPhase === "done" ? 100 : this.loadingPercent()
    this.cb.onTilesetProgress({
      phase: this.loadPhase,
      percent,
      loaded: this.tilesLoaded,
      pending: this.lastPending,
      processing: this.lastProcessing,
      elapsedMs: this.loadStartAt ? performance.now() - this.loadStartAt : 0,
    })
  }

  private handleLoadProgress = (pending: number, processing: number) => {
    this.lastPending = pending
    this.lastProcessing = processing
    const now = performance.now()
    if (now - this.lastProgressEmit >= 200 || (pending === 0 && processing === 0)) {
      this.lastProgressEmit = now
      this.cb.onTileProgress(pending, processing)
    }
    if (now - this.loadProgressEmit >= 250) {
      this.loadProgressEmit = now
      this.emitTilesetProgress()
    }
  }

  private handleTileLoad = () => {
    this.tilesLoaded++
    const now = performance.now()
    if (now - this.loadProgressEmit >= 200) {
      this.loadProgressEmit = now
      this.emitTilesetProgress()
    }
  }

  private handleInitialTilesLoaded = () => {
    this.finishTilesetLoading()
    this.scheduleOutlineRefresh(150)
  }

  private handleAllTilesLoaded = () => {
    if (this.loadPhase !== "done" && this.tilesLoaded > 0) this.finishTilesetLoading()
    // 相机移动会切换 LOD，表面高度变化后重贴描边
    this.scheduleOutlineRefresh(350)
  }

  private finishTilesetLoading() {
    if (this.loadPhase === "done") return
    this.loadPhase = "done"
    this.emitTilesetProgress()
  }

  /** 重试加载瓦片（转换完成后调用） */
  reloadTileset() {
    if (this.tileset) return
    void this.tryLoadTileset()
  }

  private ringPositions(u: UnitFeature, height = 0): Cesium.Cartesian3[] {
    return u.ring.map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat, height))
  }

  private currentBuildingClip: number[][][] = []

  setCurrentBuildingClip(rings: number[][][]) {
    this.currentBuildingClip = rings
    this.applyClip()
  }

  /** 裁剪范围优先取当前单体，其次取选中单元。 */
  private applyClip() {
    if (!this.tileset) return
    const preview =
      this.buildingMode && this.buildingClip && this.selectedBuilding !== null
        ? this.buildings.find((b) => b.id === this.selectedBuilding)
        : null
    const unit = !this.buildingMode && this.clipEnabled && this.selected !== null
      ? this.units.find((x) => x.unit === this.selected)
      : null
    const rings = this.currentBuildingClip.length ? this.currentBuildingClip : preview
      ? [preview.ring] : unit ? unitParts(unit).map(([outer]) => outer) : []
    if (!rings.length) {
      if (this.clipColl) this.clipColl.enabled = false
      return
    }
    if (!this.clipColl) {
      this.clipColl = new Cesium.ClippingPolygonCollection({ inverse: true })
      this.tileset.clippingPolygons = this.clipColl
    }
    this.clipColl.removeAll()
    for (const ring of rings) {
      this.clipColl.add(new Cesium.ClippingPolygon({
        positions: ring.map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat)),
      }))
    }
    this.clipColl.enabled = true
  }

  /** 有选中单元、且没有裁剪/建筑审核时，压暗其余单元 */
  private isHighlightMode() {
    return this.selected !== null && !this.clipEnabled && !this.buildingMode && !this.currentRoofLayer
  }

  /**
   * 未选中分界线贴模型表面。
   * 模型比椭球低约 20 米，贴地分类会把线画到屋顶上方，所以改用表面采样高度。
   */
  private *sampleDimmedOutline(u: UnitFeature): OutlineSamples {
    let hit = 0
    const n = u.ring.length
    for (let i = 0; i < Math.min(6, n); i++) {
      const [lon, lat] = u.ring[Math.floor((i * n) / 6)]
      if (this.modelHeightAt(lon, lat) !== null) hit++
      yield
    }
    if (hit < 2) return null
    return yield* this.sampleBoundaryPositions(u.ring, 6, 80, 0.2)
  }

  private unitOutlineSpec(u: UnitFeature) {
    const dimmed = this.isHighlightMode() && u.unit !== this.selected
    if (dimmed) {
      const draped = this.dimOutlineCache.get(u.unit)
      if (draped) {
        return {
          positions: draped,
          clamp: false,
          classification: Cesium.ClassificationType.BOTH,
          arc: Cesium.ArcType.NONE,
          show: true,
        }
      }
      // 表面高度分帧采样，采样完成前先不画，避免贴地线悬在模型上方
      return {
        positions: this.ringPositions(u, 0),
        clamp: false,
        classification: Cesium.ClassificationType.BOTH,
        arc: Cesium.ArcType.NONE,
        show: false,
      }
    }
    return {
      positions: this.ringPositions(u, 0),
      clamp: true,
      classification: Cesium.ClassificationType.BOTH,
      arc: Cesium.ArcType.GEODESIC,
      show: true,
    }
  }

  /** 分帧采样未选中单元，相机移动时保留已画好的线并暂停采样 */
  private ensureDimOutlinePump() {
    if (this.dimPump || !this.isHighlightMode()) return
    let job: { unit: UnitFeature; ring: UnitFeature["ring"]; samples: OutlineSamples } | null = null
    const step = () => {
      this.dimPump = 0
      if (this.destroyed || !this.isHighlightMode()) return
      if (this.cameraMoving || this.selectedOutlineFrame) {
        this.dimPump = window.requestAnimationFrame(step)
        return
      }
      if (job && (job.unit.unit === this.selected || job.unit.ring !== job.ring || !this.units.includes(job.unit))) {
        job = null
      }
      const now = performance.now()
      const next = job?.unit ?? this.units.find(
        (u) => u.unit !== this.selected && !this.dimOutlineCache.has(u.unit) && (this.dimOutlineRetry.get(u.unit) ?? 0) <= now,
      )
      if (!next) {
        const waiting = this.units.some((u) => u.unit !== this.selected && !this.dimOutlineCache.has(u.unit))
        if (waiting) this.dimPump = window.requestAnimationFrame(step)
        return
      }
      job ??= { unit: next, ring: next.ring, samples: this.sampleDimmedOutline(next) }
      const result = this.samplesForFrame(job.samples)
      if (!result.done) {
        this.dimPump = window.requestAnimationFrame(step)
        return
      }
      job = null
      const draped = result.value
      if (draped) {
        this.dimOutlineCache.set(next.unit, draped)
        this.dimOutlineRetry.delete(next.unit)
        const o = this.outlines.get(next.unit)
        if (o?.polyline) {
          o.show = true
          o.polyline.positions = new Cesium.ConstantProperty(draped)
          o.polyline.clampToGround = new Cesium.ConstantProperty(false)
          o.polyline.arcType = new Cesium.ConstantProperty(Cesium.ArcType.NONE)
        }
      } else {
        this.dimOutlineRetry.set(next.unit, now + 2000)
      }
      this.dimPump = window.requestAnimationFrame(step)
    }
    this.dimPump = window.requestAnimationFrame(step)
  }

  /** 选中态配色：选中单元用金色描边、不加填充（保留原始贴图）；其余单元压暗，但编号和分界线保持可读 */
  private applyUnitStyles() {
    const highlight = this.isHighlightMode()
    const muted = highlight || this.buildingMode
    for (const u of this.units) {
      const showDistrict = !!this.currentRoofLayer
      const isSel = u.unit === this.selected
      const dimmed = highlight && !isSel
      const o = this.outlines.get(u.unit)
      const f = this.fills.get(u.unit)
      const l = this.labels.get(u.unit)
      const outlineCss = isSel ? SELECT_OUTLINE_COLOR : dimmed ? DIM_OUTLINE_COLOR : muted ? "#8f959b" : GRADE_COLOR[u.grade]
      const fillCss = isSel ? SELECT_OUTLINE_COLOR : dimmed ? "#141a1e" : muted ? "#8f959b" : GRADE_COLOR[u.grade]
      const outlineColor = Cesium.Color.fromCssColorString(outlineCss)
      const fillColor = Cesium.Color.fromCssColorString(fillCss)
      if (o?.polyline) {
        const spec = this.unitOutlineSpec(u)
        o.show = spec.show
        o.polyline.positions = new Cesium.ConstantProperty(spec.positions)
        o.polyline.clampToGround = new Cesium.ConstantProperty(spec.clamp)
        o.polyline.classificationType = new Cesium.ConstantProperty(spec.classification)
        o.polyline.arcType = new Cesium.ConstantProperty(spec.arc)
        o.polyline.material = this.buildingMode || showDistrict
          ? new Cesium.PolylineOutlineMaterialProperty({
              color: isSel ? GOLD : REVIEW_UNIT_BOUNDARY_COLOR,
              outlineColor: REVIEW_UNIT_BOUNDARY_STROKE,
              outlineWidth: 2,
            })
          : new Cesium.ColorMaterialProperty(outlineColor.withAlpha(isSel || dimmed ? 1 : 0.95))
        o.polyline.width = new Cesium.ConstantProperty(
          showDistrict ? (isSel ? REVIEW_UNIT_BOUNDARY_WIDTH : 3) : this.buildingMode ? REVIEW_UNIT_BOUNDARY_WIDTH : isSel ? this.outlineWidth : dimmed ? DIM_OUTLINE_WIDTH : 1.6,
        )
        o.polyline.depthFailMaterial = new Cesium.ColorMaterialProperty(
          outlineColor.withAlpha(isSel ? 0.85 : 0),
        )
        for (const extra of this.additionalUnitOutlines.get(u.unit) ?? []) {
          extra.polyline!.material = o.polyline.material
          extra.polyline!.width = o.polyline.width
          extra.polyline!.classificationType = new Cesium.ConstantProperty(Cesium.ClassificationType.BOTH)
        }
      }
      if (f) {
        // 选中单元隐藏填充；只有「体量预览」时才显示金色体量
        f.show = !showDistrict && (!isSel || this.extruded)
        const alpha = this.buildingMode
          ? 0.05
          : this.extruded
            ? isSel
              ? 0.22
              : muted
                ? 0.2
                : 0.5
            : dimmed
              ? 0.1
              : muted
                ? 0.12
                : 0.26
        f.polygon!.extrudedHeight = this.extruded ? new Cesium.ConstantProperty(26) : undefined
        f.polygon!.material = new Cesium.ColorMaterialProperty(fillColor.withAlpha(alpha))
        for (const extra of this.additionalUnitFills.get(u.unit) ?? []) {
          extra.show = f.show
          extra.polygon!.extrudedHeight = f.polygon!.extrudedHeight
          extra.polygon!.material = f.polygon!.material
        }
      }
      if (l?.billboard) {
        l.show = !this.buildingMode && (this.selected === null || isSel)
        if (l.show) l.billboard.image = new Cesium.ConstantProperty(districtBadge(u.unit, isSel ? "selected" : "normal"))
      }
    }
    if (highlight) this.ensureDimOutlinePump()
    else if (this.dimPump) {
      window.cancelAnimationFrame(this.dimPump)
      this.dimPump = 0
    }
  }

  /** 选中高亮时用深色分类面压暗选中单元以外的模型；选中范围留空，原贴图亮度不变 */
  private updateWash() {
    if (this.wash) {
      this.viewer.entities.remove(this.wash)
      this.wash = null
    }
    if (this.editMode || this.buildingMode || this.currentRoofLayer || this.selected === null || this.clipEnabled) return
    const u = this.units.find((x) => x.unit === this.selected)
    if (!u) return
    const d = 0.15
    const outer = Cesium.Cartesian3.fromDegreesArray([
      HOME_CENTER.lon - d, HOME_CENTER.lat - d,
      HOME_CENTER.lon + d, HOME_CENTER.lat - d,
      HOME_CENTER.lon + d, HOME_CENTER.lat + d,
      HOME_CENTER.lon - d, HOME_CENTER.lat + d,
    ])
    this.wash = this.viewer.entities.add({
      id: "highlight-wash",
      polygon: {
        hierarchy: new Cesium.PolygonHierarchy(outer,unitParts(u).map(part => this.unitPolygonHierarchy(part))),
        material: Cesium.Color.fromCssColorString(WASH_COLOR).withAlpha(WASH_ALPHA),
        outline: false,
        classificationType: Cesium.ClassificationType.BOTH,
      },
    })
  }

  /** 从屏幕坐标拾取单元：优先实体，其次按地面点做多边形包含判断 */
  private pickUnitAt(screen: Cesium.Cartesian2, district?: UnitFeature, surface?: Cesium.Cartesian3 | null): number | null {
    const id = this.viewer.scene.pick(screen)?.id
    if (id instanceof Cesium.Entity) {
      const value = id.properties?.unit?.getValue()
      if (typeof value === "number" && (!district || district.unit === value)) return value
    }
    const cartesian = surface === undefined ? this.pickSurface(screen) : surface
    if (!cartesian) return null
    const carto = Cesium.Cartographic.fromCartesian(cartesian)
    const lon = Cesium.Math.toDegrees(carto.longitude)
    const lat = Cesium.Math.toDegrees(carto.latitude)
    if (district) return pointInUnit(lon, lat, district) ? district.unit : null
    return this.units.find(u => pointInUnit(lon, lat, u))?.unit ?? null
  }

  /* ---------------- 边界编辑 ---------------- */

  private pickGroundPosition(screen: Cesium.Cartesian2): Cesium.Cartesian3 | null {
    const scene = this.viewer.scene
    let cartesian: Cesium.Cartesian3 | undefined
    try {
      cartesian = scene.pickPosition(screen)
    } catch {
      cartesian = undefined
    }
    if (!Cesium.defined(cartesian)) {
      cartesian = this.viewer.camera.pickEllipsoid(screen, Cesium.Ellipsoid.WGS84)
    }
    return cartesian ?? null
  }

  private snapshotUnits(): UnitFeature[] {
    return this.units.map((u) => ({
      ...u,
      ring: u.ring.map(([lon, lat]) => [lon, lat] as [number, number]),
      centroid: [u.centroid[0], u.centroid[1]] as [number, number],
      bbox: { ...u.bbox },
    }))
  }

  private editState(): EditState {
    return { editMode: this.editMode, drawing: this.drawing, selected: this.selected }
  }

  private refreshUnitGeometry(u: UnitFeature) {
    if (this.districtView?.unit === u) this.districtView = undefined
    this.dimOutlineCache.delete(u.unit)
    this.dimOutlineRetry.delete(u.unit)
    const positions = this.ringPositions(u)
    const f = this.fills.get(u.unit)
    if (f?.polygon) {
      f.polygon.hierarchy = new Cesium.ConstantProperty(new Cesium.PolygonHierarchy(positions))
    }
    const o = this.outlines.get(u.unit)
    if (o?.polyline) {
      const spec = this.unitOutlineSpec(u)
      o.show = spec.show
      o.polyline.positions = new Cesium.ConstantProperty(spec.positions)
      o.polyline.clampToGround = new Cesium.ConstantProperty(spec.clamp)
      o.polyline.classificationType = new Cesium.ConstantProperty(spec.classification)
      o.polyline.arcType = new Cesium.ConstantProperty(spec.arc)
    }
    const l = this.labels.get(u.unit)
    if (l) l.position = new Cesium.ConstantPositionProperty(Cesium.Cartesian3.fromDegrees(u.centroid[0], u.centroid[1]))
  }

  private clearVertices() {
    for (const e of this.vertexEntities) this.viewer.entities.remove(e)
    this.vertexEntities = []
  }

  /** 顶点贴到模型/地表实际高度，避免悬空 */
  private surfacePosition(lon: number, lat: number): Cesium.Cartesian3 {
    const carto = Cesium.Cartographic.fromDegrees(lon, lat)
    try {
      const h = this.viewer.scene.sampleHeight(carto)
      if (h !== undefined && Number.isFinite(h)) {
        return Cesium.Cartesian3.fromRadians(carto.longitude, carto.latitude, h + 0.25)
      }
    } catch {
      // 模型该处尚未渲染时回退到高程偏移
    }
    return Cesium.Cartesian3.fromDegrees(lon, lat, this.zOffset + 0.5)
  }

  private rebuildVertices() {
    this.clearVertices()
    if (!this.editMode || this.drawing || this.selected === null) return
    const u = this.units.find((x) => x.unit === this.selected)
    if (!u) return
    const pts = u.ring.slice(0, -1)
    pts.forEach(([lon, lat], index) => {
      this.vertexEntities.push(
        this.viewer.entities.add({
          position: this.surfacePosition(lon, lat),
          properties: { editVertex: index, editUnit: u.unit },
          point: {
            pixelSize: 12,
            color: Cesium.Color.WHITE,
            outlineColor: Cesium.Color.fromCssColorString(SELECT_COLOR),
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        }),
      )
    })
  }

  private samePoint(a: [number, number], b: [number, number]) {
    const tol = 2e-6
    return Math.abs(a[0] - b[0]) < tol && Math.abs(a[1] - b[1]) < tol
  }

  /** 与当前顶点重合的其他单元顶点（共享边界） */
  private sharedVertices(unit: number, index: number): { unit: number; index: number }[] {
    const u = this.units.find((x) => x.unit === unit)
    if (!u) return []
    const pos = u.ring[index]
    const out: { unit: number; index: number }[] = []
    for (const v of this.units) {
      if (v.unit === unit) continue
      const open = v.ring.length - 1
      for (let i = 0; i < open; i++) {
        if (this.samePoint(v.ring[i], pos)) out.push({ unit: v.unit, index: i })
      }
    }
    return out
  }

  /** 与给定线段两端点重合的相邻单元线段 */
  private sharedSegments(unit: number, a: [number, number], b: [number, number]): { unit: number; index: number }[] {
    const out: { unit: number; index: number }[] = []
    for (const v of this.units) {
      if (v.unit === unit) continue
      const open = v.ring.length - 1
      for (let i = 0; i < open; i++) {
        const c = v.ring[i]
        const d = v.ring[(i + 1) % open]
        if ((this.samePoint(a, c) && this.samePoint(b, d)) || (this.samePoint(a, d) && this.samePoint(b, c))) {
          out.push({ unit: v.unit, index: i })
        }
      }
    }
    return out
  }

  private pushUndo(units: number[]) {
    const metas = [...new Set(units)].map((unit) => {
      const u = this.units.find((x) => x.unit === unit)
      return u ? { unit, ring: u.ring.map(([lon, lat]) => [lon, lat] as [number, number]) } : null
    })
    this.undoStack.push(metas.filter((m): m is { unit: number; ring: [number, number][] } => m !== null))
    if (this.undoStack.length > 80) this.undoStack.shift()
  }

  undo() {
    const snap = this.undoStack.pop()
    if (!snap) return
    for (const { unit, ring } of snap) {
      const u = this.units.find((x) => x.unit === unit)
      if (u) u.ring = normalizeRing(ring)
    }
    this.finalizeUnits(snap.map((s) => s.unit))
  }

  private finalizeUnits(units: number[]) {
    for (const unit of new Set(units)) {
      const u = this.units.find((x) => x.unit === unit)
      if (!u) continue
      u.ring = normalizeRing(u.ring)
      Object.assign(u, computeUnitMetrics(u.ring))
      this.refreshUnitGeometry(u)
    }
    if (this.clipEnabled) this.applyClip()
    if (this.selected !== null && units.includes(this.selected)) {
      this.renderSelectedUnitOutline(this.units.find((u) => u.unit === this.selected) ?? null)
    }
    this.rebuildVertices()
    this.applyUnitStyles()
    this.updateWash()
    this.cb.onUnitsChanged(this.snapshotUnits())
  }

  private setRingPoint(u: UnitFeature, index: number, lon: number, lat: number) {
    const open = u.ring.length - 1
    if (index < 0 || index >= open) return
    u.ring[index] = [lon, lat]
    if (index === 0) u.ring[open] = [lon, lat]
  }

  private beginDragGroup(index: number) {
    if (this.selected === null) return
    this.dragGroup = [{ unit: this.selected, index }, ...this.sharedVertices(this.selected, index)]
    this.pushUndo(this.dragGroup.map((g) => g.unit))
  }

  private updateDrag(screen: Cesium.Cartesian2) {
    if (this.dragIndex === null || !this.dragGroup.length) return
    const cart = this.pickGroundPosition(screen)
    if (!cart) return
    const carto = Cesium.Cartographic.fromCartesian(cart)
    const lon = Cesium.Math.toDegrees(carto.longitude)
    const lat = Cesium.Math.toDegrees(carto.latitude)
    for (const g of this.dragGroup) {
      const u = this.units.find((x) => x.unit === g.unit)
      if (!u) continue
      this.setRingPoint(u, g.index, lon, lat)
      this.refreshUnitGeometry(u)
    }
    const v = this.vertexEntities[this.dragIndex]
    if (v) v.position = new Cesium.ConstantPositionProperty(this.surfacePosition(lon, lat))
  }

  private commitDragGroup() {
    if (!this.dragGroup.length) return
    const units = this.dragGroup.map((g) => g.unit)
    this.dragGroup = []
    this.finalizeUnits(units)
    if (this.selected !== null) this.applyClip()
  }

  /** 按屏幕距离找最近的顶点（顶点会被地面填充遮挡，不能依赖 scene.pick） */
  private nearestVertex(screen: Cesium.Cartesian2): number | null {
    if (!this.vertexEntities.length) return null
    const now = this.viewer.clock.currentTime
    const rect = this.viewer.scene.canvas.getBoundingClientRect()
    const sx = screen.x + rect.left
    const sy = screen.y + rect.top
    let best = { index: -1, dist: 18 }
    this.vertexEntities.forEach((e, index) => {
      const position = e.position?.getValue(now)
      if (!position) return
      const w = Cesium.SceneTransforms.worldToWindowCoordinates(this.viewer.scene, position)
      if (!w) return
      const dist = Math.hypot(sx - w.x, sy - w.y)
      if (dist < best.dist) best = { index, dist }
    })
    return best.index >= 0 ? best.index : null
  }

  private addVertexAtPoint(screen: Cesium.Cartesian2) {
    if (this.selected === null) return
    const u = this.units.find((x) => x.unit === this.selected)
    if (!u) return
    const pts = u.ring.slice(0, -1)
    if (pts.length < 3 || this.vertexEntities.length !== pts.length) return
    const now = this.viewer.clock.currentTime
    // 事件坐标相对画布；worldToWindowCoordinates 返回页面坐标，需补齐画布偏移
    const rect = this.viewer.scene.canvas.getBoundingClientRect()
    const sx = screen.x + rect.left
    const sy = screen.y + rect.top
    let best = { index: -1, t: 0, dist: Number.POSITIVE_INFINITY }
    for (let i = 0; i < pts.length; i++) {
      const a = this.vertexEntities[i]?.position?.getValue(now)
      const b = this.vertexEntities[(i + 1) % pts.length]?.position?.getValue(now)
      if (!a || !b) continue
      const w1 = Cesium.SceneTransforms.worldToWindowCoordinates(this.viewer.scene, a)
      const w2 = Cesium.SceneTransforms.worldToWindowCoordinates(this.viewer.scene, b)
      if (!w1 || !w2) continue
      const vx = w2.x - w1.x
      const vy = w2.y - w1.y
      const len2 = vx * vx + vy * vy
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((sx - w1.x) * vx + (sy - w1.y) * vy) / len2))
      const dist = Math.hypot(sx - (w1.x + vx * t), sy - (w1.y + vy * t))
      if (dist < best.dist) best = { index: i, t, dist }
    }
    // 只在贴近边界线、且不落在端点附近时插点
    if (best.index < 0 || best.dist > 14 || best.t < 0.02 || best.t > 0.98) return
    const a = pts[best.index]
    const b = pts[(best.index + 1) % pts.length]
    const point: [number, number] = [a[0] + (b[0] - a[0]) * best.t, a[1] + (b[1] - a[1]) * best.t]
    const shared = this.sharedSegments(u.unit, a, b)
    this.pushUndo([u.unit, ...shared.map((s) => s.unit)])
    pts.splice(best.index + 1, 0, point)
    u.ring = normalizeRing(pts)
    for (const s of shared) {
      const v = this.units.find((x) => x.unit === s.unit)
      if (!v) continue
      const vp = v.ring.slice(0, -1)
      vp.splice(s.index + 1, 0, [point[0], point[1]])
      v.ring = normalizeRing(vp)
    }
    this.finalizeUnits([u.unit, ...shared.map((s) => s.unit)])
  }

  private deleteVertexAt(screen: Cesium.Cartesian2) {
    if (this.selected === null) return
    const index = this.nearestVertex(screen)
    if (index === null) return
    const u = this.units.find((x) => x.unit === this.selected)
    if (!u) return
    if (u.ring.length - 1 <= 3) return
    const group = [{ unit: u.unit, index }, ...this.sharedVertices(u.unit, index)]
    this.pushUndo(group.map((g) => g.unit))
    for (const g of group) {
      const v = this.units.find((x) => x.unit === g.unit)
      if (!v) continue
      const vp = v.ring.slice(0, -1)
      if (vp.length <= 3) continue
      vp.splice(g.index, 1)
      v.ring = normalizeRing(vp)
    }
    this.finalizeUnits(group.map((g) => g.unit))
  }

  setEditTool(tool: "drag" | "add" | "delete") {
    this.editTool = tool
    this.rebuildVertices()
  }

  setEditMode(on: boolean) {
    if (this.editMode === on) return
    this.editMode = on
    if (!on) {
      this.cancelDrawing()
      this.dragIndex = null
      this.viewer.scene.screenSpaceCameraController.enableRotate = true
    }
    this.clearVertices()
    this.rebuildVertices()
    this.applyUnitStyles()
    this.updateWash()
    this.cb.onEditState(this.editState())
  }

  startDrawing() {
    if (!this.editMode) this.setEditMode(true)
    this.drawing = true
    this.drawPoints = []
    this.clearDrawEntities()
    this.updateWash()
    this.cb.onEditState(this.editState())
  }

  private addDrawPoint(screen: Cesium.Cartesian2) {
    const cart = this.pickGroundPosition(screen)
    if (!cart) return
    const carto = Cesium.Cartographic.fromCartesian(cart)
    this.drawPoints.push([Cesium.Math.toDegrees(carto.longitude), Cesium.Math.toDegrees(carto.latitude)])
    this.drawPointEntities.push(
      this.viewer.entities.add({
        position: Cesium.Cartesian3.fromDegrees(this.drawPoints[this.drawPoints.length - 1][0], this.drawPoints[this.drawPoints.length - 1][1], this.zOffset + 0.8),
        point: {
          pixelSize: 9,
          color: Cesium.Color.fromCssColorString(SELECT_COLOR),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      }),
    )
    this.updateDrawPreview()
  }

  private updateDrawPreview(screen?: Cesium.Cartesian2) {
    const cursor = screen ? this.pickGroundPosition(screen) : null
    const cursorPt = cursor ? Cesium.Cartographic.fromCartesian(cursor) : null
    const pts = [...this.drawPoints]
    if (cursorPt) pts.push([Cesium.Math.toDegrees(cursorPt.longitude), Cesium.Math.toDegrees(cursorPt.latitude)])
    if (pts.length < 2) return
    const positions = pts.map(([lon, lat]) => Cesium.Cartesian3.fromDegrees(lon, lat))
    if (!this.drawPolyline) {
      this.drawPolyline = this.viewer.entities.add({
        polyline: {
          positions,
          width: 2,
          material: Cesium.Color.fromCssColorString(SELECT_COLOR),
          clampToGround: true,
        },
      })
    } else {
      this.drawPolyline.polyline!.positions = new Cesium.ConstantProperty(positions)
    }
    if (pts.length >= 3) {
      const hierarchy = new Cesium.PolygonHierarchy(positions)
      if (!this.drawPolygon) {
        this.drawPolygon = this.viewer.entities.add({
          polygon: {
            hierarchy,
            material: Cesium.Color.fromCssColorString(SELECT_COLOR).withAlpha(0.18),
            outline: false,
          },
        })
      } else {
        this.drawPolygon.polygon!.hierarchy = new Cesium.ConstantProperty(hierarchy)
      }
    }
  }

  private clearDrawEntities() {
    if (this.drawPolyline) this.viewer.entities.remove(this.drawPolyline)
    if (this.drawPolygon) this.viewer.entities.remove(this.drawPolygon)
    for (const e of this.drawPointEntities) this.viewer.entities.remove(e)
    this.drawPolyline = null
    this.drawPolygon = null
    this.drawPointEntities = []
  }

  finishDrawing() {
    if (!this.drawing) return
    if (this.drawPoints.length < 3) {
      this.cancelDrawing()
      return
    }
    const unit = this.units.reduce((m, u) => Math.max(m, u.unit), 0) + 1
    const ring = normalizeRing(this.drawPoints)
    const u: UnitFeature = {
      unit,
      name: `${String(unit).padStart(2, "0")}单元`,
      grade: 3,
      ring,
      ...computeUnitMetrics(ring),
    }
    this.units.push(u)
    this.createUnitEntities(u)
    this.drawing = false
    this.drawPoints = []
    this.clearDrawEntities()
    this.selected = null
    this.selectUnit(unit)
    this.applyUnitStyles()
    this.updateWash()
    this.rebuildVertices()
    this.cb.onUnitsChanged(this.snapshotUnits())
    this.cb.onEditState(this.editState())
  }

  cancelDrawing() {
    this.drawing = false
    this.drawPoints = []
    this.clearDrawEntities()
    this.cb.onEditState(this.editState())
  }

  saveEdits() {
    storeUnits(this.units)
    this.cb.onUnitsChanged(this.snapshotUnits())
  }

  async revertEdits() {
    this.removeAllUnitEntities()
    this.units = loadStoredUnits() ?? (await loadUnits(UNITS_URL))
    this.selected = null
    this.renderSelectedUnitOutline(null)
    this.drawing = false
    this.clearDrawEntities()
    this.addUnitEntities()
    this.applyUnitStyles()
    this.updateWash()
    this.rebuildVertices()
    this.cb.onUnitsChanged(this.snapshotUnits())
    this.cb.onSelectChange(null)
    this.cb.onEditState(this.editState())
  }

  async resetUnits() {
    clearStoredUnits()
    await this.revertEdits()
  }

  deleteSelectedUnit() {
    if (this.selected === null) return
    const unit = this.selected
    this.units = this.units.filter((u) => u.unit !== unit)
    this.removeUnitEntities(unit)
    this.selected = null
    this.renderSelectedUnitOutline(null)
    this.applyClip()
    this.applyUnitStyles()
    this.updateWash()
    this.rebuildVertices()
    this.cb.onUnitsChanged(this.snapshotUnits())
    this.cb.onSelectChange(null)
  }

  exportUnitsJson(): string {
    return JSON.stringify(unitsToGeoJson(this.units), null, 2)
  }

  private removeAllUnitEntities() {
    this.dimOutlineCache.clear()
    this.dimOutlineRetry.clear()
    window.cancelAnimationFrame(this.dimPump)
    this.dimPump = 0
    for (const e of [...this.fills.values(), ...this.outlines.values(), ...this.labels.values(),
      ...[...this.additionalUnitFills.values()].flat(), ...[...this.additionalUnitOutlines.values()].flat()]) {
      this.viewer.entities.remove(e)
    }
    this.fills.clear()
    this.outlines.clear()
    this.labels.clear()
    this.additionalUnitFills.clear()
    this.additionalUnitOutlines.clear()
    this.clearVertices()
  }

  private removeUnitEntities(unit: number) {
    this.dimOutlineCache.delete(unit)
    this.dimOutlineRetry.delete(unit)
    for (const map of [this.fills, this.outlines, this.labels]) {
      const entity = map.get(unit)
      if (entity) this.viewer.entities.remove(entity)
      map.delete(unit)
    }
    for (const map of [this.additionalUnitFills, this.additionalUnitOutlines]) {
      for (const entity of map.get(unit) ?? []) this.viewer.entities.remove(entity)
      map.delete(unit)
    }
  }

  private get activeDistrict() {
    return this.selected === null ? undefined : this.units.find(unit => unit.unit === this.selected)
  }

  private get districtGroundHeight() {
    return this.zOffset - Z_OFFSET_DEFAULT
  }

  private boundsForDistrict(unit: UnitFeature) {
    if (this.districtView?.unit !== unit) this.districtView = { unit, bounds: districtCameraBounds(unit) }
    return this.districtView.bounds
  }

  private flyToUnit(u: UnitFeature) {
    const bounds = this.boundsForDistrict(u)
    const sphere = districtViewSphere(bounds, this.districtGroundHeight)
    this.viewer.camera.cancelFlight()
    this.beginFlight(1.4)
    this.enteringDistrict = true
    const finish = () => { this.enteringDistrict = false }
    this.viewer.camera.flyToBoundingSphere(sphere, {
      duration: 1.4,
      offset: new Cesium.HeadingPitchRange(0, Cesium.Math.toRadians(-48), bounds.range),
      complete: finish,
      cancel: finish,
    })
  }

  /** 选中单元的金色表面描边（沿模型表面，避免地面线被建筑挡住） */
  private renderSelectedUnitOutline(u: UnitFeature | null) {
    window.cancelAnimationFrame(this.selectedOutlineFrame)
    this.selectedOutlineFrame = 0
    const unit = u?.unit ?? null
    if (this.selectedOutlineUnit !== unit) {
      if (this.selectedUnitOutline) this.viewer.entities.remove(this.selectedUnitOutline)
      this.selectedUnitOutline = null
      this.selectedOutlineUnit = unit
    }
    if (!u || !this.tileset || this.currentRoofLayer) return
    const samples = this.sampleBoundaryPositions(u.ring, 4, 280, 0.35)
    const step = () => {
      if (this.destroyed) return
      if (!this.cameraMoving) {
        const result = this.samplesForFrame(samples)
        if (result.done) {
          this.selectedOutlineFrame = 0
          if (result.value) this.setSelectedOutlinePositions(result.value)
          return
        }
      }
      this.selectedOutlineFrame = window.requestAnimationFrame(step)
    }
    this.selectedOutlineFrame = window.requestAnimationFrame(step)
  }

  private setSelectedOutlinePositions(positions: Cesium.Cartesian3[]) {
    if (this.selectedUnitOutline?.polyline) {
      this.selectedUnitOutline.polyline.positions = new Cesium.ConstantProperty(positions)
      return
    }
    this.selectedUnitOutline = this.viewer.entities.add({
      id: "unit-selected-outline",
      polyline: {
        positions,
        width: new Cesium.ConstantProperty(this.outlineWidth),
        material: GOLD,
        depthFailMaterial: new Cesium.ColorMaterialProperty(GOLD.withAlpha(0.85)),
        clampToGround: false,
      },
    })
  }

  setOutlineWidth(width: number) {
    this.outlineWidth = Math.min(SELECT_OUTLINE_WIDTH_MAX, Math.max(SELECT_OUTLINE_WIDTH_MIN, width))
    this.applyUnitStyles()
    if (this.selectedBuilding) {
      const building = this.buildings.find((b) => b.id === this.selectedBuilding)
      if (building) this.renderBuildingHighlight(building)
    }
    if (this.selectedUnitOutline?.polyline) {
      this.selectedUnitOutline.polyline.width = new Cesium.ConstantProperty(this.outlineWidth)
    }
  }

  selectUnit(unit: number | null) {
    if (this.selected === unit) return
    const u = unit !== null ? this.units.find((x) => x.unit === unit) ?? null : null
    if (unit !== null && !u) return
    this.selected = unit
    if (u) {
      this.flyToUnit(u)
      // 等相机到位、瓦片渲染稳定后按真实模型表面重贴顶点
      window.setTimeout(() => {
        if (!this.destroyed && this.editMode && this.selected === u.unit) this.rebuildVertices()
      }, 1800)
    } else {
      this.districtView = undefined
      this.flyCity()
    }
    this.renderSelectedUnitOutline(u)
    this.applyClip()
    this.applyUnitStyles()
    this.updateWash()
    this.rebuildVertices()
    this.cb.onSelectChange(unit)
    this.cb.onEditState(this.editState())
  }

  setClipEnabled(enabled: boolean) {
    this.clipEnabled = enabled
    this.applyClip()
    this.applyUnitStyles()
    this.updateWash()
  }

  setExtruded(extruded: boolean) {
    this.extruded = extruded
    this.applyUnitStyles()
  }

  setZOffset(z: number) {
    this.zOffset = z
    this.currentRoofLayer?.setOffset(z)
    this.renderSelectedUnitOutline(null)
    this.dimOutlineCache.clear()
    this.dimOutlineRetry.clear()
    if (this.dimPump) {
      window.cancelAnimationFrame(this.dimPump)
      this.dimPump = 0
    }
    this.applyZOffset()
    this.rebuildVertices()
    this.buildingHeights.clear()
    const u = this.selected !== null ? this.units.find((x) => x.unit === this.selected) ?? null : null
    this.renderSelectedUnitOutline(u)
    this.applyUnitStyles()
  }

  private applyZOffset() {
    if (!this.tileset) return
    const up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(
      Cesium.Cartesian3.fromDegrees(HOME_CENTER.lon, HOME_CENTER.lat),
    )
    this.tileset.modelMatrix = Cesium.Matrix4.fromTranslation(
      Cesium.Cartesian3.multiplyByScalar(up, this.zOffset, new Cesium.Cartesian3()),
    )
  }

  setOpacity(alpha: number) {
    this.opacity = Math.min(1, Math.max(0.05, alpha))
    this.applyOpacity()
  }

  private applyOpacity() {
    if (!this.tileset) return
    if (this.opacity >= 0.995) {
      this.tileset.style = undefined
      return
    }
    this.tileset.style = new Cesium.Cesium3DTileStyle({
      color: `color('white', ${this.opacity.toFixed(2)})`,
    })
  }

  setBaseLayer(kind: BaseLayerKind) {
    this.baseKind = kind
    // destroy=false：保留实例，来回切换时避免重建瓦片缓存
    this.viewer.imageryLayers.removeAll(false)
    if (kind === "none") return
    if (kind === "satellite") {
      if (!this.satelliteLayer) {
        this.satelliteLayer = new Cesium.ImageryLayer(
          new Cesium.UrlTemplateImageryProvider({
            url: SATELLITE_URL,
            maximumLevel: SATELLITE_MAX_LEVEL,
            credit: SATELLITE_CREDIT,
          }),
        )
      }
      this.viewer.imageryLayers.add(this.satelliteLayer)
      return
    }
    if (!this.osmLayer) {
      this.osmLayer = new Cesium.ImageryLayer(
        new Cesium.OpenStreetMapImageryProvider({ url: "https://tile.openstreetmap.org/" }),
        { saturation: 0.35, brightness: 0.9, contrast: 1.05 },
      )
    }
    this.viewer.imageryLayers.add(this.osmLayer)
  }

  getBaseLayer() {
    return this.baseKind
  }

  /** 全城视角：以 25 个单元的中心点构图，保证城镇居中 */
  flyCity(duration = 1.6) {
    const center = Cesium.Cartesian3.fromDegrees(HOME_CENTER.lon, HOME_CENTER.lat)
    const sphere = new Cesium.BoundingSphere(center, 480)
    const pitch = Cesium.Math.toRadians(-50)
    const range = HOME_HEIGHT / Math.sin(-pitch)
    this.beginFlight(duration)
    this.viewer.camera.flyToBoundingSphere(sphere, {
      duration,
      offset: new Cesium.HeadingPitchRange(0, pitch, range),
    })
  }

  /* ---------------- 测量 ---------------- */

  setMeasureMode(mode: MeasureMode) {
    this.measureMode = mode
    this.clearMeasure()
    this.viewer.scene.canvas.style.cursor = mode === "none" ? "default" : "crosshair"
  }

  private pickSurface(screen: Cesium.Cartesian2): Cesium.Cartesian3 | null {
    const scene = this.viewer.scene
    let cartesian: Cesium.Cartesian3 | undefined
    try {
      cartesian = scene.pickPosition(screen)
    } catch {
      cartesian = undefined
    }
    if (!Cesium.defined(cartesian)) {
      cartesian = this.viewer.camera.pickEllipsoid(screen, Cesium.Ellipsoid.WGS84)
    }
    return Cesium.defined(cartesian) ? cartesian : null
  }

  private addMeasurePoint(screen: Cesium.Cartesian2) {
    const p = this.pickSurface(screen)
    if (!p) return
    this.measurePoints.push(p)
    this.renderMeasure()
    this.emitMeasure()
  }

  finishMeasure() {
    if (this.measureFinished || this.measureMode === "none") return
    if (this.measureMode === "distance" && this.measurePoints.length < 2) return
    if (this.measureMode === "area" && this.measurePoints.length < 3) return
    this.measureFinished = true
    this.renderMeasure()
    this.emitMeasure()
  }

  clearMeasure() {
    this.measurePoints = []
    this.measureFinished = false
    this.renderMeasure()
    this.emitMeasure()
  }

  private measureDistance(pts: Cesium.Cartesian3[]): number {
    let total = 0
    for (let i = 1; i < pts.length; i++) total += Cesium.Cartesian3.distance(pts[i - 1], pts[i])
    return total
  }

  private measureArea(pts: Cesium.Cartesian3[]): number {
    if (pts.length < 3) return 0
    const carts = pts.map((p) => Cesium.Cartographic.fromCartesian(p))
    const lon0 = carts.reduce((s, c) => s + c.longitude, 0) / carts.length
    const lat0 = carts.reduce((s, c) => s + c.latitude, 0) / carts.length
    const cosLat = Math.cos(lat0)
    const xy = carts.map((c) => [
      (c.longitude - lon0) * cosLat * EARTH_RADIUS,
      (c.latitude - lat0) * EARTH_RADIUS,
    ])
    let sum = 0
    for (let i = 0; i < xy.length; i++) {
      const [x1, y1] = xy[i]
      const [x2, y2] = xy[(i + 1) % xy.length]
      sum += x1 * y2 - x2 * y1
    }
    return Math.abs(sum) / 2
  }

  private currentMeasure(): MeasureState {
    const distanceM = this.measureMode === "distance" ? this.measureDistance(this.measurePoints) : 0
    const areaM2 = this.measureMode === "area" ? this.measureArea(this.measurePoints) : 0
    return {
      mode: this.measureMode,
      points: this.measurePoints.length,
      finished: this.measureFinished,
      distanceM,
      areaM2,
    }
  }

  private emitMeasure() {
    this.cb.onMeasureChange(this.currentMeasure())
  }

  private removeMeasureEntities() {
    for (const e of this.measureEntities) this.viewer.entities.remove(e)
    this.measureEntities = []
  }

  private renderMeasure() {
    this.removeMeasureEntities()
    const pts = this.measurePoints
    if (pts.length === 0) return
    const isArea = this.measureMode === "area"
    const color = Cesium.Color.fromCssColorString(isArea ? MEASURE_AREA_COLOR : MEASURE_DISTANCE_COLOR)
    for (const p of pts) {
      this.measureEntities.push(
        this.viewer.entities.add({
          position: p,
          point: {
            pixelSize: 7,
            color,
            outlineColor: Cesium.Color.WHITE,
            outlineWidth: 1.5,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        }),
      )
    }
    if (isArea && pts.length >= 3) {
      this.measureEntities.push(
        this.viewer.entities.add({
          polygon: {
            hierarchy: new Cesium.PolygonHierarchy(pts),
            material: color.withAlpha(0.2),
            perPositionHeight: true,
          },
        }),
      )
    }
    if (pts.length >= 2) {
      const ring = isArea && pts.length >= 3 ? [...pts, pts[0]] : pts
      this.measureEntities.push(
        this.viewer.entities.add({
          polyline: {
            positions: ring,
            width: new Cesium.ConstantProperty(2.5),
            material: color,
            clampToGround: false,
          },
        }),
      )
    }
    const state = this.currentMeasure()
    if (this.measureFinished) {
      const anchor = isArea ? Cesium.BoundingSphere.fromPoints(pts).center : pts[pts.length - 1]
      const text = isArea ? formatArea(state.areaM2) : formatDistance(state.distanceM)
      this.measureEntities.push(
        this.viewer.entities.add({
          position: anchor,
          label: {
            text,
            font: "600 13px 'Microsoft YaHei', sans-serif",
            fillColor: Cesium.Color.fromCssColorString("#0c1411"),
            showBackground: true,
            backgroundColor: color.withAlpha(0.92),
            backgroundPadding: new Cesium.Cartesian2(7, 4),
            pixelOffset: new Cesium.Cartesian2(0, -16),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        }),
      )
    }
  }

  /* ---------------- 视角书签 ---------------- */

  getCameraView(): CameraView {
    const cam = this.viewer.camera
    const carto = Cesium.Cartographic.fromCartesian(cam.positionWC)
    return {
      lon: Cesium.Math.toDegrees(carto.longitude),
      lat: Cesium.Math.toDegrees(carto.latitude),
      height: carto.height,
      heading: cam.heading,
      pitch: cam.pitch,
      roll: cam.roll,
    }
  }

  flyToView(view: CameraView, duration = 1.4) {
    const district = this.activeDistrict
    if (!view || ![view.lon, view.lat, view.height, view.heading, view.pitch, view.roll].every(Number.isFinite)) {
      if (!district) this.flyCity(duration)
      return
    }
    const destination = Cesium.Cartesian3.fromDegrees(view.lon, view.lat, view.height)
    if (!withinCityView(destination)) {
      if (!district) this.flyCity(duration)
      return
    }
    const pitch = Math.min(view.pitch, Cesium.Math.toRadians(district ? DISTRICT_PITCH_LIMIT : CAMERA_MIN_PITCH_DEG))
    if (district) {
      const enu = Cesium.Transforms.eastNorthUpToFixedFrame(destination)
      const localDirection = new Cesium.Cartesian3(
        Math.sin(view.heading) * Math.cos(pitch), Math.cos(view.heading) * Math.cos(pitch), Math.sin(pitch),
      )
      const direction = Cesium.Matrix4.multiplyByPointAsVector(enu, localDirection, localDirection)
      if (constrainDistrictPosition(destination, direction, this.boundsForDistrict(district), this.districtGroundHeight)) return
    }
    this.beginFlight(duration)
    this.viewer.camera.flyTo({
      destination,
      orientation: {
        heading: view.heading,
        pitch,
        roll: view.roll,
      },
      duration,
    })
  }

  private beginFlight(duration: number) {
    this.flightEndsAt = performance.now() + duration * 1000 + 250
  }

  private onCameraMoveStart = () => {
    this.cameraMoving = true
    if (this.buildingHoverPosition) {
      this.setBuildingHoverOutline(null)
      this.viewer.scene.canvas.style.cursor = "crosshair"
    }
    if (this.tileset) this.tileset.maximumScreenSpaceError = MOVING_TILESET_SSE
  }

  private onCameraMoveEnd = () => {
    this.cameraMoving = false
    if (this.tileset) this.tileset.maximumScreenSpaceError = TILESET_MAX_SSE
    this.scheduleBuildingHover()
  }

  /** 在 Cesium 处理手势与惯性后、地图绘制前约束相机。 */
  private constrainCamera = () => {
    if (this.destroyed) return
    const cam = this.viewer.camera
    const district = this.activeDistrict
    const pitchLimit = Cesium.Math.toRadians(district ? DISTRICT_PITCH_LIMIT : CAMERA_MIN_PITCH_DEG)
    if ((district ? !this.enteringDistrict : performance.now() >= this.flightEndsAt) && cam.pitch > pitchLimit) {
      cam.setView({ orientation: { heading: cam.heading, pitch: pitchLimit, roll: cam.roll } })
    }
    const position = cam.positionWC
    let destination: Cesium.Cartesian3 | undefined
    if (district && !this.enteringDistrict) {
      destination = constrainDistrictPosition(position, cam.directionWC, this.boundsForDistrict(district), this.districtGroundHeight)
    } else if (!withinCityView(position)) {
      const last = this.lastCityPosition
      if (!last) {
        this.flyCity(0)
        return
      }
      const hit = Cesium.IntersectionTests.lineSegmentSphere(last, position, CITY_CAMERA_BOUNDS)
      const travel = Cesium.Cartesian3.distance(last, position)
      // 略留数值余量，连续滚轮和惯性在边界处保持同一视角。
      const fraction = hit ? Math.max(0, hit.stop - 0.01) / travel : 0
      destination = Cesium.Cartesian3.lerp(last, position, fraction, new Cesium.Cartesian3())
    }
    if (destination) {
      cam.setView({ destination, orientation: { direction: cam.directionWC, up: cam.upWC } })
    }
    this.lastCityPosition = Cesium.Cartesian3.clone(cam.positionWC, this.lastCityPosition)
  }

  /** 拉近后隐藏卫星球面，防止底图浮到模型上方；拉远时恢复 */
  private updateGlobeVisibility = () => {
    if (this.destroyed || !this.tileset) return
    const scene = this.viewer.scene
    const h = this.viewer.camera.positionCartographic.height
    const bs = this.tileset.boundingSphere
    const inModelArea =
      Cesium.Cartesian3.distance(this.viewer.camera.positionWC, bs.center) < bs.radius * 1.2
    const hide = inModelArea && (this.nearGlobeHidden ? h < GLOBE_HIDE_BELOW_HEIGHT + 80 : h < GLOBE_HIDE_BELOW_HEIGHT)
    if (hide === this.nearGlobeHidden) return
    this.nearGlobeHidden = hide
    scene.globe.show = !hide
    if (scene.skyBox) scene.skyBox.show = !hide
    if (hide) scene.backgroundColor = Cesium.Color.fromCssColorString("#0e2a30")
  }

  openCurrentRoofs(onPick: (id: string) => void, onCourtyard: (ref: CourtyardRef | null) => void,
    onDoorPick: (id: string, number: string) => void, onDoorAction: (action: DoorAction) => void) {
    this.currentRoofLayer?.destroy()
    this.currentRoofLayer = new CurrentRoofLayer(this.viewer, onPick, onCourtyard, onDoorPick, onDoorAction, this.zOffset)
    this.renderSelectedUnitOutline(null)
    this.updateWash()
    this.applyUnitStyles()
    return this.currentRoofLayer
  }

  closeCurrentRoofs(layer: CurrentRoofLayer) {
    if (this.currentRoofLayer !== layer) return
    layer.destroy()
    this.currentRoofLayer = null
    this.renderSelectedUnitOutline(this.units.find(unit => unit.unit === this.selected) ?? null)
    this.updateWash()
    this.applyUnitStyles()
  }

  focusCurrentRoof(id: string) {
    this.focusCurrentRoofs([id])
  }

  focusCurrentRoofs(ids: readonly string[]) {
    this.currentRoofLayer?.focus(ids)
  }

  showCulturalRelics(show: boolean, boundaries: boolean) {
    if (this.destroyed) return
    if (show) this.culturalRelics ??= new CulturalRelicLayer(this.viewer, () => this.zOffset)
    this.culturalRelics?.show(show, boundaries)
    if (!show) this.selectCulturalRelic(null)
  }

  selectCulturalRelic(name: string | null) {
    if (this.selectedCulturalRelic === name) return
    this.selectedCulturalRelic = name
    this.cb.onCulturalRelicSelect(name)
  }

  focusCulturalRelic(name: string) {
    if (this.destroyed) return false
    const district = this.activeDistrict
    const site = culturalRelicLocationsByName.get(name)
    if (district && (!site || !pointInUnit(site.position[0], site.position[1], district))) return false
    const focused = this.culturalRelics?.focus(name) ?? false
    if (focused) this.selectCulturalRelic(name)
    return focused
  }

  showBuildingVision(overlays: BuildingVisionOverlay[], active: number | null, onPick?: (id: number | null) => void) {
    this.currentRoofLayer?.showVision(overlays, active, onPick)
  }

  frameBuildingVision() {
    this.currentRoofLayer?.frameForDrawing([])
  }

  captureBuildingReview(buildings: CurrentBuilding[]) {
    if (this.destroyed || !this.tileset?.show) throw new Error("请等实景模型加载并显示后再识别。")
    const scene = this.viewer.scene
    const source = scene.canvas
    const width = source.clientWidth, height = source.clientHeight
    if (!source.width || !source.height || !width || !height) throw new Error("当前地图视图不可用。")
    const scale = Math.min(1, 1400 / Math.max(source.width, source.height))
    const image = document.createElement("canvas")
    image.width = Math.max(1, Math.round(source.width * scale))
    image.height = Math.max(1, Math.round(source.height * scale))
    const context = image.getContext("2d")
    if (!context) throw new Error("无法创建地图截图。")
    scene.requestRender()
    scene.render(this.viewer.clock.currentTime)
    context.drawImage(source, 0, 0, image.width, image.height)
    const labels = this.currentRoofLayer?.visionLabels() ?? []
    const scaleX = image.width / width, scaleY = image.height / height
    const font = Math.max(12, Math.round(image.width / 87))
    context.font = `bold ${font}px sans-serif`
    context.textAlign = "center"
    context.textBaseline = "middle"
    labels.forEach(({ screen }, index) => {
      const text = String(index+1), x = screen.x*scaleX, y = screen.y*scaleY
      const box = context.measureText(text).width + 8
      context.fillStyle = "#17262c"
      context.fillRect(x-box/2,y-font/2-3,box,font+6)
      context.fillStyle = "#fff"
      context.fillText(text,x,y)
    })
    const camera = scene.camera
    const view = Cesium.Matrix4.clone(camera.viewMatrix)
    const projection = Cesium.Matrix4.clone(camera.frustum.projectionMatrix)
    const offset = this.zOffset
    const screenPoint = ([x,y]: [number, number]) => new Cesium.Cartesian2(x*width/1000, y*height/1000)
    const mapPoint = (world: Cesium.Cartesian3): MapPoint => {
      const point = Cesium.Cartographic.fromCartesian(world)
      return [Cesium.Math.toDegrees(point.longitude), Cesium.Math.toDegrees(point.latitude), point.height-offset]
    }
    function heightAt([x,y,z]: MapPoint) {
      const pixel = scene.cartesianToCanvasCoordinates(Cesium.Cartesian3.fromDegrees(x,y,z+offset))
      if (!pixel || pixel.x < 0 || pixel.x >= width || pixel.y < 0 || pixel.y >= height) return undefined
      const picked = scene.pickPosition(pixel)
      if (!picked) return undefined
      const [lon,lat,level] = mapPoint(picked)
      const error = Math.hypot((lon-x)*111320*Math.cos(y*Math.PI/180),(lat-y)*111132.92)
      return error <= 1.25 ? level : undefined
    }
    function targetRings(building: CurrentBuilding) {
      return polygons(building.geometry).map(polygon => polygon.map(ring => ring.map(([x,y]): MapPoint =>
        [x,y,building.properties.display_height_m])))
    }
    function containsPoint(building: CurrentBuilding, screen: Cesium.Cartesian2) {
      return targetRings(building).some(polygon => {
        const paths = polygon.map(ring => ring.map(([x,y,z]): [number, number] | null => {
          const p = scene.cartesianToCanvasCoordinates(Cesium.Cartesian3.fromDegrees(x,y,z+offset))
          return p ? [p.x,p.y] : null
        }))
        const contains = (path: ([number, number] | null)[]) =>
          path.every(p => p !== null) && pointInRing(screen.x,screen.y,path)
        return contains(paths[0]) && !paths.slice(1).some(contains)
      })
    }
    const project = (suggestions: VisionSuggestion[]): MapVisionSuggestion[] => {
      if (this.destroyed || this.zOffset !== offset || source.clientWidth !== width || source.clientHeight !== height ||
          !Cesium.Matrix4.equalsEpsilon(view,camera.viewMatrix,1e-7) ||
          !Cesium.Matrix4.equalsEpsilon(projection,camera.frustum.projectionMatrix,1e-7)) {
        throw new Error("识别期间视图已变化，请在目标位置重新识别。")
      }
      return suggestions.map((suggestion, index) => {
        const id = index+1
        const { action, anchor, ring } = suggestion
        if (!anchor) return { id, suggestion }
        const pixel = screenPoint(anchor)
        const candidate = labels[(suggestion.target ?? 0)-1]?.building
        const target = candidate && containsPoint(candidate,pixel) ? candidate : undefined
        const surface = scene.pickPositionSupported ? scene.pickPosition(pixel) : undefined
        const position = surface ? mapPoint(surface) : target ? targetRings(target)[0][0][0] : undefined
        if (!position) return { id, suggestion }
        const needsReview = (reviewReason?: string): MapVisionSuggestion => ({
          id, suggestion, reviewReason, overlay: { id, action: "uncertain", anchor: position, rings: [] },
        })
        if (action === "remove" && target) {
          if (!hasDuplicateFootprint(target,buildings)) {
            return needsReview("现有图层没有对应的重复轮廓，需核实现场后手动移除。")
          }
          const rings = targetRings(target).flat()
          return { id, suggestion, target, overlay: { id, action, anchor: position, rings } }
        }
        if ((action === "add" || action === "redraw") && ring && surface &&
            camera.pitch <= Cesium.Math.toRadians(-82) && pointInRing(anchor[0],anchor[1], [...ring,ring[0]])) {
          const normal = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(surface)
          const plane = Cesium.Plane.fromPointNormal(surface,normal)
          const points = ring.map(point => {
            const ray = camera.getPickRay(screenPoint(point))
            const world = ray && Cesium.IntersectionTests.rayPlane(ray,plane)
            return world ? mapPoint(world) : null
          })
          if (points.every(point => point !== null)) {
            try {
              const outline = finishOutline([points.map(point => ({ point }))])
              if (outline.area_m2 < 2) return needsReview("候选轮廓过小，需放大核实。")
              if (action === "redraw" && !target) return needsReview("无法定位需要替换的原轮廓。")
              if (overlapBlocksEdit(outline.geometry,buildings, action === "redraw" ? target?.properties.id : undefined)) {
                return needsReview("候选范围与其他现有轮廓重叠，需核实是否重复或跨栋。")
              }
              if (!hasModelEdges(points,position[2],heightAt)) {
                return needsReview("候选边线两侧缺少连续高差，需核实是否为露台、路面或屋面的一部分。")
              }
              return { id, suggestion, target: action === "redraw" ? target : undefined, outline,
                overlay: { id, action, anchor: position, rings: [[...points,points[0]]] } }
            } catch {
              return needsReview("无法校核候选折点，请查看模型或手动绘制。")
            }
          }
        }
        if (action === "add" || action === "redraw") {
          return needsReview("候选折点无法与当前俯视图对齐，请放大或切到俯视后核实。")
        }
        return needsReview()
      })
    }
    return { image: image.toDataURL("image/jpeg", 0.87), labelCount: labels.length, project }
  }

  destroy() {
    this.currentRoofLayer?.destroy()
    this.currentRoofLayer = null
    this.destroyed = true
    window.clearTimeout(this.viewRefineTimer)
    window.clearTimeout(this.outlineRefreshTimer)
    window.cancelAnimationFrame(this.dimPump)
    window.cancelAnimationFrame(this.selectedOutlineFrame)
    this.viewer.scene.canvas.removeEventListener("pointerleave", this.clearBuildingHover)
    this.viewer.scene.canvas.removeEventListener("pointermove", this.onBuildingPointerMove)
    this.clearBuildingHover()
    this.buildingHoverLabel.remove()
    this.viewer.camera.moveStart.removeEventListener(this.onCameraMoveStart)
    this.viewer.camera.moveEnd.removeEventListener(this.onCameraMoveEnd)
    window.removeEventListener("keydown", this.onKeyDown)
    this.viewer.scene.postUpdate.removeEventListener(this.constrainCamera)
    this.viewer.scene.preRender.removeEventListener(this.updateGlobeVisibility)
    this.viewer.scene.postRender.removeEventListener(this.applyBuildingOutlineStyles)
    this.handler.destroy()
    this.viewer.destroy()
  }
}

export function formatDistance(m: number): string {
  if (!Number.isFinite(m) || m <= 0) return "0 m"
  return m < 1000 ? `${m.toFixed(1)} m` : `${(m / 1000).toFixed(2)} km`
}

export function formatArea(m2: number): string {
  if (!Number.isFinite(m2) || m2 <= 0) return "0 m²"
  return m2 < 10000 ? `${m2.toFixed(0)} m²` : `${(m2 / 10000).toFixed(2)} 公顷`
}
