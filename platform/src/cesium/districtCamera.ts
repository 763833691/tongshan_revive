import * as C from "cesium"
import { pointInRing, unitParts, type UnitFeature } from "@/lib/units"

type Point = [number, number]
const MIN_RANGE = 10

export function districtCameraBounds(unit: UnitFeature) {
  const parts = unitParts(unit)
  const outerPoints = parts.flatMap(([outer]) => outer.map(([lon, lat]) => C.Cartesian3.fromDegrees(lon, lat)))
  const sphere = C.BoundingSphere.fromPoints(outerPoints)
  const frame = C.Transforms.eastNorthUpToFixedFrame(sphere.center)
  const inverse = C.Matrix4.inverseTransformation(frame, new C.Matrix4())
  const localParts = parts.map(part => part.map(ring => ring.map(([lon, lat]): Point => {
    const local = C.Matrix4.multiplyByPoint(inverse, C.Cartesian3.fromDegrees(lon, lat), new C.Cartesian3())
    return [local.x, local.y]
  })))
  const localPoints = localParts.flatMap(([outer]) => outer)

  return {
    radius: sphere.radius, range: Math.max(190, sphere.radius * 2.2), frame, inverse, localParts,
    west: Math.min(...localPoints.map(([x]) => x)),
    east: Math.max(...localPoints.map(([x]) => x)),
    south: Math.min(...localPoints.map(([, y]) => y)),
    north: Math.max(...localPoints.map(([, y]) => y)),
  }
}

type DistrictBounds = ReturnType<typeof districtCameraBounds>

function nearestDistrictPoint(x: number, y: number, { localParts }: DistrictBounds): Point {
  if (localParts.some(([outer, ...holes]) =>
    pointInRing(x, y, outer) && !holes.some(hole => pointInRing(x, y, hole)))) return [x, y]

  // When a drag crosses the polygon or a hole, slide along the nearest boundary segment.
  let nearest = localParts[0][0][0]
  let minDistance = Infinity
  for (const part of localParts) {
    for (const ring of part) {
      for (let i = 1; i < ring.length; i++) {
        const [ax, ay] = ring[i - 1]
        const [bx, by] = ring[i]
        const dx = bx - ax
        const dy = by - ay
        const lengthSquared = dx * dx + dy * dy
        if (!lengthSquared) continue
        const t = C.Math.clamp(((x - ax) * dx + (y - ay) * dy) / lengthSquared, 0, 1)
        const px = ax + dx * t
        const py = ay + dy * t
        const distance = (x - px) ** 2 + (y - py) ** 2
        if (distance < minDistance) {
          nearest = [px, py]
          minDistance = distance
        }
      }
    }
  }
  return nearest
}

export function districtViewSphere(bounds: DistrictBounds, groundHeight: number) {
  const [x, y] = nearestDistrictPoint(0, 0, bounds)
  const center = C.Matrix4.multiplyByPoint(bounds.frame, new C.Cartesian3(x, y, groundHeight), new C.Cartesian3())
  return new C.BoundingSphere(center, bounds.radius)
}

export function constrainDistrictPosition(
  positionWC: C.Cartesian3, directionWC: C.Cartesian3, bounds: DistrictBounds, groundHeight: number,
) {
  const position = C.Matrix4.multiplyByPoint(bounds.inverse, positionWC, new C.Cartesian3())
  const direction = C.Matrix4.multiplyByPointAsVector(bounds.inverse, directionWC, new C.Cartesian3())
  if (direction.z >= -0.05) return undefined
  // Keep the ground point under the center of the view in the district, even at an oblique angle.
  const range = (groundHeight - position.z) / direction.z
  const x = position.x + direction.x * range
  const y = position.y + direction.y * range
  const limitedRange = C.Math.clamp(range, MIN_RANGE, bounds.range)
  // Limit panning more when zoomed out so the district stays near the center of the view.
  const zoomFraction = limitedRange / bounds.range
  const inset = 0.32 * zoomFraction ** 2
  const west = C.Math.lerp(bounds.west, bounds.east, inset)
  const east = C.Math.lerp(bounds.east, bounds.west, inset)
  const south = C.Math.lerp(bounds.south, bounds.north, inset)
  const north = C.Math.lerp(bounds.north, bounds.south, inset)
  const [targetX, targetY] = nearestDistrictPoint(C.Math.clamp(x, west, east), C.Math.clamp(y, south, north), bounds)
  const dx = targetX - x
  const dy = targetY - y
  const zoom = range - limitedRange
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01 && Math.abs(zoom) < 0.01) return undefined

  position.x += dx + direction.x * zoom
  position.y += dy + direction.y * zoom
  position.z += direction.z * zoom
  return C.Matrix4.multiplyByPoint(bounds.frame, position, position)
}
