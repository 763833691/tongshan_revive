import * as C from "cesium"
import { culturalRelicLocations, culturalRelicLocationsByName } from "@/lib/culturalRelics"

const bodyColor = C.Color.fromCssColorString("#ffd486")
const protectionColor = C.Color.fromCssColorString("#ff786f")
const controlColor = C.Color.fromCssColorString("#6ee6a2")
const referenceColor = C.Color.fromCssColorString("#b9a8ff")

export class CulturalRelicLayer {
  private readonly markers: C.Entity[] = []
  private readonly boundaries: C.Entity[] = []
  private readonly namesByMarker = new Map<C.Entity, string>()
  private markersVisible = false
  private readonly viewer: C.Viewer
  private readonly offset: () => number

  constructor(viewer: C.Viewer, offset: () => number) {
    this.viewer = viewer
    this.offset = offset
    for (const site of culturalRelicLocations) {
      const [lon, lat] = site.position
      const color = site.body.length ? bodyColor : referenceColor
      const marker = viewer.entities.add({
        id: `cultural-relic-${site.name}`,
        name: site.name,
        position: new C.CallbackPositionProperty(() =>
          C.Cartesian3.fromDegrees(lon, lat, (site.height ?? 0) + offset() + 3), false),
        point: {
          pixelSize: 8, color, outlineColor: C.Color.fromCssColorString("#122124"), outlineWidth: 1,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: site.name, font: "600 13px 'Microsoft YaHei', sans-serif", fillColor: color,
          showBackground: true, backgroundColor: C.Color.fromCssColorString("#17262c").withAlpha(0.93),
          backgroundPadding: new C.Cartesian2(5, 3),
          verticalOrigin: C.VerticalOrigin.BOTTOM, pixelOffset: new C.Cartesian2(0, -7),
          distanceDisplayCondition: new C.DistanceDisplayCondition(0, 480),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      })
      this.markers.push(marker)
      this.namesByMarker.set(marker, site.name)
      this.addLine(site.name, "body", site.body, bodyColor, this.markers)
      this.addLine(site.name, "protection", site.protection, protectionColor, this.boundaries)
      this.addLine(site.name, "control", site.control, controlColor, this.boundaries)
    }
  }

  private addLine(name: string, kind: string, coordinates: number[][], color: C.Color, entities: C.Entity[]) {
    if (!coordinates.length) return
    entities.push(this.viewer.entities.add({
      id: `cultural-relic-${kind}-${name}`,
      polyline: {
        positions: coordinates.map(([lon, lat]) => C.Cartesian3.fromDegrees(lon, lat)),
        width: kind === "body" ? 2.9 : 2,
        material: kind === "body" ? color : new C.PolylineDashMaterialProperty({ color, dashLength: 13 }),
        clampToGround: true,
      },
    }))
  }

  show(markers: boolean, boundaries: boolean) {
    this.markersVisible = markers
    for (const entity of this.markers) entity.show = markers
    for (const entity of this.boundaries) entity.show = markers && boundaries
    this.viewer.scene.requestRender()
  }

  pick(screen: C.Cartesian2) {
    if (!this.markersVisible) return undefined
    for (const hit of this.viewer.scene.drillPick(screen, 4, 3, 3)) {
      if (!(hit.id instanceof C.Entity)) continue
      const name = this.namesByMarker.get(hit.id)
      if (name) return name
    }
  }

  focus(name: string) {
    const site = culturalRelicLocationsByName.get(name)
    if (!site) return false
    const [lon, lat] = site.position
    const center = C.Cartesian3.fromDegrees(lon, lat, (site.height ?? 0) + this.offset())
    const sphere = new C.BoundingSphere(center, Math.max(12, site.span / 2))
    this.viewer.camera.flyToBoundingSphere(sphere, {
      duration: 0.7,
      offset: new C.HeadingPitchRange(this.viewer.camera.heading, C.Math.toRadians(-70), Math.max(55, site.span * 1.2)),
    })
    return true
  }
}
