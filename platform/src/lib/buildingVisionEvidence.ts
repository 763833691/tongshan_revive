import clipping from "polygon-clipping"
import { areaM2, polygons, type BuildingGeometry, type CurrentBuilding } from "./currentBuildings"
import type { MapPoint } from "./outlineDrawing"

function bounds(geometry: BuildingGeometry) {
  const box = [Infinity, Infinity, -Infinity, -Infinity]
  for (const polygon of polygons(geometry)) {
    for (const [x,y] of polygon[0]) {
      box[0] = Math.min(box[0],x)
      box[1] = Math.min(box[1],y)
      box[2] = Math.max(box[2],x)
      box[3] = Math.max(box[3],y)
    }
  }
  return box
}

function cadOverlap(geometry: BuildingGeometry, buildings: CurrentBuilding[], except?: string) {
  const [w,s,e,n] = bounds(geometry)
  const pieces = buildings.flatMap(building => {
    if (building.properties.id === except || building.properties.status === "excluded") return []
    const [bw,bs,be,bn] = bounds(building.geometry)
    if (be <= w || bw >= e || bn <= s || bs >= n) return []
    const intersection = clipping.intersection(polygons(geometry),polygons(building.geometry))
    return intersection.length ? [intersection] : []
  })
  if (!pieces.length) return 0
  return areaM2({ type:"MultiPolygon", coordinates:clipping.union(pieces[0],...pieces.slice(1)) })
}

export function overlapBlocksEdit(geometry: BuildingGeometry, buildings: CurrentBuilding[], except?: string) {
  return cadOverlap(geometry,buildings,except) >= Math.max(1.5,areaM2(geometry)*0.12)
}

export function hasDuplicateFootprint(target: CurrentBuilding, buildings: CurrentBuilding[]) {
  const area = areaM2(target.geometry)
  if (area <= 0) return false
  return buildings.some(building => {
    const overlap = cadOverlap(target.geometry,[building],target.properties.id)
    return overlap >= 0.85*area && overlap >= 0.85*areaM2(building.geometry)
  })
}

export function hasModelEdges(
  ring: MapPoint[],
  roofHeight: number,
  heightAt: (point: MapPoint) => number | undefined,
) {
  // Take physical offsets on either side of each proposed edge, rather than following image pixels.
  const metresY = 111132.92
  const metresX = 111320*Math.cos(ring[0][1]*Math.PI/180)
  const winding = Math.sign(ring.reduce((sum,[x,y],i) => {
    const [ex,ey] = ring[(i+1)%ring.length]
    return sum+(x-ring[0][0])*(ey-ring[0][1])-(ex-ring[0][0])*(y-ring[0][1])
  },0))
  let total = 0, supported = 0
  const directions: [number,number][] = []
  for (let i=0; i<ring.length; i++) {
    const [x,y,z] = ring[i], [ex,ey] = ring[(i+1)%ring.length]
    const dx = (ex-x)*metresX, dy = (ey-y)*metresY, length = Math.hypot(dx,dy)
    total += length
    if (length < 1.5) continue
    const nx = -dy/length*0.8/metresX, ny = dx/length*0.8/metresY
    const votes = [0.25,0.5,0.75].map(t => {
      const cx = x+t*(ex-x), cy = y+t*(ey-y)
      const left = heightAt([cx+nx,cy+ny,z])
      const right = heightAt([cx-nx,cy-ny,z])
      return left === undefined || right === undefined || Math.abs(left-right) < 1.6 ||
        Math.abs(Math.max(left,right)-roofHeight) > 3 ? 0 : Math.sign(left-right)
    })
    if (votes.filter(vote => vote === winding).length < 2) continue
    supported += length
    directions.push([dx/length,dy/length])
  }
  return supported >= total*0.5 && directions.some(([x,y],i) =>
    directions.slice(i+1).some(([u,v]) => Math.abs(x*v-y*u) >= 0.45))
}
