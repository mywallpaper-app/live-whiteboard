import { sanitizeAvatarUrl, type Gradient, type Rect, type RoomPeerInfo } from '@mywallpaper/sdk'
import { gradientToCss, normalizeHex6 } from './gradient.ts'
import type { UiStrings } from './i18n.ts'
import type { ToolMode } from './types.ts'

const STUDIO_SWATCHES = [
  '#38f9d7',
  '#56c2ff',
  '#7b61ff',
  '#ff4fd8',
  '#ff6b6b',
  '#ffb347',
  '#ffe66d',
  '#a3ff57',
  '#f4f7ff',
] as const

const ICONS = {
  neon: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.8v2.1M8 12.1v2.1M3.2 3.2l1.5 1.5M11.3 11.3l1.5 1.5M1.8 8h2.1M12.1 8h2.1M3.2 12.8l1.5-1.5M11.3 4.7l1.5-1.5"/><circle cx="8" cy="8" r="2.3" fill="currentColor" stroke="none"/></svg>`,
  ink: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12.6 2.4a1.6 1.6 0 0 1 1 1c.2.6 0 1.4-.5 1.9L6.4 12l-3.6 1.2L4 9.6l6.7-6.7c.5-.5 1.3-.7 1.9-.5Z"/><path d="M9.7 4.1 11.9 6.3"/></svg>`,
  highlighter: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.6 2.5 13.5 6.4 7.2 12.7 3.3 8.8 9.6 2.5Z"/><path d="M3.3 8.8 2 13.5l4.7-1.3"/><path d="M7.8 4.3 11.7 8.2"/></svg>`,
  eraser: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.4 13.2h6.8"/><path d="M3.2 10.1 8.8 4.5a1.5 1.5 0 0 1 2.1 0l2.2 2.2a1.5 1.5 0 0 1 0 2.1l-4.4 4.4H5.3l-2.1-2.1a1.5 1.5 0 0 1 0-2.1Z"/><path d="m6.4 6.9 3.8 3.8"/></svg>`,
  undo: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.2 6.2H10a3.4 3.4 0 1 1 0 6.8H7.2"/><path d="M6.4 3.8 3.8 6.2l2.6 2.4"/></svg>`,
  redo: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M11.8 6.2H6a3.4 3.4 0 1 0 0 6.8h2.8"/><path d="M9.6 3.8l2.6 2.4-2.6 2.4"/></svg>`,
  clear: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.8 4.4h10.4"/><path d="M6 2.5h4"/><path d="M4.4 4.4 5 12.6a1.1 1.1 0 0 0 1.1 1h3.8a1.1 1.1 0 0 0 1.1-1l.6-8.2"/></svg>`,
} as const

export interface StudioDockCallbacks {
  onToggleDraw: () => void
  onSelectTool: (tool: ToolMode) => void
  onSelectSolidColor: (hex: string) => void
  onToggleGradientInk: () => void
  onChangeSize: (size: number) => void
  onUndo: () => void
  onRedo: () => void
  onClear: () => void
  onLayoutChanged: () => void
}

export interface StudioDockState {
  drawMode: boolean
  tool: ToolMode
  solidColor: string
  useGradient: boolean
  brushSize: number
  ephemeralSeconds: number
  canUndo: boolean
  canRedo: boolean
  canClear: boolean
  inkGradient: Gradient
  autoHide: boolean
  opacity: number
}

function monogramOf(handle: string): string {
  const clean = handle.replace(/^@+/, '').trim()
  if (!clean) return 'P'
  const m = clean.match(/[A-Za-z0-9]/)
  return (m ? m[0]! : clean[0]!).toUpperCase()
}

export class StudioDockUi {
  private readonly root: HTMLDivElement
  private readonly dock: HTMLElement
  private readonly colorPop: HTMLDivElement

  private readonly drawBtn: HTMLButtonElement
  private readonly drawLabel: HTMLSpanElement
  private readonly toolBtns = new Map<ToolMode, HTMLButtonElement>()
  private readonly solidOrbBtn: HTMLButtonElement
  private readonly solidOrbFill: HTMLSpanElement
  private readonly gradOrbBtn: HTMLButtonElement
  private readonly sizeDot: HTMLSpanElement
  private readonly sizeSlider: HTMLInputElement
  private readonly sizeVal: HTMLSpanElement
  private readonly undoBtn: HTMLButtonElement
  private readonly redoBtn: HTMLButtonElement
  private readonly clearBtn: HTMLButtonElement
  private readonly ephemeralPill: HTMLSpanElement
  private readonly roomPill: HTMLDivElement
  private readonly peerStack: HTMLSpanElement
  private readonly roomText: HTMLSpanElement
  private readonly swatchBtns: HTMLButtonElement[] = []
  private readonly customColorInput: HTMLInputElement

  private readonly cb: StudioDockCallbacks
  private strings: UiStrings
  private autoHide = true
  private hovered = false
  private colorPopOpen = false
  private lastTouchMs = performance.now()
  private lastPeerSig = ''

  constructor(initial: StudioDockState, strings: UiStrings, cb: StudioDockCallbacks) {
    this.cb = cb
    this.strings = strings
    this.autoHide = initial.autoHide

    this.root = document.createElement('div')
    this.root.className = 'wb-ui-root'

    // Compact floating color popover (above dock)
    this.colorPop = document.createElement('div')
    this.colorPop.className = 'wb-color-pop'
    this.colorPop.hidden = true

    for (const hex of STUDIO_SWATCHES) {
      const sw = document.createElement('button')
      sw.type = 'button'
      sw.className = 'wb-swatch'
      sw.dataset.hex = hex
      sw.style.background = hex
      sw.title = hex
      sw.addEventListener('click', (e) => {
        e.stopPropagation()
        this.touch()
        this.cb.onSelectSolidColor(hex)
        this.setColorPopOpen(false)
      })
      this.swatchBtns.push(sw)
      this.colorPop.appendChild(sw)
    }

    const customWrap = document.createElement('label')
    customWrap.className = 'wb-custom-color-label'
    customWrap.title = strings.customColor
    this.customColorInput = document.createElement('input')
    this.customColorInput.type = 'color'
    this.customColorInput.value = normalizeHex6(initial.solidColor)
    this.customColorInput.addEventListener('input', () => {
      this.touch()
      this.cb.onSelectSolidColor(normalizeHex6(this.customColorInput.value))
    })
    customWrap.appendChild(this.customColorInput)
    this.colorPop.appendChild(customWrap)

    // Floating single-line studio dock
    this.dock = document.createElement('nav')
    this.dock.className = 'wb-dock'
    this.dock.setAttribute('aria-label', strings.dockLabel)

    // 1. Draw / Lock toggle pill
    this.drawBtn = document.createElement('button')
    this.drawBtn.type = 'button'
    this.drawBtn.className = 'wb-draw-toggle'
    this.drawBtn.title = strings.drawToggleTip
    const drawDot = document.createElement('span')
    drawDot.className = 'wb-draw-dot'
    this.drawLabel = document.createElement('span')
    this.drawBtn.append(drawDot, this.drawLabel)
    this.drawBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.touch()
      this.cb.onToggleDraw()
    })

    // 2. Brush mode switcher (Neon / Ink / Highlighter / Eraser)
    const seg = document.createElement('div')
    seg.className = 'wb-seg'
    seg.append(
      this.makeToolButton('neon', ICONS.neon, strings.neon, false),
      this.makeToolButton('ink', ICONS.ink, strings.ink, false),
      this.makeToolButton('highlighter', ICONS.highlighter, strings.highlighter, false),
      this.makeToolButton('eraser', ICONS.eraser, strings.eraser, true),
    )

    // 3. Free Color Swatch + Gradient Ink toggle
    const colorGroup = document.createElement('div')
    colorGroup.className = 'wb-color-group'

    this.solidOrbBtn = document.createElement('button')
    this.solidOrbBtn.type = 'button'
    this.solidOrbBtn.className = 'wb-orb-btn'
    this.solidOrbBtn.title = strings.colorTip
    this.solidOrbFill = document.createElement('span')
    this.solidOrbFill.className = 'wb-orb-fill'
    this.solidOrbBtn.appendChild(this.solidOrbFill)
    this.solidOrbBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.touch()
      this.setColorPopOpen(!this.colorPopOpen)
    })

    this.gradOrbBtn = document.createElement('button')
    this.gradOrbBtn.type = 'button'
    this.gradOrbBtn.className = 'wb-orb-btn wb-orb-grad'
    this.gradOrbBtn.title = strings.gradientTip
    const gradFill = document.createElement('span')
    gradFill.className = 'wb-orb-fill'
    this.gradOrbBtn.appendChild(gradFill)
    this.gradOrbBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.touch()
      this.setColorPopOpen(false)
      this.cb.onToggleGradientInk()
    })
    colorGroup.append(this.solidOrbBtn, this.gradOrbBtn)

    // 4. Size slider + live preview dot
    const sizeWrap = document.createElement('div')
    sizeWrap.className = 'wb-size-wrap'
    sizeWrap.title = strings.sizeTip

    const dotBox = document.createElement('span')
    dotBox.className = 'wb-size-dot-box'
    this.sizeDot = document.createElement('span')
    this.sizeDot.className = 'wb-size-dot'
    dotBox.appendChild(this.sizeDot)

    this.sizeSlider = document.createElement('input')
    this.sizeSlider.type = 'range'
    this.sizeSlider.className = 'wb-size-slider'
    this.sizeSlider.min = '1'
    this.sizeSlider.max = '28'
    this.sizeSlider.step = '1'
    this.sizeSlider.value = String(initial.brushSize)
    this.sizeSlider.addEventListener('input', () => {
      this.touch()
      this.cb.onChangeSize(Math.round(Number(this.sizeSlider.value)))
    })
    this.sizeSlider.addEventListener('pointerdown', (e) => e.stopPropagation())

    this.sizeVal = document.createElement('span')
    this.sizeVal.className = 'wb-size-val'
    sizeWrap.append(dotBox, this.sizeSlider, this.sizeVal)

    // 5. Undo / Redo / Clear
    const actions = document.createElement('div')
    actions.className = 'wb-actions'
    this.undoBtn = this.makeActionButton(ICONS.undo, strings.undoTip, false, () => this.cb.onUndo())
    this.redoBtn = this.makeActionButton(ICONS.redo, strings.redoTip, false, () => this.cb.onRedo())
    this.clearBtn = this.makeActionButton(ICONS.clear, strings.clearTip, true, () => this.cb.onClear())
    actions.append(this.undoBtn, this.redoBtn, this.clearBtn)

    // 6. Optional ephemeral fade chip + live Room Peer pill
    this.ephemeralPill = document.createElement('span')
    this.ephemeralPill.className = 'wb-ephemeral-pill'
    this.ephemeralPill.hidden = true

    this.roomPill = document.createElement('div')
    this.roomPill.className = 'wb-room-pill'
    const pulse = document.createElement('span')
    pulse.className = 'wb-live-pulse'
    this.peerStack = document.createElement('span')
    this.peerStack.className = 'wb-peer-stack'
    this.roomText = document.createElement('span')
    this.roomText.textContent = strings.roomSolo
    this.roomPill.append(pulse, this.peerStack, this.roomText)

    this.dock.append(
      this.drawBtn,
      this.sep(),
      seg,
      this.sep(),
      colorGroup,
      this.sep(),
      sizeWrap,
      this.sep(),
      actions,
      this.ephemeralPill,
      this.sep(),
      this.roomPill,
    )

    // Prevent clicks on dock from starting canvas strokes
    this.dock.addEventListener('pointerdown', (e) => {
      e.stopPropagation()
      this.touch()
    })
    this.colorPop.addEventListener('pointerdown', (e) => {
      e.stopPropagation()
      this.touch()
    })
    this.dock.addEventListener('pointerenter', () => {
      this.hovered = true
      this.touch()
    })
    this.dock.addEventListener('pointerleave', () => {
      this.hovered = false
    })

    this.root.append(this.colorPop, this.dock)
    document.body.appendChild(this.root)
    this.sync(initial)
  }

  private sep(): HTMLSpanElement {
    const el = document.createElement('span')
    el.className = 'wb-sep'
    return el
  }

  private makeToolButton(tool: ToolMode, svg: string, label: string, iconOnly: boolean): HTMLButtonElement {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = iconOnly ? 'wb-tool-btn wb-icon-only' : 'wb-tool-btn'
    btn.dataset.tool = tool
    btn.title = label
    btn.innerHTML = iconOnly
      ? `<span class="wb-ico">${svg}</span>`
      : `<span class="wb-ico">${svg}</span><span class="wb-tool-lbl"></span>`
    if (!iconOnly) {
      btn.querySelector('.wb-tool-lbl')!.textContent = label
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.touch()
      this.setColorPopOpen(false)
      this.cb.onSelectTool(tool)
    })
    this.toolBtns.set(tool, btn)
    return btn
  }

  private makeActionButton(
    svg: string,
    title: string,
    danger: boolean,
    onClick: () => void,
  ): HTMLButtonElement {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = danger ? 'wb-act-btn wb-danger' : 'wb-act-btn'
    btn.title = title
    btn.innerHTML = `<span class="wb-ico">${svg}</span>`
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.touch()
      onClick()
    })
    return btn
  }

  setStrings(strings: UiStrings): void {
    this.strings = strings
    this.dock.setAttribute('aria-label', strings.dockLabel)
    this.drawBtn.title = strings.drawToggleTip
    this.solidOrbBtn.title = strings.colorTip
    this.gradOrbBtn.title = strings.gradientTip
    this.undoBtn.title = strings.undoTip
    this.redoBtn.title = strings.redoTip
    this.clearBtn.title = strings.clearTip

    const labels: Record<ToolMode, string> = {
      neon: strings.neon,
      ink: strings.ink,
      highlighter: strings.highlighter,
      eraser: strings.eraser,
    }
    for (const [mode, btn] of this.toolBtns) {
      btn.title = labels[mode]
      const lbl = btn.querySelector('.wb-tool-lbl')
      if (lbl) lbl.textContent = labels[mode]
    }
  }

  sync(state: StudioDockState): void {
    this.autoHide = state.autoHide
    this.root.style.opacity = String(state.opacity)
    this.root.style.setProperty('--wb-grad', gradientToCss(state.inkGradient))
    this.root.style.setProperty('--wb-accent', state.solidColor)

    this.drawBtn.classList.toggle('wb-active', state.drawMode)
    this.drawLabel.textContent = state.drawMode ? this.strings.drawOn : this.strings.drawLocked

    for (const [mode, btn] of this.toolBtns) {
      btn.classList.toggle('wb-active', state.tool === mode)
    }

    this.solidOrbFill.style.background = state.solidColor
    this.solidOrbBtn.classList.toggle('wb-active', !state.useGradient && state.tool !== 'eraser')
    this.gradOrbBtn.classList.toggle('wb-active', state.useGradient && state.tool !== 'eraser')

    this.customColorInput.value = normalizeHex6(state.solidColor)
    for (const sw of this.swatchBtns) {
      sw.classList.toggle('wb-active', !state.useGradient && sw.dataset.hex === state.solidColor.toLowerCase())
    }

    this.sizeSlider.value = String(state.brushSize)
    this.sizeVal.textContent = `${state.brushSize}`
    const dotPx = Math.max(4, Math.min(16, 3 + state.brushSize * 0.48))
    this.sizeDot.style.width = `${dotPx.toFixed(1)}px`
    this.sizeDot.style.height = `${dotPx.toFixed(1)}px`
    this.sizeDot.style.background = state.useGradient ? gradientToCss(state.inkGradient) : state.solidColor

    this.undoBtn.disabled = !state.canUndo
    this.redoBtn.disabled = !state.canRedo
    this.clearBtn.disabled = !state.canClear

    if (state.ephemeralSeconds > 0) {
      this.ephemeralPill.hidden = false
      this.ephemeralPill.textContent = this.strings.ephemeralBadge(state.ephemeralSeconds)
    } else {
      this.ephemeralPill.hidden = true
    }

    if (!this.autoHide) {
      this.dock.classList.remove('wb-dock-hidden')
    }
  }

  setRoomPeers(active: boolean, paused: boolean, peers: readonly RoomPeerInfo[]): void {
    const live = active && !paused
    const sig = `${live ? 1 : 0}|${peers.map((p) => `${p.id}:${p.color}:${p.avatarUrl ?? ''}`).join(',')}`
    if (sig === this.lastPeerSig) return
    this.lastPeerSig = sig

    this.roomPill.classList.toggle('wb-room-live', live)
    this.peerStack.replaceChildren()

    if (live && peers.length > 0) {
      const shown = peers.slice(0, 3)
      for (const peer of shown) {
        const badge = document.createElement('span')
        badge.className = 'wb-mini-av'
        badge.style.background = normalizeHex6(peer.color, '#7b61ff')
        badge.title = peer.handle
        const safeAvatar = sanitizeAvatarUrl(peer.avatarUrl)
        if (safeAvatar) {
          const img = document.createElement('img')
          img.src = safeAvatar
          img.alt = peer.handle
          img.referrerPolicy = 'no-referrer'
          img.onerror = () => {
            img.remove()
            badge.textContent = monogramOf(peer.handle)
          }
          badge.appendChild(img)
        } else {
          badge.textContent = monogramOf(peer.handle)
        }
        this.peerStack.appendChild(badge)
      }
      this.roomText.textContent = this.strings.roomLive(peers.length + 1)
    } else if (live) {
      this.roomText.textContent = this.strings.roomLive(1)
    } else {
      this.roomText.textContent = this.strings.roomSolo
    }
    this.cb.onLayoutChanged()
  }

  setColorPopOpen(open: boolean): void {
    if (this.colorPopOpen === open) return
    this.colorPopOpen = open
    this.colorPop.hidden = !open
    this.cb.onLayoutChanged()
  }

  isColorPopOpen(): boolean {
    return this.colorPopOpen
  }

  touch(): void {
    this.lastTouchMs = performance.now()
    this.dock.classList.remove('wb-dock-hidden')
  }

  updateAutoHide(nowMs: number, drawingNow: boolean): void {
    if (!this.autoHide || this.hovered || this.colorPopOpen || drawingNow) {
      this.dock.classList.remove('wb-dock-hidden')
      return
    }
    if (nowMs - this.lastTouchMs > 3600) {
      this.dock.classList.add('wb-dock-hidden')
    }
  }

  /** Returns interactive bounding rectangles for `mw.catchRegions` when in click-through locked mode. */
  getCatchRects(): Rect[] {
    const rects: Rect[] = []
    const dockRect = this.dock.getBoundingClientRect()
    if (dockRect.width > 0 && dockRect.height > 0) {
      // Generous bottom hover lip keeps auto-hide effortless to wake
      rects.push({
        x: Math.max(0, dockRect.left - 14),
        y: Math.max(0, dockRect.top - 14),
        w: dockRect.width + 28,
        h: dockRect.height + 28,
      })
    }
    if (this.colorPopOpen) {
      const popRect = this.colorPop.getBoundingClientRect()
      if (popRect.width > 0 && popRect.height > 0) {
        rects.push({
          x: Math.max(0, popRect.left - 6),
          y: Math.max(0, popRect.top - 6),
          w: popRect.width + 12,
          h: popRect.height + 12,
        })
      }
    }
    return rects
  }

  containsEventTarget(target: EventTarget | null): boolean {
    return target instanceof Node && (this.dock.contains(target) || this.colorPop.contains(target))
  }

  dispose(): void {
    this.root.remove()
  }
}
