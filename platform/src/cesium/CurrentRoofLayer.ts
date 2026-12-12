import * as C from "cesium"
import { HOME_CENTER } from "@/config"
import { polygons, type CourtyardRef, type CurrentBuilding } from "@/lib/currentBuildings"
import { pointInRing } from "@/lib/units"
import { MANUAL_OUTLINE_LIFT_M, sketchPoints, type SketchKnot, type MapPoint, type OutlineClick } from "@/lib/outlineDrawing"
import type { BuildingVisionOverlay } from "@/lib/buildingVision"
import { buildingDoorInfo, doorStatuses } from "@/lib/buildingDoorFilter"
import { doorSearchKey, singleOutsideDoorCandidates } from "@/lib/surveys"
import { courtyardGroups } from "@/lib/courtyardGroups"
import CurrentDoorLabels, { type DoorAction, type DoorActionState, type DoorLabelTarget } from "./CurrentDoorLabels"

const colors = {
  pending: "#70d5e7", merged: "#c1a5ff", confirmed: "#6bd59a", excluded: "#8f959b",
  selected: "#ffc954", original: "#ff8561", courtyard: "#ff82c8", heritage: "#e7b46c",
}
type RoofEntry = {
  building: CurrentBuilding
  lines: C.Polyline[]
  bounds: number[]
  highlight?: string
  muted?: string
  marker?: C.PointPrimitive
}
const visionColors = { add: "#72f9a4", redraw: "#ffa55c", remove: "#ff6585", uncertain: "#c8a9ff" }

function outlineColor({ status, group_id, heritage }: CurrentBuilding["properties"]) {
  if (status !== "pending") return colors[status]
  if (group_id) return colors.merged
  return heritage && !heritage.reference ? colors.heritage : colors.pending
}

export class CurrentRoofLayer {
  private viewer: C.Viewer
  private lines: C.PolylineCollection
  private markers: C.PointPrimitiveCollection
  private doorLabels: CurrentDoorLabels
  private entries = new Map<string, RoofEntry>()
  private selected = new Set<string>()
  private courtyard: CourtyardRef | null = null
  private courtyardIds = new Map<unknown,CourtyardRef>()
  private onPick: (id: string) => void
  private onCourtyard: (ref: CourtyardRef | null) => void
  private zOffset = 0
  private preview: C.Entity[] = []
  private visionEntities = new Map<C.Entity, number>()
  private visionOverlays: BuildingVisionOverlay[] = []
  private activeVision: number | null = null
  private onVisionPick: ((id: number | null) => void) | undefined
  private draft: SketchKnot[][] | null = null
  private linkingDoor = false
  private draftAnchor: MapPoint | null = null
  private through: MapPoint | null = null
  private addPoint: ((point: MapPoint | null, mode: OutlineClick) => void) | null = null

  get drawing() { return this.draft !== null }
  get editingOnMap() { return this.drawing || this.linkingDoor }

  constructor(viewer: C.Viewer, onPick: (id: string) => void, onCourtyard: (ref: CourtyardRef | null) => void,
    onDoorPick: (id: string, number: string) => void, onDoorAction: (action: DoorAction) => void, zOffset: number) {
    this.viewer = viewer
    this.onPick = onPick
    this.onCourtyard = onCourtyard
    this.lines = viewer.scene.primitives.add(new C.PolylineCollection())
    this.markers = viewer.scene.primitives.add(new C.PointPrimitiveCollection())
    this.doorLabels = new CurrentDoorLabels(viewer.scene, viewer.container, onDoorPick, onDoorAction)
    this.setOffset(zOffset)
  }

  setOffset(metres: number) {
    const up = C.Ellipsoid.WGS84.geodeticSurfaceNormal(C.Cartesian3.fromDegrees(HOME_CENTER.lon, HOME_CENTER.lat))
    const transform = C.Matrix4.fromTranslation(C.Cartesian3.multiplyByScalar(up, metres, new C.Cartesian3()))
    this.lines.modelMatrix = transform
    this.markers.modelMatrix = transform
    this.doorLabels.setOffset(transform)
    this.zOffset = metres
    if (this.draft) this.previewDraft(this.draft, this.through, this.addPoint, this.draftAnchor)
    if (this.visionOverlays.length) this.showVision(this.visionOverlays, this.activeVision, this.onVisionPick)
  }

  private material(color: string) {
    return C.Material.fromType("Color", { color: C.Color.fromCssColorString(color) })
  }

  draw(buildings: CurrentBuilding[], allBuildings: CurrentBuilding[], showOriginal: boolean,
    highlights?: ReadonlyMap<string, string>, muted?: string) {
    this.lines.removeAll()
    this.markers.removeAll()
    this.entries.clear()
    this.courtyardIds.clear()
    const assignedOutsideDoors = new Set<string>()
    for (const { properties: p } of allBuildings) {
      const number = p.group_door || p.door_number || p.cad_door
      if (p.status === "excluded" || !number) continue
      const key = doorSearchKey(number)
      const handles = singleOutsideDoorCandidates(key)
      if (p.cad_handles.some(handle => handles.includes(handle))) assignedOutsideDoors.add(key)
    }
    const doorTargets: DoorLabelTarget[] = []
    for (const building of buildings) {
      const p = building.properties
      if (p.status === "excluded") continue
      const highlight = highlights?.get(p.id)
      const entry: RoofEntry = { building, lines: [], bounds: [Infinity, Infinity, -Infinity, -Infinity], highlight, muted }
      const color = highlight ?? muted ?? outlineColor(p)
      const height = p.display_height_m
      const positions = (ring: number[][]) => ring.map(([x,y]) => C.Cartesian3.fromDegrees(x,y,height))
      polygons(building.geometry).forEach((polygon,polygonIndex) => {
        polygon.forEach((ring,ringIndex) => {
          for (const [x,y] of ring) {
            entry.bounds[0] = Math.min(entry.bounds[0], x)
            entry.bounds[1] = Math.min(entry.bounds[1], y)
            entry.bounds[2] = Math.max(entry.bounds[2], x)
            entry.bounds[3] = Math.max(entry.bounds[3], y)
          }
          const ref = ringIndex ? { buildingId:p.id,polygonIndex,ringIndex } : null
          if (ref) this.courtyardIds.set(ref,ref)
          entry.lines.push(this.lines.add({ id: ref ?? p.id, positions: positions(ring), width: highlight ? 2.4 : 1.6,
            material: this.material(color) }))
        })
      })
      if (highlight) {
        const [west, south, east, north] = entry.bounds
        entry.marker = this.markers.add({
          id: p.id,
          position: C.Cartesian3.fromDegrees((west + east) / 2, (south + north) / 2, height + 2),
          color: C.Color.fromCssColorString(color),
          pixelSize: 6,
          outlineColor: C.Color.BLACK,
          outlineWidth: 1,
          distanceDisplayCondition: new C.DistanceDisplayCondition(140, 3000),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        })
      }
      if (showOriginal) {
        for (const edge of p.previous_edges ?? []) {
          this.lines.add({ id: p.id, positions: positions(edge), width: 2, material: this.material(colors.original) })
        }
      }
      const door = buildingDoorInfo(building)
      const candidates = door.primary ? [] : door.candidates.filter(candidate => {
        const key = doorSearchKey(candidate)
        return !assignedOutsideDoors.has(key) ||
          !p.cad_handles.some(handle => singleOutsideDoorCandidates(key).includes(handle))
      })
      const number = door.primary || candidates[0]
      if (number) {
        const [west, south, east, north] = entry.bounds
        const key = doorSearchKey(number)
        const court = courtyardGroups[key]
        const handles = singleOutsideDoorCandidates(key)
        const sharedLabel = !door.primary && handles.length > 1 && p.cad_handles.some(handle => handles.includes(handle))
        const alternatives = candidates.length - 1
        doorTargets.push({
          id: p.id,
          number,
          text: alternatives > 0 ? `${number} +${alternatives}` : number,
          description: p.group_door ? `组门牌 ${number} · 查看整组` :
            sharedLabel ? `门牌 ${number} · CAD 单处标注 · ${handles.length} 个待核轮廓` :
            `门牌 ${number} · 建筑 ${p.cad_code} · ${doorStatuses[door.status].label}`,
          status: door.status,
          position: C.Cartesian3.fromDegrees((west + east) / 2, (south + north) / 2, height + 2),
          group: p.group_door && p.group_id ? `saved:${p.group_id}` :
            sharedLabel || (court && p.cad_handles.some(handle => court.members.includes(handle))) ? `candidate:${key}` : undefined,
          preferred: sharedLabel ? p.cad_handles.includes(handles[0]) :
            !!p.group_door && doorSearchKey(p.door_number || p.cad_door || "") === key,
        })
      }
      this.entries.set(p.id, entry)
      if (this.selected.has(p.id) || this.courtyard?.buildingId === p.id) this.style(entry)
    }
    this.doorLabels.setTargets(doorTargets)
    this.viewer.scene.requestRender()
  }

  private style(entry: RoofEntry) {
    const selected = this.selected.has(entry.building.properties.id)
    const { highlight } = entry
    const color = selected ? colors.selected : highlight ?? entry.muted ?? outlineColor(entry.building.properties)
    for (const line of entry.lines) {
      const ref = this.courtyardIds.get(line.id)
      const hole = ref && this.courtyard?.buildingId === ref.buildingId &&
        this.courtyard.polygonIndex === ref.polygonIndex && this.courtyard.ringIndex === ref.ringIndex
      line.material.uniforms.color = C.Color.fromCssColorString(hole ? colors.courtyard : color)
      line.width = hole ? 4.5 : selected ? 3 : highlight ? 2.4 : 1.6
    }
    if (entry.marker) entry.marker.color = C.Color.fromCssColorString(color)
  }

  select(ids: string[], courtyard: CourtyardRef | null) {
    const changed = new Set([...this.selected,...ids,this.courtyard?.buildingId,courtyard?.buildingId])
    this.selected = new Set(ids)
    this.doorLabels.setSelected(this.selected)
    this.courtyard = courtyard
    for (const id of changed) {
      if (!id) continue
      const entry = this.entries.get(id)
      if (entry) this.style(entry)
    }
    this.viewer.scene.requestRender()
  }

  setDoorActions(state?: DoorActionState) {
    this.linkingDoor = state?.mode !== undefined
    this.doorLabels.setActions(state)
  }

  visionLabels() {
    const { scene, camera } = this.viewer
    const width = scene.canvas.clientWidth, height = scene.canvas.clientHeight
    const labels: { building: CurrentBuilding; screen: C.Cartesian2 }[] = []
    const culling = camera.frustum.computeCullingVolume(camera.positionWC,camera.directionWC,camera.upWC)
    for (const { building, bounds: [w,s,e,n] } of this.entries.values()) {
      const world = C.Cartesian3.fromDegrees((w+e)/2, (s+n)/2, building.properties.display_height_m+this.zOffset)
      const screen = scene.cartesianToCanvasCoordinates(world)
      if (!screen || screen.x < 15 || screen.x > width-15 || screen.y < 15 || screen.y > height-15) continue
      if (culling.computeVisibility(new C.BoundingSphere(world,0.1)) === C.Intersect.OUTSIDE) continue
      labels.push({ building, screen })
    }
    labels.sort((a,b) =>
      Number(this.selected.has(b.building.properties.id))-Number(this.selected.has(a.building.properties.id)) ||
      Math.hypot(a.screen.x-width/2,a.screen.y-height/2)-Math.hypot(b.screen.x-width/2,b.screen.y-height/2))
    const result: typeof labels = []
    for (const label of labels) {
      if (result.some(other => Math.abs(label.screen.x-other.screen.x) < 37 && Math.abs(label.screen.y-other.screen.y) < 28)) continue
      result.push(label)
      if (result.length === 30) break
    }
    return result
  }

  showVision(overlays: BuildingVisionOverlay[], active: number | null, onPick?: (id: number | null) => void) {
    for (const entity of this.visionEntities.keys()) this.viewer.entities.remove(entity)
    this.visionEntities.clear()
    this.visionOverlays = overlays
    this.activeVision = active
    this.onVisionPick = onPick
    const world = ([x,y,z]: MapPoint) => C.Cartesian3.fromDegrees(x,y,z+this.zOffset+0.45)
    for (const overlay of overlays) {
      const color = C.Color.fromCssColorString(visionColors[overlay.action])
      const selected = overlay.id === active
      const material = new C.PolylineDashMaterialProperty({ color, dashLength: 15 })
      for (const ring of overlay.rings) {
        this.visionEntities.set(this.viewer.entities.add({ polyline: {
          positions: ring.map(world), width: selected ? 5 : 3.5, arcType: C.ArcType.NONE,
          material, depthFailMaterial: material,
        } }), overlay.id)
      }
      this.visionEntities.set(this.viewer.entities.add({
        position: world(overlay.anchor),
        label: {
          text: String(overlay.id), font: "bold 15px sans-serif", fillColor: C.Color.BLACK,
          showBackground: true, backgroundColor: selected ? C.Color.WHITE : color,
          backgroundPadding: new C.Cartesian2(8,5), disableDepthTestDistance: Infinity,
        },
      }), overlay.id)
    }
    this.viewer.scene.requestRender()
  }

  previewDraft(rings: SketchKnot[][] | null, through: MapPoint | null, addPoint: typeof this.addPoint, anchor: MapPoint | null = null) {
    for (const entity of this.preview) this.viewer.entities.remove(entity)
    this.preview = []
    this.draft = rings
    this.doorLabels.setHidden(rings !== null)
    this.draftAnchor = anchor
    this.through = through
    this.addPoint = addPoint
    if (!rings) return
    const color = C.Color.fromCssColorString(colors.selected)
    const world = ([x,y,z]: MapPoint) => C.Cartesian3.fromDegrees(x,y,z+this.zOffset)
    const mark = (p: MapPoint, isVia = false) => this.preview.push(this.viewer.entities.add({
      position: world(p), point: { pixelSize: isVia ? 6 : 8, color: isVia ? C.Color.WHITE : color,
        outlineWidth: 1.5, outlineColor: C.Color.BLACK, disableDepthTestDistance: Infinity },
    }))
    for (const ring of rings) {
      for (const knot of ring) mark(knot.point)
      const positions = sketchPoints(ring).map(world)
      if (positions.length < 2) continue
      if (positions.length >= 3) positions.push(positions[0])
      this.preview.push(this.viewer.entities.add({ polyline: { positions, width: 3, arcType: C.ArcType.NONE,
        material: color, depthFailMaterial: color } }))
    }
    if (through) mark(through,true)
  }

  private pickDraftPoint(screen: C.Cartesian2): MapPoint | null {
    const { scene, camera } = this.viewer
    const anchor = this.draftAnchor ?? this.draft?.[0]?.[0]?.point
    let hit: C.Cartesian3 | undefined
    if (anchor) {
      const ray = camera.getPickRay(screen)
      if (!ray) return null
      const origin = C.Cartesian3.fromDegrees(anchor[0],anchor[1],anchor[2]+this.zOffset)
      const normal = C.Ellipsoid.WGS84.geodeticSurfaceNormal(origin)
      hit = C.IntersectionTests.rayPlane(ray,C.Plane.fromPointNormal(origin,normal))
    } else if (scene.pickPositionSupported) {
      hit = scene.pickPosition(screen)
    }
    if (!hit) return null
    const point = C.Cartographic.fromCartesian(hit)
    return [C.Math.toDegrees(point.longitude),C.Math.toDegrees(point.latitude),
      anchor ? anchor[2] : point.height-this.zOffset+MANUAL_OUTLINE_LIFT_M]
  }

  pick(screen: C.Cartesian2, surface: () => C.Cartesian3 | null, mode: OutlineClick) {
    if (this.draft) {
      this.addPoint?.(this.pickDraftPoint(screen), mode)
      return true
    }
    const picked = this.viewer.scene.pick(screen, 5, 5)
    const vision = this.visionEntities.get(picked?.id)
    if (vision !== undefined) {
      this.onCourtyard(null)
      this.onVisionPick?.(vision)
      return true
    }
    if (this.activeVision !== null) this.onVisionPick?.(null)
    const courtyard = this.courtyardIds.get(picked?.id)
    if (courtyard) {
      this.onCourtyard(courtyard)
      return true
    }
    this.onCourtyard(null)
    if (typeof picked?.id === "string" && this.entries.has(picked.id)) {
      this.onPick(picked.id)
      return true
    }
    const position = surface()
    if (!position) return false
    const carto = C.Cartographic.fromCartesian(position)
    const x = C.Math.toDegrees(carto.longitude), y = C.Math.toDegrees(carto.latitude)
    for (const [id, { bounds: [w,s,e,n], building }] of this.entries) {
      if (x < w || y < s || x > e || y > n) continue
      if (polygons(building.geometry).some(([outer,...holes]) => pointInRing(x,y,outer) && !holes.some(r => pointInRing(x,y,r)))) {
        this.onPick(id)
        return true
      }
    }
    return false
  }

  focus(ids: readonly string[]) {
    const corners = ids.flatMap(id => {
      const entry = this.entries.get(id)
      if (!entry) return []
      const [w,s,e,n] = entry.bounds
      const height = entry.building.properties.display_height_m + this.zOffset
      return [C.Cartesian3.fromDegrees(w,s,height), C.Cartesian3.fromDegrees(e,n,height)]
    })
    if (!corners.length) return
    const sphere = C.BoundingSphere.fromPoints(corners)
    sphere.radius += 15
    this.viewer.camera.flyToBoundingSphere(sphere, { duration: .75, offset: new C.HeadingPitchRange(this.viewer.camera.heading,-1.18,0) })
  }

  frameForDrawing(ids: string[]) {
    const { scene, camera } = this.viewer
    const corners: C.Cartesian3[] = []
    for (const id of ids) {
      const entry = this.entries.get(id)
      if (!entry) continue
      const [w,s,e,n] = entry.bounds, h = entry.building.properties.display_height_m+this.zOffset
      corners.push(C.Cartesian3.fromDegrees(w,s,h),C.Cartesian3.fromDegrees(e,n,h))
    }
    let sphere: C.BoundingSphere
    let range = 0
    if (corners.length) {
      sphere = C.BoundingSphere.fromPoints(corners)
      sphere.radius += 10
    } else {
      const center = new C.Cartesian2(scene.canvas.clientWidth/2,scene.canvas.clientHeight/2)
      const target = (scene.pickPositionSupported && scene.pickPosition(center)) || camera.pickEllipsoid(center)
      if (!target) return
      sphere = new C.BoundingSphere(target,1)
      range = C.Cartesian3.distance(camera.positionWC,target)
    }
    camera.flyToBoundingSphere(sphere, { duration: .45, offset: new C.HeadingPitchRange(camera.heading,-Math.PI/2,range) })
  }

  destroy() {
    this.previewDraft(null,null,null)
    this.showVision([],null)
    this.viewer.scene.primitives.remove(this.lines)
    this.viewer.scene.primitives.remove(this.markers)
    this.doorLabels.destroy()
    this.entries.clear()
  }
}
