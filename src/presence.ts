import { sanitizeAvatarUrl, type InterpolatedPoint, type PeerInterpolator, type RoomPeerInfo, type RoomValue } from '@mywallpaper/sdk'
import { hexToRgb, mixToWhite, normalizeHex6, rgbCss } from './gradient.ts'

const MAX_PEERS = 6
const MAX_DPR = 2
const LABEL_FONT = "600 12px 'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
const MONO_FONT = "700 11px 'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"

interface AvatarEntry {
  img: HTMLImageElement
  status: 'loading' | 'loaded' | 'error'
}

interface PeerVisualState {
  downCharge: number
  phase: number
  rawHandle: string
  label: string
  labelWidth: number
  monogram: string
}

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v)

function formatHandle(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return '@friend'
  const withAt = trimmed.startsWith('@') ? trimmed : `@${trimmed}`
  return withAt.length > 22 ? `${withAt.slice(0, 21)}…` : withAt
}

function monogramOf(handle: string): string {
  const clean = handle.replace(/^@+/, '').trim()
  if (!clean) return 'P'
  const m = clean.match(/[A-Za-z0-9]/)
  return (m ? m[0]! : clean[0]!).toUpperCase()
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w * 0.5, h * 0.5)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}

/**
 * 165 Hz interpolated peer cursor overlay with real profile avatar badges (`avatarUrl`),
 * graceful colored monogram fallbacks, live frosted @handle tags, and glowing drawing nibs.
 */
export class PeerPresenceOverlay {
  private readonly container: HTMLElement
  private readonly interp: PeerInterpolator
  private showCursors: boolean
  private masterOpacity = 1

  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private viewW = 1
  private viewH = 1
  private dpr = 1

  private hasEntries = false
  private hasPixels = false
  private lastDrawMs: number | null = null

  private readonly avatars = new Map<string, AvatarEntry>()
  private readonly visuals = new Map<string, PeerVisualState>()

  constructor(container: HTMLElement, interp: PeerInterpolator, showCursors: boolean) {
    this.container = container
    this.interp = interp
    this.showCursors = showCursors
  }

  setShowCursors(show: boolean): void {
    this.showCursors = show
    if (!show) this.clearPixels()
  }

  setOpacity(opacity: number): void {
    this.masterOpacity = clamp01(opacity)
  }

  onPeersChanged(peers: readonly RoomPeerInfo[], active: boolean, paused: boolean): void {
    for (let i = 0; i < peers.length; i++) {
      const p = peers[i]!
      const safe = sanitizeAvatarUrl(p.avatarUrl)
      if (safe) this.prefetchAvatar(safe)
    }
    if (!active || paused) {
      this.clear()
    }
  }

  onRemoteCursor(peerId: string, values: Readonly<Record<string, RoomValue>>): void {
    this.interp.push(peerId, values)
    this.hasEntries = true
  }

  removePeer(peerId: string): void {
    this.interp.remove(peerId)
    this.visuals.delete(peerId)
  }

  resize(width: number, height: number): void {
    this.viewW = Math.max(1, Math.round(width))
    this.viewH = Math.max(1, Math.round(height))
    if (this.canvas) this.syncSize()
  }

  resetClock(): void {
    this.lastDrawMs = null
  }

  clear(): void {
    this.interp.clear()
    this.hasEntries = false
    this.visuals.clear()
    this.lastDrawMs = null
    this.clearPixels()
    if (this.canvas) {
      if (this.canvas.width !== 0 || this.canvas.height !== 0) {
        this.canvas.width = 0
        this.canvas.height = 0
      }
      this.canvas.style.display = 'none'
    }
  }

  draw(active: boolean, paused: boolean, nowMs: number): void {
    if (!active || paused || !this.showCursors) {
      if (this.hasPixels) this.clearPixels()
      this.lastDrawMs = null
      return
    }
    if (!this.hasEntries) {
      if (this.hasPixels) this.clearPixels()
      this.lastDrawMs = null
      return
    }

    const points = this.interp.sample()
    if (points.length === 0) {
      this.hasEntries = false
      if (this.hasPixels) this.clearPixels()
      this.lastDrawMs = null
      return
    }

    const ctx = this.ensureCanvas()
    if (!ctx) return

    const dt =
      this.lastDrawMs === null ? 1 / 120 : Math.min(0.05, Math.max(0.001, (nowMs - this.lastDrawMs) * 0.001))
    this.lastDrawMs = nowMs

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    ctx.clearRect(0, 0, this.viewW, this.viewH)

    const count = Math.min(points.length, MAX_PEERS)
    for (let i = 0; i < count; i++) {
      const pt = points[i]!
      if (pt.opacity <= 0.01) continue
      this.drawPeer(ctx, pt, dt)
    }

    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    this.hasPixels = true
  }

  private drawPeer(ctx: CanvasRenderingContext2D, pt: InterpolatedPoint, dt: number): void {
    const x = clamp01(pt.x) * this.viewW
    const y = clamp01(pt.y) * this.viewH
    const opacity = pt.opacity * this.masterOpacity

    const strokeColor =
      typeof pt.values.color === 'string' && pt.values.color.trim().length > 0
        ? normalizeHex6(pt.values.color, pt.color)
        : normalizeHex6(pt.color, '#38f9d7')
    const peerColor = normalizeHex6(pt.color, strokeColor)
    const accentRgb = hexToRgb(strokeColor)
    const peerRgb = hexToRgb(peerColor)
    const coreRgb = mixToWhite(accentRgb, 0.78)

    let vis = this.visuals.get(pt.id)
    if (!vis) {
      vis = {
        downCharge: pt.down ? 1 : 0,
        phase: (pt.id.charCodeAt(0) || 1) * 1.1,
        rawHandle: '',
        label: '',
        labelWidth: 0,
        monogram: 'P',
      }
      this.visuals.set(pt.id, vis)
    }

    const targetDown = pt.down ? 1 : 0
    vis.downCharge += (targetDown - vis.downCharge) * Math.min(1, dt * 16)
    vis.phase += dt * (2.6 + vis.downCharge * 3.4)

    // 1. Glowing nib contact aura when drawing
    if (vis.downCharge > 0.02) {
      const c = vis.downCharge
      const pulse = 1 + Math.sin(vis.phase * 2.2) * 0.14
      const glowR = (14 + c * 10) * pulse
      const grad = ctx.createRadialGradient(x, y, 0, x, y, glowR)
      grad.addColorStop(0, rgbCss(coreRgb, 0.75 * c))
      grad.addColorStop(0.42, rgbCss(accentRgb, 0.34 * c))
      grad.addColorStop(1, rgbCss(accentRgb, 0))
      ctx.save()
      ctx.globalCompositeOperation = 'lighter'
      ctx.globalAlpha = opacity
      ctx.fillStyle = grad
      ctx.beginPath()
      ctx.arc(x, y, glowR, 0, Math.PI * 2)
      ctx.fill()

      // Concentric active-stroke ripple ring
      ctx.strokeStyle = rgbCss(accentRgb, 0.75 * c)
      ctx.lineWidth = 1.4
      ctx.beginPath()
      ctx.arc(x, y, 7 + c * 5 * pulse, 0, Math.PI * 2)
      ctx.stroke()
      ctx.restore()
    }

    // 2. Precision studio pointer arrow anchored at (x, y)
    ctx.save()
    ctx.globalCompositeOperation = 'source-over'
    ctx.globalAlpha = opacity
    ctx.translate(x, y)

    ctx.shadowColor = 'rgba(0, 0, 0, 0.48)'
    ctx.shadowBlur = 8
    ctx.shadowOffsetY = 2

    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(13.5, 9.2)
    ctx.lineTo(7.4, 10.1)
    ctx.lineTo(4.4, 15.8)
    ctx.closePath()
    ctx.fillStyle = rgbCss(accentRgb)
    ctx.fill()
    ctx.lineWidth = 1.45
    ctx.lineJoin = 'round'
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.94)'
    ctx.stroke()

    // Tiny luminous nib tip dot
    ctx.shadowColor = 'transparent'
    ctx.fillStyle = rgbCss(coreRgb)
    ctx.beginPath()
    ctx.arc(0, 0, 2.3 + vis.downCharge * 1.1, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()

    // 3. Avatar + @handle frosted glass badge pill
    ctx.save()
    ctx.globalCompositeOperation = 'source-over'
    ctx.font = LABEL_FONT
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'

    const rawHandle = pt.handle || pt.id
    if (vis.rawHandle !== rawHandle) {
      vis.rawHandle = rawHandle
      vis.label = formatHandle(rawHandle)
      vis.labelWidth = ctx.measureText(vis.label).width
      vis.monogram = monogramOf(rawHandle)
    }

    const avatarDia = 24
    const pillH = 28
    const padL = 3
    const gapAvatar = 7
    const dotSpace = vis.downCharge > 0.08 ? 11 : 0
    const padR = 10
    const pillW = Math.ceil(padL + avatarDia + gapAvatar + vis.labelWidth + dotSpace + padR)

    let px = Math.round(x + 15)
    let py = Math.round(y + 13)
    if (px + pillW > this.viewW - 10) px = Math.round(x - pillW - 12)
    if (py + pillH > this.viewH - 72) py = Math.round(y - pillH - 12)
    px = Math.max(8, Math.min(this.viewW - pillW - 8, px))
    py = Math.max(8, Math.min(this.viewH - pillH - 8, py))

    // Pill shadow + frosted dark surface
    ctx.globalAlpha = opacity
    ctx.shadowColor = 'rgba(4, 7, 16, 0.52)'
    ctx.shadowBlur = 14
    ctx.shadowOffsetY = 4
    roundedRect(ctx, px, py, pillW, pillH, pillH * 0.5)
    ctx.fillStyle = 'rgba(13, 17, 30, 0.88)'
    ctx.fill()

    // Crisp hairline border tinted by peer color
    ctx.shadowColor = 'transparent'
    ctx.strokeStyle = rgbCss(peerRgb, 0.55 + vis.downCharge * 0.35)
    ctx.lineWidth = 1.1
    ctx.stroke()

    // Avatar circle (real profile image or crisp gradient monogram badge fallback)
    const avCx = px + padL + avatarDia * 0.5
    const avCy = py + pillH * 0.5
    const avR = avatarDia * 0.5 - 0.5
    this.drawAvatarCircle(ctx, avCx, avCy, avR, pt.avatarUrl, peerRgb, vis.monogram, opacity)

    // Handle text
    ctx.font = LABEL_FONT
    ctx.fillStyle = '#f3f6ff'
    ctx.globalAlpha = 0.96 * opacity
    const textX = px + padL + avatarDia + gapAvatar
    ctx.fillText(vis.label, textX, avCy + 0.5)

    // Live drawing dot inside badge when actively sketching
    if (vis.downCharge > 0.08) {
      const dotX = textX + vis.labelWidth + 7
      ctx.fillStyle = rgbCss(accentRgb)
      ctx.globalAlpha = 0.95 * vis.downCharge * opacity
      ctx.beginPath()
      ctx.arc(dotX, avCy, 3.0, 0, Math.PI * 2)
      ctx.fill()
    }

    ctx.restore()
  }

  private drawAvatarCircle(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    r: number,
    avatarUrl: string | undefined,
    peerRgb: { r: number; g: number; b: number },
    monogram: string,
    opacity: number,
  ): void {
    const entry = avatarUrl ? this.prefetchAvatar(avatarUrl) : undefined

    ctx.save()
    ctx.globalAlpha = opacity
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.closePath()
    ctx.clip()

    if (entry && entry.status === 'loaded' && entry.img.naturalWidth > 0 && entry.img.naturalHeight > 0) {
      const iw = entry.img.naturalWidth
      const ih = entry.img.naturalHeight
      const scale = Math.max((r * 2) / iw, (r * 2) / ih)
      const dw = iw * scale
      const dh = ih * scale
      ctx.drawImage(entry.img, cx - dw * 0.5, cy - dh * 0.5, dw, dh)
    } else {
      // Graceful rich colored monogram badge fallback
      const light = mixToWhite(peerRgb, 0.25)
      const grad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r)
      grad.addColorStop(0, rgbCss(light))
      grad.addColorStop(1, rgbCss(peerRgb))
      ctx.fillStyle = grad
      ctx.fillRect(cx - r, cy - r, r * 2, r * 2)

      ctx.font = MONO_FONT
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillStyle = '#090d18'
      ctx.fillText(monogram, cx, cy + 0.5)
    }
    ctx.restore()

    // Clean avatar ring
    ctx.save()
    ctx.globalAlpha = opacity
    ctx.strokeStyle = rgbCss(peerRgb, 0.92)
    ctx.lineWidth = 1.4
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.stroke()
    ctx.restore()
  }

  private prefetchAvatar(rawUrl: string): AvatarEntry | undefined {
    const url = sanitizeAvatarUrl(rawUrl)
    if (!url) return undefined
    const existing = this.avatars.get(url)
    if (existing) return existing
    const img = new Image()
    img.decoding = 'async'
    img.referrerPolicy = 'no-referrer'
    const entry: AvatarEntry = { img, status: 'loading' }
    this.avatars.set(url, entry)
    img.onload = () => {
      entry.status = 'loaded'
    }
    img.onerror = () => {
      entry.status = 'error'
    }
    img.src = url
    if (img.complete && img.naturalWidth > 0) {
      entry.status = 'loaded'
    }
    return entry
  }

  private ensureCanvas(): CanvasRenderingContext2D | null {
    if (!this.canvas) {
      const el = document.createElement('canvas')
      el.className = 'wb-presence'
      this.container.appendChild(el)
      const ctx = el.getContext('2d', { alpha: true })
      if (!ctx) {
        el.remove()
        return null
      }
      this.canvas = el
      this.ctx = ctx
    }
    if (this.canvas.style.display === 'none') {
      this.canvas.style.display = 'block'
    }
    this.syncSize()
    return this.ctx
  }

  private syncSize(): void {
    if (!this.canvas) return
    this.dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), MAX_DPR)
    const pw = Math.max(1, Math.round(this.viewW * this.dpr))
    const ph = Math.max(1, Math.round(this.viewH * this.dpr))
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw
      this.canvas.height = ph
      this.hasPixels = false
    }
  }

  private clearPixels(): void {
    if (!this.hasPixels || !this.ctx || !this.canvas) return
    this.ctx.setTransform(1, 0, 0, 1, 0, 0)
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
    this.hasPixels = false
  }

  dispose(): void {
    this.clear()
    if (this.canvas) {
      this.canvas.remove()
      this.canvas = null
      this.ctx = null
    }
    this.avatars.clear()
  }
}
