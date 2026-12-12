import * as C from "cesium"
import type { DoorStatus } from "@/lib/buildingDoorFilter"

export interface DoorLabelTarget {
  id: string
  number: string
  text: string
  description: string
  status: DoorStatus
  position: C.Cartesian3
  group?: string
  preferred?: boolean
}
export type DoorAction = "attach" | "detach" | "save" | "cancel"
export interface DoorActionState {
  id: string
  canDetach: boolean
  mode?: "attach" | "detach"
  number?: string
  count?: number
  conflict?: string
}

const nearDistance = 280
const maxVisible = 64

export default class CurrentDoorLabels {
  private overlay = document.createElement("div")
  private buttons = new Map<string, { shell: HTMLDivElement; button: HTMLButtonElement }>()
  private actions = document.createElement("div")
  private dock = document.createElement("div")
  private guide = document.createElement("p")
  private actionState?: DoorActionState
  private detach: HTMLButtonElement
  private save: HTMLButtonElement
  private cancel: HTMLButtonElement
  private targets: DoorLabelTarget[] = []
  private selected = new Set<string>()
  private matrix = C.Matrix4.clone(C.Matrix4.IDENTITY)
  private lastView?: C.Matrix4
  private lastProjection?: C.Matrix4
  private width = 0
  private height = 0
  private hidden = false
  private dirty = true
  private scene: C.Scene
  private choose: (id: string, number: string) => void
  private unsubscribe: () => void

  constructor(scene: C.Scene, container: Element, choose: (id: string, number: string) => void, action: (action: DoorAction) => void) {
    this.scene = scene
    this.choose = choose
    this.overlay.className = "map-door-labels"
    this.overlay.setAttribute("role", "group")
    this.overlay.setAttribute("aria-label", "地图建筑门牌")
    const command = (name: string, value: DoorAction) => {
      const button = document.createElement("button")
      button.type = "button"
      button.textContent = name
      button.dataset.action = value
      button.addEventListener("click", () => action(value))
      return button
    }
    this.actions.className = "map-door-actions"
    this.actions.setAttribute("role", "group")
    this.actions.setAttribute("aria-label", "门牌关联操作")
    this.detach = command("取消关联", "detach")
    this.actions.append(command("关联体块", "attach"), this.detach)
    this.dock.className = "map-door-workflow"
    this.dock.hidden = true
    this.dock.setAttribute("role", "group")
    this.dock.setAttribute("aria-label", "门牌关联确认")
    this.guide.setAttribute("aria-live", "polite")
    this.save = command("确认关联", "save")
    this.cancel = command("取消", "cancel")
    this.dock.append(this.guide, this.save, this.cancel)
    this.overlay.append(this.dock)
    this.overlay.addEventListener("wheel", event => {
      event.preventDefault()
      this.scene.canvas.dispatchEvent(new WheelEvent("wheel", {
        bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY,
        deltaX: event.deltaX, deltaY: event.deltaY, deltaZ: event.deltaZ, deltaMode: event.deltaMode,
        ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey,
      }))
    }, { passive: false })
    container.appendChild(this.overlay)
    this.unsubscribe = scene.postRender.addEventListener(() => this.update())
  }

  setTargets(targets: DoorLabelTarget[]) {
    this.targets = targets
    this.invalidate()
  }

  setSelected(selected: Set<string>) {
    this.selected = selected
    this.invalidate()
  }

  setActions(state?: DoorActionState) {
    const actionFocused = this.actions.contains(document.activeElement)
    const dockFocused = this.dock.contains(document.activeElement)
    this.actionState = state
    this.detach.disabled = !state?.canDetach
    this.detach.title = state?.canDetach ? "点选要移出这户的体块" : "这户还没有可移出的体块"
    this.dock.hidden = !state?.mode
    if (state?.mode) {
      const adding = state.mode === "attach"
      this.guide.textContent = `${state.number} · ${(state.count ?? 0) ?
        `待${adding ? "关联" : "移出"} ${state.count} 个体块` : `点选要${adding ? "关联" : "移出"}的体块`}${state.conflict ? ` · 原门牌 ${state.conflict}` : ""}`
      this.save.textContent = adding ? "确认关联" : "确认取消关联"
      this.save.disabled = !state.count
    }
    if (state?.mode || !state) this.actions.remove()
    if (state?.mode && actionFocused) this.cancel.focus({ preventScroll:true })
    if (state && !state.mode && dockFocused) this.buttons.get(state.id)?.button.focus({ preventScroll:true })
    this.invalidate()
  }

  setOffset(matrix: C.Matrix4) {
    C.Matrix4.clone(matrix, this.matrix)
    this.invalidate()
  }

  setHidden(hidden: boolean) {
    if (this.hidden === hidden) return
    this.hidden = hidden
    this.overlay.hidden = hidden
    this.invalidate()
  }

  private invalidate() {
    this.dirty = true
    this.scene.requestRender()
  }

  private update() {
    if (this.hidden) return
    const { camera, canvas } = this.scene
    const { clientWidth: width, clientHeight: height } = canvas
    if (!this.dirty && width === this.width && height === this.height &&
        C.Matrix4.equals(this.lastView, camera.viewMatrix) &&
        C.Matrix4.equals(this.lastProjection, camera.frustum.projectionMatrix)) return
    this.lastView = C.Matrix4.clone(camera.viewMatrix, this.lastView)
    this.lastProjection = C.Matrix4.clone(camera.frustum.projectionMatrix, this.lastProjection)
    this.width = width
    this.height = height
    this.dirty = false

    const visible: { target: DoorLabelTarget; x: number; y: number; halfWidth: number; priority: number }[] = []
    const world = new C.Cartesian3()
    const eye = new C.Cartesian3()
    const pixel = new C.Cartesian2()
    for (const target of this.targets) {
      C.Matrix4.multiplyByPoint(this.matrix, target.position, world)
      C.Cartesian3.subtract(world, camera.positionWC, eye)
      if (C.Cartesian3.magnitudeSquared(eye) > nearDistance ** 2 || C.Cartesian3.dot(eye, camera.directionWC) <= 0) continue
      const point = this.scene.cartesianToCanvasCoordinates(world, pixel)
      if (!point) continue
      const x = Math.round(point.x)
      const y = Math.round(point.y - 8)
      const halfWidth = Math.max(16, Math.ceil(target.text.length * 4 + 7))
      if (x < halfWidth + 3 || x > width - halfWidth - 3 || y < 14 || y > height - 14) continue
      const priority = (this.actionState?.id === target.id ? 8 : 0) +
        (this.selected.has(target.id) ? 4 : 0) + (target.preferred ? 2 : 0) + (target.status === "paired" ? 1 : 0)
      visible.push({ target, x, y, halfWidth, priority })
    }
    visible.sort((a,b) => b.priority - a.priority ||
      Math.hypot(a.x-width/2,a.y-height/2) - Math.hypot(b.x-width/2,b.y-height/2))
    const display: typeof visible = []
    const courts = new Set<string>()
    for (const label of visible) {
      const court = label.target.group
      if (court && courts.has(court)) continue
      if (display.some(other => Math.abs(label.y-other.y) < 25 && Math.abs(label.x-other.x) < label.halfWidth+other.halfWidth+4)) continue
      if (court) courts.add(court)
      display.push(label)
      if (display.length === maxVisible) break
    }
    const kept = new Set(display.map(({ target }) => target.id))
    for (const [id, { shell }] of this.buttons) {
      if (kept.has(id)) continue
      shell.remove()
      this.buttons.delete(id)
    }
    for (const { target, x, y } of display) {
      let entry = this.buttons.get(target.id)
      if (!entry) {
        const shell = document.createElement("div")
        shell.className = "map-door-shell"
        const button = document.createElement("button")
        button.type = "button"
        button.className = "map-door-label"
        button.addEventListener("click", () => {
          const number = button.dataset.doorNumber
          if (number) this.choose(target.id, number)
        })
        shell.append(button)
        this.overlay.appendChild(shell)
        entry = { button, shell }
        this.buttons.set(target.id, entry)
      }
      const { button, shell } = entry
      if (button.textContent !== target.text) button.textContent = target.text
      button.title = target.description
      button.setAttribute("aria-label", target.description)
      button.setAttribute("aria-pressed", String(this.selected.has(target.id)))
      button.dataset.doorNumber = target.number
      button.dataset.doorStatus = target.status
      shell.style.left = `${x}px`
      shell.style.top = `${y}px`
      if (this.actionState?.id === target.id && !this.actionState.mode) {
        if (this.actions.parentElement !== shell) shell.appendChild(this.actions)
        shell.dataset.toolbarSide = y < 54 ? "below" : "above"
        shell.style.setProperty("--door-actions-shift", `${Math.min(width-96,Math.max(96,x))-x}px`)
      }
    }
  }

  destroy() {
    this.unsubscribe()
    this.overlay.remove()
    this.buttons.clear()
  }
}
