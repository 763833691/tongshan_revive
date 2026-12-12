import clipping from "polygon-clipping"
import { areaM2, polygons, type BuildingGeometry, type CourtyardRef, type CurrentBuilding, type DrawnOutline } from "./currentBuildings"
import { normalizeRing, pointInRing } from "./units"

export type MapPoint = [number, number, number]
export type OutlineClick = "free" | "right-angle" | "courtyard"
export const MANUAL_OUTLINE_LIFT_M = 1.5
type XY = [number, number]
export interface SketchKnot { point: MapPoint; via?: MapPoint }

export function rightAnglePoint(previous: MapPoint, corner: MapPoint, target: MapPoint): MapPoint {
  const northScale = 111132.92
  const eastScale = 111320 * Math.cos(corner[1] * Math.PI / 180)
  const east = (corner[0]-previous[0])*eastScale
  const north = (corner[1]-previous[1])*northScale
  const length = Math.hypot(east,north)
  if (length < 0.05) throw new Error("上一条边过短，请重新放置折点。")
  const normalEast = -north/length, normalNorth = east/length
  const distance = (target[0]-corner[0])*eastScale*normalEast + (target[1]-corner[1])*northScale*normalNorth
  if (Math.abs(distance) < 0.05) throw new Error("请在上一条边的侧面点击，确定直角边的长度。")
  return [corner[0]+distance*normalEast/eastScale,corner[1]+distance*normalNorth/northScale,corner[2]]
}

// 三点定圆弧。局部米制平面拟合，按弦高误差采样供 GeoJSON 和地图共用。
function arc(start: MapPoint, via: MapPoint, end: MapPoint): MapPoint[] {
  const sy = 111132.92, sx = 111320 * Math.cos(start[1] * Math.PI / 180)
  const ax = (via[0]-start[0])*sx, ay = (via[1]-start[1])*sy
  const bx = (end[0]-start[0])*sx, by = (end[1]-start[1])*sy
  const cross = ax*by-ay*bx
  if (Math.abs(cross) < 0.001 * Math.max(Math.hypot(bx,by), 1)) throw new Error("圆弧的三个点太接近或共线，请重新指定弧上的点。")
  const a2 = ax*ax+ay*ay, b2 = bx*bx+by*by
  const cx = (by*a2-ay*b2)/(2*cross), cy = (ax*b2-bx*a2)/(2*cross)
  const radius = Math.hypot(cx,cy)
  const begin = Math.atan2(-cy,-cx)
  let sweep = Math.atan2(by-cy,bx-cx)-begin
  if (cross > 0 && sweep < 0) sweep += 2*Math.PI
  if (cross < 0 && sweep > 0) sweep -= 2*Math.PI
  const step = Math.min(Math.PI/18, 2*Math.acos(Math.max(-1,1-0.04/radius)))
  const count = Math.max(2, Math.ceil(Math.abs(sweep)/step))
  if (!Number.isFinite(count) || count > 1024) throw new Error("圆弧范围过大，请重新指定弧上的点。")
  return Array.from({ length: count }, (_,i) => {
    const t = (i+1)/count, angle = begin+t*sweep
    return i+1 === count ? end : [start[0]+(cx+radius*Math.cos(angle))/sx,
      start[1]+(cy+radius*Math.sin(angle))/sy, start[2]+t*(end[2]-start[2])]
  })
}

export function sketchPoints(path: SketchKnot[]): MapPoint[] {
  return path.flatMap((k,i) => k.via && i ? arc(path[i-1].point,k.via,k.point) : [k.point])
}

function intersects(a: XY,b: XY,c: XY,d: XY) {
  if (Math.max(a[0],b[0]) < Math.min(c[0],d[0]) || Math.max(c[0],d[0]) < Math.min(a[0],b[0]) ||
      Math.max(a[1],b[1]) < Math.min(c[1],d[1]) || Math.max(c[1],d[1]) < Math.min(a[1],b[1])) return false
  const side = (p: XY,q: XY,r: XY) => Math.sign((q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]))
  return side(a,b,c)*side(a,b,d) <= 0 && side(c,d,a)*side(c,d,b) <= 0
}

function ringsCross(a: XY[], b: XY[]) {
  for (let i=0; i<a.length-1; i++) {
    for (let j=a===b ? i+2 : 0; j<b.length-1; j++) {
      if (a===b && i===0 && j===b.length-2) continue
      if (intersects(a[i],a[i+1],b[j],b[j+1])) return true
    }
  }
  return false
}

export function finishOutline(paths: SketchKnot[][], displayLift = 0.35): DrawnOutline {
  const coordinates: XY[][] = []
  let height = -Infinity
  for (const path of paths) {
    const points = sketchPoints(path)
    const ring = normalizeRing(points.map(([x,y]) => [x,y]))
    if (ring.length < 4) throw new Error("每个轮廓至少需要三个不共线的点。")
    if (ringsCross(ring,ring)) throw new Error("边线相交，请撤回相交的线段。")
    if (coordinates.length) {
      const [x,y] = ring[0]
      if (!pointInRing(x,y,coordinates[0]) || coordinates.some(r => ringsCross(r,ring)) ||
        coordinates.slice(1).some(h => pointInRing(x,y,h) || pointInRing(h[0][0],h[0][1],ring))) {
        throw new Error("天井须位于建筑外圈内，并与其他边线分开。")
      }
    }
    const [ox,oy] = ring[0]
    const signed = ring.slice(1).reduce((a,[x,y],i) =>
      a + (ring[i][0]-ox)*(y-oy) - (x-ox)*(ring[i][1]-oy), 0)
    if (areaM2({ type:"Polygon",coordinates:[ring] }) <= 0 || signed === 0) throw new Error("轮廓面积为零，请检查折点。")
    // GeoJSON 外圈逆时针、内圈顺时针；控制点保留用户绘制顺序。
    const wantCounterclockwise = coordinates.length === 0
    coordinates.push((signed > 0) === wantCounterclockwise ? ring : ring.reverse())
    for (const p of points) height = Math.max(height, p[2])
  }
  const geometry = { type: "Polygon" as const, coordinates }
  return { geometry, area_m2: areaM2(geometry), display_height_m: height+displayLift, outline_paths: paths }
}

export function finishCourtyard(building: CurrentBuilding, path: SketchKnot[], ref?: CourtyardRef): DrawnOutline {
  if (!path.length) throw new Error("请先绘制天井。")
  const parts = polygons(building.geometry)
  const [x,y] = path[0].point
  const partIndex = ref?.polygonIndex ?? parts.findIndex(([outer,...holes]) =>
    pointInRing(x,y,outer) && !holes.some(hole => pointInRing(x,y,hole)))
  const original = parts[partIndex]
  if (!original || (ref && (ref.buildingId !== building.properties.id || ref.ringIndex < 1 || !original[ref.ringIndex]))) {
    throw new Error("请选择建筑外圈内的位置绘制天井。")
  }
  const ringIndex = ref?.ringIndex ?? original.length
  const height = building.properties.display_height_m
  const existingPaths = original.map(ring => ring.slice(0,-1).map(([lon,lat]): SketchKnot => ({ point:[lon,lat,height] })))
  existingPaths[ringIndex] = path
  const checked = finishOutline(existingPaths,0)
  const updated = original.slice()
  updated[ringIndex] = polygons(checked.geometry)[0][ringIndex]
  const otherParts = parts.filter((_,index) => index !== partIndex)
  if (otherParts.some(part => clipping.intersection(updated,part).length > 0)) {
    throw new Error("修改后的天井与同一建筑的其他轮廓重叠，请调整内圈。")
  }
  const geometry: BuildingGeometry = building.geometry.type === "Polygon"
    ? { type:"Polygon", coordinates:updated }
    : { type:"MultiPolygon", coordinates:parts.map((part,index) => index === partIndex ? updated : part) }
  const originalPaths = building.properties.outline_paths
  const displayPaths = parts.length === 1
    ? originalPaths?.length === original.length ? originalPaths.slice() : existingPaths
    : undefined
  if (displayPaths) displayPaths[ringIndex] = path
  return { geometry, display_height_m:height, area_m2:areaM2(geometry), outline_paths:displayPaths }
}
