export const DISTRICT_BADGE_WIDTH = 42
export const DISTRICT_BADGE_HEIGHT = 30

const palette = {
  normal: { top: "#302d23", bottom: "#171c1c", border: "#d4b575", ink: "#fff0cb" },
  selected: { top: "#ffe1a1", bottom: "#deb060", border: "#fff0c7", ink: "#291e11" },
}

type BadgeState = keyof typeof palette

const badges = new Map<string, HTMLCanvasElement>()

export function districtBadge(unit: number, state: BadgeState): HTMLCanvasElement {
  const key = `${unit}:${state}`
  const cached = badges.get(key)
  if (cached) return cached

  const canvas = document.createElement("canvas")
  const resolution = 3
  canvas.width = DISTRICT_BADGE_WIDTH * resolution
  canvas.height = DISTRICT_BADGE_HEIGHT * resolution
  const ctx = canvas.getContext("2d")!
  ctx.scale(resolution, resolution)

  const colors = palette[state]
  const background = ctx.createLinearGradient(0, 2, 0, 27)
  background.addColorStop(0, colors.top)
  background.addColorStop(1, colors.bottom)

  // Cut corners and a double rule echo the shape of an old street plaque.
  ctx.beginPath()
  ctx.moveTo(7, 2)
  ctx.lineTo(35, 2)
  ctx.lineTo(40, 7)
  ctx.lineTo(40, 22)
  ctx.lineTo(35, 27)
  ctx.lineTo(7, 27)
  ctx.lineTo(2, 22)
  ctx.lineTo(2, 7)
  ctx.closePath()
  ctx.fillStyle = background
  ctx.shadowColor = "#000b"
  ctx.shadowBlur = 2 * resolution
  ctx.shadowOffsetY = resolution
  ctx.fill()
  ctx.shadowColor = "transparent"
  ctx.strokeStyle = colors.border
  ctx.lineWidth = 1
  ctx.stroke()

  ctx.strokeStyle = colors.ink
  ctx.globalAlpha = 0.45
  ctx.lineWidth = 0.6
  ctx.beginPath()
  ctx.moveTo(9, 5)
  ctx.lineTo(33, 5)
  ctx.moveTo(9, 24)
  ctx.lineTo(33, 24)
  ctx.stroke()
  ctx.globalAlpha = 1

  ctx.fillStyle = colors.ink
  ctx.font = '700 18px Georgia, "Times New Roman", serif'
  ctx.textAlign = "center"
  ctx.textBaseline = "alphabetic"
  ctx.fillText(String(unit).padStart(2, "0"), DISTRICT_BADGE_WIDTH / 2, 20, 32)

  badges.set(key, canvas)
  return canvas
}
