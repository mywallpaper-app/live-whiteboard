import {
  GRADIENT_LUT_SIZE,
  hexToRgb,
  mixToWhite,
  rasterizeGradientLut,
  rgbCss,
  sampleLutRgb,
  type Rgb,
} from './gradient.ts'
import { evaluateSpline, traceRibbonOutline, type SplineSample } from './spline.ts'
import type { BoardOptions, Stroke } from './types.ts'

const MAX_DPR = 2
const BLOOM_SCALE = 0.25
const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v)

interface CachedSpline {
  strokeRef: Stroke
  pointCount: number
  size: number
  mode: Stroke['mode']
  viewW: number
  viewH: number
  samples: SplineSample[]
}

interface DissolveGhost {
  stroke: Stroke
  startedAt: number
  durationMs: number
}

export class WhiteboardRenderer {
  private readonly canvas: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D

  /** Cached persistent strokes layer so 165 Hz live drawing only redraws the active stroke. */
  private staticCanvas: HTMLCanvasElement | null = null
  private staticCtx: CanvasRenderingContext2D | null = null
  private staticDirty = true
  private staticHasPixels = false

  /** Full-res scratch canvas for seam-free single-alpha gradient & highlighter strokes. */
  private scratchCanvas: HTMLCanvasElement | null = null
  private scratchCtx: CanvasRenderingContext2D | null = null

  /** Quarter-res optical bloom canvas (16x fewer pixels => silky Gaussian neon glow at 165 Hz). */
  private bloomCanvas: HTMLCanvasElement | null = null
  private bloomCtx: CanvasRenderingContext2D | null = null

  private viewW = 1
  private viewH = 1
  private dpr = 1
  private options: BoardOptions
  private readonly liveLut = new Uint8Array(GRADIENT_LUT_SIZE * 4)
  private readonly tempLut = new Uint8Array(GRADIENT_LUT_SIZE * 4)

  private readonly splineCache = new Map<string, CachedSpline>()
  private readonly ghosts: DissolveGhost[] = []

  private eraserCursor: { x: number; y: number; radius: number; visible: boolean } = {
    x: 0,
    y: 0,
    radius: 16,
    visible: false,
  }

  private dirty = true

  constructor(canvas: HTMLCanvasElement, options: BoardOptions) {
    this.canvas = canvas
    const ctx = canvas.getContext('2d', { alpha: true })
    if (!ctx) throw new Error('2D canvas context unavailable')
    this.ctx = ctx
    this.options = options
    rasterizeGradientLut(options.inkGradient.stops, this.liveLut)
  }

  applyOptions(options: BoardOptions): void {
    this.options = options
    rasterizeGradientLut(options.inkGradient.stops, this.liveLut)
    this.staticDirty = true
    this.dirty = true
  }

  markDirty(staticChanged = false): void {
    if (staticChanged) this.staticDirty = true
    this.dirty = true
  }

  resize(width: number, height: number): void {
    this.viewW = Math.max(1, Math.round(width))
    this.viewH = Math.max(1, Math.round(height))
    this.dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), MAX_DPR)
    const pw = Math.max(1, Math.round(this.viewW * this.dpr))
    const ph = Math.max(1, Math.round(this.viewH * this.dpr))
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw
      this.canvas.height = ph
    }
    if (this.staticCanvas && (this.staticCanvas.width !== pw || this.staticCanvas.height !== ph)) {
      this.staticCanvas.width = pw
      this.staticCanvas.height = ph
    }
    if (this.scratchCanvas && (this.scratchCanvas.width !== pw || this.scratchCanvas.height !== ph)) {
      this.scratchCanvas.width = pw
      this.scratchCanvas.height = ph
    }
    const bw = Math.max(1, Math.ceil(this.viewW * BLOOM_SCALE))
    const bh = Math.max(1, Math.ceil(this.viewH * BLOOM_SCALE))
    if (this.bloomCanvas && (this.bloomCanvas.width !== bw || this.bloomCanvas.height !== bh)) {
      this.bloomCanvas.width = bw
      this.bloomCanvas.height = bh
    }
    this.splineCache.clear()
    this.staticDirty = true
    this.dirty = true
  }

  setEraserCursor(x: number, y: number, radius: number, visible: boolean): void {
    const changed =
      this.eraserCursor.visible !== visible ||
      (visible &&
        (Math.abs(this.eraserCursor.x - x) > 0.25 ||
          Math.abs(this.eraserCursor.y - y) > 0.25 ||
          Math.abs(this.eraserCursor.radius - radius) > 0.25))
    this.eraserCursor.x = x
    this.eraserCursor.y = y
    this.eraserCursor.radius = radius
    this.eraserCursor.visible = visible
    if (changed) this.dirty = true
  }

  addDissolveGhost(stroke: Stroke, nowMs: number): void {
    this.ghosts.push({
      stroke,
      startedAt: nowMs,
      durationMs: 220,
    })
    if (this.ghosts.length > 18) this.ghosts.shift()
    this.dirty = true
  }

  invalidateStroke(id: string): void {
    this.splineCache.delete(id)
    this.staticDirty = true
    this.dirty = true
  }

  clearCache(): void {
    this.splineCache.clear()
    this.staticDirty = true
    this.dirty = true
  }

  /**
   * Prunes expired ephemeral strokes and draws the whiteboard when dirty or animated.
   * Returns true if any strokes expired (so caller can update UI/undo counts).
   */
  draw(
    strokes: Stroke[],
    remoteLiveStrokes: ReadonlyMap<string, Stroke>,
    localLiveStroke: Stroke | null,
    nowMs: number,
  ): boolean {
    let expiredAny = false
    let hasAnimated = this.ghosts.length > 0
    let hasPersistent = false
    let hasEphemeral = false

    // Prune expired ephemeral strokes
    for (let i = strokes.length - 1; i >= 0; i--) {
      const s = strokes[i]!
      if (s.ttlMs > 0 && s.bornAt !== null) {
        const age = nowMs - s.bornAt
        if (age >= s.ttlMs) {
          this.splineCache.delete(s.id)
          strokes.splice(i, 1)
          expiredAny = true
          this.dirty = true
        } else {
          hasEphemeral = true
          hasAnimated = true
        }
      } else {
        hasPersistent = true
      }
    }

    // Prune finished dissolve ghosts
    for (let i = this.ghosts.length - 1; i >= 0; i--) {
      const g = this.ghosts[i]!
      if (nowMs - g.startedAt >= g.durationMs) {
        this.ghosts.splice(i, 1)
        this.dirty = true
      }
    }

    if (localLiveStroke || remoteLiveStrokes.size > 0) {
      hasAnimated = true
    }

    if (!this.dirty && !this.staticDirty && !hasAnimated) {
      return expiredAny
    }
    this.dirty = false

    // Rebuild static persistent stroke layer only when committed strokes / style / size changed
    if (this.staticDirty) {
      this.rebuildStaticLayer(strokes, hasPersistent, nowMs)
    }

    const ctx = this.ctx
    const w = this.viewW
    const h = this.viewH

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    ctx.globalCompositeOperation = 'source-over'
    ctx.globalAlpha = 1

    const masterOpacity = clamp01(this.options.opacity)

    // 1. Optional frosted studio drawing sheet + subtle architectural micro-dot grid
    if (this.options.canvasOpacity > 0.005) {
      this.drawSheetBackdrop(ctx, w, h, this.options.canvasOpacity * masterOpacity)
    }

    // 2. Blit cached persistent committed strokes in ONE fast drawImage call
    if (this.staticHasPixels && this.staticCanvas) {
      ctx.globalCompositeOperation = 'source-over'
      ctx.globalAlpha = masterOpacity
      ctx.drawImage(this.staticCanvas, 0, 0, w, h)
      ctx.globalAlpha = 1
    }

    // 3. Render animated ephemeral strokes
    if (hasEphemeral) {
      for (let i = 0; i < strokes.length; i++) {
        const stroke = strokes[i]!
        if (stroke.ttlMs <= 0 || stroke.bornAt === null) continue
        const { alpha, bloomBoost } = this.ephemeralEnvelope(stroke, nowMs)
        if (alpha <= 0.004) continue
        this.renderStroke(ctx, stroke, alpha * masterOpacity, bloomBoost, nowMs)
      }
    }

    // 4. Render remote live strokes currently in progress
    for (const remoteStroke of remoteLiveStrokes.values()) {
      this.renderStroke(ctx, remoteStroke, masterOpacity, 0, nowMs)
    }

    // 5. Render local live stroke currently in progress
    if (localLiveStroke) {
      this.renderStroke(ctx, localLiveStroke, masterOpacity, 0, nowMs)
    }

    // 6. Render briefly dissolving erased strokes
    for (let i = 0; i < this.ghosts.length; i++) {
      const g = this.ghosts[i]!
      const p = clamp01((nowMs - g.startedAt) / g.durationMs)
      const fade = (1 - p) * (1 - p)
      if (fade > 0.01) {
        this.renderStroke(ctx, g.stroke, fade * 0.72 * masterOpacity, p * 0.45, nowMs)
      }
    }

    // 7. Eraser precision cursor ring when active
    if (this.eraserCursor.visible) {
      this.drawEraserRing(ctx, this.eraserCursor.x, this.eraserCursor.y, this.eraserCursor.radius)
    }

    // Trim stale spline cache entries
    if (this.splineCache.size > strokes.length + 24) {
      const alive = new Set<string>()
      for (let i = 0; i < strokes.length; i++) alive.add(strokes[i]!.id)
      if (localLiveStroke) alive.add(localLiveStroke.id)
      for (const rs of remoteLiveStrokes.values()) alive.add(rs.id)
      for (const key of this.splineCache.keys()) {
        if (!alive.has(key)) this.splineCache.delete(key)
      }
    }

    ctx.globalCompositeOperation = 'source-over'
    ctx.globalAlpha = 1
    return expiredAny
  }

  private rebuildStaticLayer(strokes: readonly Stroke[], hasPersistent: boolean, nowMs: number): void {
    this.staticDirty = false
    if (!hasPersistent) {
      if (this.staticCtx && this.staticCanvas && this.staticHasPixels) {
        this.staticCtx.setTransform(1, 0, 0, 1, 0, 0)
        this.staticCtx.clearRect(0, 0, this.staticCanvas.width, this.staticCanvas.height)
      }
      this.staticHasPixels = false
      return
    }

    const sCtx = this.ensureStatic()
    if (!sCtx || !this.staticCanvas) return

    sCtx.setTransform(1, 0, 0, 1, 0, 0)
    sCtx.clearRect(0, 0, this.staticCanvas.width, this.staticCanvas.height)
    sCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    sCtx.globalCompositeOperation = 'source-over'
    sCtx.globalAlpha = 1

    for (let i = 0; i < strokes.length; i++) {
      const stroke = strokes[i]!
      if (stroke.ttlMs > 0 && stroke.bornAt !== null) continue
      this.renderStroke(sCtx, stroke, 1.0, 0, nowMs)
    }
    this.staticHasPixels = true
  }

  private drawSheetBackdrop(ctx: CanvasRenderingContext2D, w: number, h: number, sheetAlpha: number): void {
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.42, 40, w * 0.5, h * 0.5, Math.hypot(w, h) * 0.65)
    grad.addColorStop(0, `rgba(16, 22, 38, ${(sheetAlpha * 0.94).toFixed(3)})`)
    grad.addColorStop(1, `rgba(9, 13, 24, ${sheetAlpha.toFixed(3)})`)
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, w, h)

    const step = 32
    const dotAlpha = Math.min(0.14, sheetAlpha * 0.22)
    if (dotAlpha > 0.008) {
      ctx.fillStyle = `rgba(180, 204, 255, ${dotAlpha.toFixed(3)})`
      const offX = ((w % step) * 0.5) | 0
      const offY = ((h % step) * 0.5) | 0
      for (let y = offY; y < h; y += step) {
        for (let x = offX; x < w; x += step) {
          ctx.fillRect(x, y, 1.25, 1.25)
        }
      }
    }
  }

  private ephemeralEnvelope(stroke: Stroke, nowMs: number): { alpha: number; bloomBoost: number } {
    if (stroke.ttlMs <= 0 || stroke.bornAt === null) {
      return { alpha: 1, bloomBoost: 0 }
    }
    const progress = clamp01((nowMs - stroke.bornAt) / stroke.ttlMs)
    if (progress <= 0.68) {
      return { alpha: 1, bloomBoost: 0 }
    }
    const f = (progress - 0.68) / 0.32
    const smooth = f * f * (3 - 2 * f)
    return {
      alpha: 1 - smooth,
      bloomBoost: smooth * 0.42,
    }
  }

  private getSamples(stroke: Stroke): SplineSample[] {
    const cached = this.splineCache.get(stroke.id)
    if (
      cached &&
      cached.strokeRef === stroke &&
      cached.pointCount === stroke.points.length &&
      cached.size === stroke.size &&
      cached.mode === stroke.mode &&
      cached.viewW === this.viewW &&
      cached.viewH === this.viewH
    ) {
      return cached.samples
    }
    const samples = evaluateSpline(stroke.points, stroke.size, stroke.mode, this.viewW, this.viewH)
    this.splineCache.set(stroke.id, {
      strokeRef: stroke,
      pointCount: stroke.points.length,
      size: stroke.size,
      mode: stroke.mode,
      viewW: this.viewW,
      viewH: this.viewH,
      samples,
    })
    return samples
  }

  private resolveStrokeLut(stroke: Stroke): Uint8Array {
    if (stroke.gradientStops && stroke.gradientStops.length >= 2) {
      rasterizeGradientLut(stroke.gradientStops, this.tempLut)
      return this.tempLut
    }
    return this.liveLut
  }

  private computeBounds(
    samples: readonly SplineSample[],
    padPx: number,
  ): { x: number; y: number; w: number; h: number } | null {
    if (samples.length === 0) return null
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let maxR = 1
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i]!
      if (s.x < minX) minX = s.x
      if (s.x > maxX) maxX = s.x
      if (s.y < minY) minY = s.y
      if (s.y > maxY) maxY = s.y
      if (s.r > maxR) maxR = s.r
    }
    const margin = Math.ceil(maxR * 2.6 + padPx)
    const x0 = Math.max(0, Math.floor(minX - margin))
    const y0 = Math.max(0, Math.floor(minY - margin))
    const x1 = Math.min(this.viewW, Math.ceil(maxX + margin))
    const y1 = Math.min(this.viewH, Math.ceil(maxY + margin))
    if (x1 <= x0 || y1 <= y0) return null
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
  }

  private renderStroke(
    ctx: CanvasRenderingContext2D,
    stroke: Stroke,
    alpha: number,
    bloomBoost: number,
    nowMs: number,
  ): void {
    const samples = this.getSamples(stroke)
    if (samples.length === 0) return

    const glow = Math.max(0, this.options.glowIntensity + bloomBoost)
    const solidRgb = hexToRgb(stroke.color)
    const lut = stroke.useGradient ? this.resolveStrokeLut(stroke) : null

    if (stroke.mode === 'neon') {
      this.renderNeonStroke(ctx, samples, solidRgb, lut, alpha, glow)
    } else if (stroke.mode === 'ink') {
      this.renderInkStroke(ctx, samples, solidRgb, lut, alpha, glow)
    } else {
      this.renderHighlighterStroke(ctx, samples, solidRgb, lut, alpha, glow)
    }

    if (bloomBoost > 0.04 && stroke.mode !== 'highlighter' && samples.length >= 4) {
      this.renderEphemeralEmbers(ctx, samples, solidRgb, lut, alpha, bloomBoost, nowMs)
    }
  }

  private renderNeonStroke(
    ctx: CanvasRenderingContext2D,
    samples: readonly SplineSample[],
    solidRgb: Rgb,
    lut: Uint8Array | null,
    alpha: number,
    glow: number,
  ): void {
    const sCtx = this.ensureScratch()
    const bCtx = this.ensureBloom()
    const gClamped = Math.min(1.85, Math.max(0, glow))
    const bounds = this.computeBounds(samples, 26 + gClamped * 24)
    if (!sCtx || !this.scratchCanvas || !bounds) {
      ctx.save()
      ctx.globalCompositeOperation = 'source-over'
      ctx.globalAlpha = alpha
      this.fillRibbonOpaque(ctx, samples, 1.0, false, solidRgb, lut, 0.05)
      ctx.restore()
      return
    }

    const sx = Math.floor(bounds.x * this.dpr)
    const sy = Math.floor(bounds.y * this.dpr)
    const sw = Math.max(1, Math.min(this.scratchCanvas.width - sx, Math.ceil(bounds.w * this.dpr)))
    const sh = Math.max(1, Math.min(this.scratchCanvas.height - sy, Math.ceil(bounds.h * this.dpr)))
    const dx = sx / this.dpr
    const dy = sy / this.dpr
    const dw = sw / this.dpr
    const dh = sh / this.dpr

    // 1. Render unified opaque glass body ONCE into scratch (eliminates gradient joint overlap beads)
    sCtx.setTransform(1, 0, 0, 1, 0, 0)
    sCtx.clearRect(sx, sy, sw, sh)
    sCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    sCtx.globalCompositeOperation = 'source-over'
    sCtx.globalAlpha = 1
    this.fillRibbonOpaque(sCtx, samples, 1.05, false, solidRgb, lut, 0.05)

    // 2. Quarter-res optical Gaussian bloom (silky soft light, 16x fewer pixels, zero beads)
    if (gClamped > 0.02 && bCtx && this.bloomCanvas) {
      const bx = Math.max(0, Math.floor(dx * BLOOM_SCALE))
      const by = Math.max(0, Math.floor(dy * BLOOM_SCALE))
      const bw = Math.max(1, Math.min(this.bloomCanvas.width - bx, Math.ceil(dw * BLOOM_SCALE) + 1))
      const bh = Math.max(1, Math.min(this.bloomCanvas.height - by, Math.ceil(dh * BLOOM_SCALE) + 1))

      // Tight optical corona pass (clear full small quarter-res bloom buffer so prior blur tails never leak)
      bCtx.setTransform(1, 0, 0, 1, 0, 0)
      bCtx.clearRect(0, 0, this.bloomCanvas.width, this.bloomCanvas.height)
      bCtx.imageSmoothingEnabled = true
      bCtx.imageSmoothingQuality = 'high'
      bCtx.filter = `blur(${(1.1 + gClamped * 1.1).toFixed(2)}px)`
      bCtx.drawImage(this.scratchCanvas, sx, sy, sw, sh, dx * BLOOM_SCALE, dy * BLOOM_SCALE, dw * BLOOM_SCALE, dh * BLOOM_SCALE)
      bCtx.filter = 'none'

      ctx.save()
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.globalCompositeOperation = 'lighter'
      ctx.globalAlpha = Math.min(0.88, 0.56 * gClamped) * alpha
      ctx.drawImage(this.bloomCanvas, bx, by, bw, bh, bx / BLOOM_SCALE, by / BLOOM_SCALE, bw / BLOOM_SCALE, bh / BLOOM_SCALE)

      // Wide atmospheric neon scatter pass
      bCtx.clearRect(0, 0, this.bloomCanvas.width, this.bloomCanvas.height)
      bCtx.filter = `blur(${(3.2 + gClamped * 3.1).toFixed(2)}px)`
      bCtx.drawImage(this.scratchCanvas, sx, sy, sw, sh, dx * BLOOM_SCALE, dy * BLOOM_SCALE, dw * BLOOM_SCALE, dh * BLOOM_SCALE)
      bCtx.filter = 'none'

      ctx.globalAlpha = Math.min(0.68, 0.44 * gClamped) * alpha
      ctx.drawImage(this.bloomCanvas, bx, by, bw, bh, bx / BLOOM_SCALE, by / BLOOM_SCALE, bw / BLOOM_SCALE, bh / BLOOM_SCALE)
      ctx.restore()
    }

    // 3. Crisp saturated neon glass tube body
    ctx.save()
    ctx.globalCompositeOperation = 'source-over'
    ctx.globalAlpha = 0.98 * alpha
    ctx.drawImage(this.scratchCanvas, sx, sy, sw, sh, dx, dy, dw, dh)

    // 4. Incandescent white-hot inner plasma core
    const coreAlpha = Math.min(0.95, 0.72 + Math.min(1, gClamped) * 0.22) * alpha
    if (lut) {
      sCtx.setTransform(1, 0, 0, 1, 0, 0)
      sCtx.clearRect(sx, sy, sw, sh)
      sCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
      sCtx.globalAlpha = 1
      this.fillRibbonOpaque(sCtx, samples, 0.35, false, solidRgb, lut, 0.84)
      ctx.globalAlpha = coreAlpha
      ctx.drawImage(this.scratchCanvas, sx, sy, sw, sh, dx, dy, dw, dh)
    } else {
      ctx.globalAlpha = coreAlpha
      this.fillRibbonOpaque(ctx, samples, 0.35, false, solidRgb, null, 0.84)
    }
    ctx.restore()
  }

  private renderInkStroke(
    ctx: CanvasRenderingContext2D,
    samples: readonly SplineSample[],
    solidRgb: Rgb,
    lut: Uint8Array | null,
    alpha: number,
    glow: number,
  ): void {
    const sCtx = this.ensureScratch()
    const bCtx = this.ensureBloom()
    const bounds = this.computeBounds(samples, 16)
    if (!sCtx || !this.scratchCanvas || !bounds) {
      ctx.save()
      ctx.globalCompositeOperation = 'source-over'
      ctx.globalAlpha = 0.98 * alpha
      this.fillRibbonOpaque(ctx, samples, 1.0, false, solidRgb, lut, 0)
      ctx.restore()
      return
    }

    const sx = Math.floor(bounds.x * this.dpr)
    const sy = Math.floor(bounds.y * this.dpr)
    const sw = Math.max(1, Math.min(this.scratchCanvas.width - sx, Math.ceil(bounds.w * this.dpr)))
    const sh = Math.max(1, Math.min(this.scratchCanvas.height - sy, Math.ceil(bounds.h * this.dpr)))
    const dx = sx / this.dpr
    const dy = sy / this.dpr
    const dw = sw / this.dpr
    const dh = sh / this.dpr

    sCtx.setTransform(1, 0, 0, 1, 0, 0)
    sCtx.clearRect(sx, sy, sw, sh)
    sCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    sCtx.globalCompositeOperation = 'source-over'
    sCtx.globalAlpha = 1
    this.fillRibbonOpaque(sCtx, samples, 1.0, false, solidRgb, lut, 0)

    ctx.save()
    // Subtle restrained ink edge halo (distinct from neon tube, keeps calligraphy legible on any wallpaper)
    if (glow > 0.1 && bCtx && this.bloomCanvas) {
      const bx = Math.max(0, Math.floor(dx * BLOOM_SCALE))
      const by = Math.max(0, Math.floor(dy * BLOOM_SCALE))
      const bw = Math.max(1, Math.min(this.bloomCanvas.width - bx, Math.ceil(dw * BLOOM_SCALE) + 1))
      const bh = Math.max(1, Math.min(this.bloomCanvas.height - by, Math.ceil(dh * BLOOM_SCALE) + 1))

      bCtx.setTransform(1, 0, 0, 1, 0, 0)
      bCtx.clearRect(0, 0, this.bloomCanvas.width, this.bloomCanvas.height)
      bCtx.filter = 'blur(1.2px)'
      bCtx.drawImage(this.scratchCanvas, sx, sy, sw, sh, dx * BLOOM_SCALE, dy * BLOOM_SCALE, dw * BLOOM_SCALE, dh * BLOOM_SCALE)
      bCtx.filter = 'none'

      ctx.globalCompositeOperation = 'source-over'
      ctx.globalAlpha = Math.min(0.24, 0.14 * glow) * alpha
      ctx.drawImage(this.bloomCanvas, bx, by, bw, bh, bx / BLOOM_SCALE, by / BLOOM_SCALE, bw / BLOOM_SCALE, bh / BLOOM_SCALE)
    }

    // Velvety variable-width calligraphic ink body
    ctx.globalCompositeOperation = 'source-over'
    ctx.globalAlpha = 0.98 * alpha
    ctx.drawImage(this.scratchCanvas, sx, sy, sw, sh, dx, dy, dw, dh)

    // Delicate glossy wet-ink highlight thread along spine
    sCtx.setTransform(1, 0, 0, 1, 0, 0)
    sCtx.clearRect(sx, sy, sw, sh)
    sCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    sCtx.globalAlpha = 1
    this.fillRibbonOpaque(sCtx, samples, 0.18, false, solidRgb, lut, 0.62)
    ctx.globalAlpha = 0.24 * alpha
    ctx.drawImage(this.scratchCanvas, sx, sy, sw, sh, dx, dy, dw, dh)
    ctx.restore()
  }

  private renderHighlighterStroke(
    ctx: CanvasRenderingContext2D,
    samples: readonly SplineSample[],
    solidRgb: Rgb,
    lut: Uint8Array | null,
    alpha: number,
    glow: number,
  ): void {
    const sCtx = this.ensureScratch()
    const bCtx = this.ensureBloom()
    const bounds = this.computeBounds(samples, 18)
    if (!sCtx || !this.scratchCanvas || !bounds) {
      ctx.save()
      ctx.globalCompositeOperation = 'source-over'
      ctx.globalAlpha = 0.36 * alpha
      this.fillRibbonOpaque(ctx, samples, 1.0, true, solidRgb, lut, 0.08)
      ctx.restore()
      return
    }

    const sx = Math.floor(bounds.x * this.dpr)
    const sy = Math.floor(bounds.y * this.dpr)
    const sw = Math.max(1, Math.min(this.scratchCanvas.width - sx, Math.ceil(bounds.w * this.dpr)))
    const sh = Math.max(1, Math.min(this.scratchCanvas.height - sy, Math.ceil(bounds.h * this.dpr)))
    const dx = sx / this.dpr
    const dy = sy / this.dpr
    const dw = sw / this.dpr
    const dh = sh / this.dpr

    // Draw unified opaque chisel stroke into offscreen buffer so alpha is 100% uniform (zero overlap seams)
    sCtx.setTransform(1, 0, 0, 1, 0, 0)
    sCtx.clearRect(sx, sy, sw, sh)
    sCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    sCtx.globalCompositeOperation = 'source-over'
    sCtx.globalAlpha = 1
    this.fillRibbonOpaque(sCtx, samples, 1.0, true, solidRgb, lut, 0.12)

    ctx.save()
    if (glow > 0.25 && bCtx && this.bloomCanvas) {
      const bx = Math.max(0, Math.floor(dx * BLOOM_SCALE))
      const by = Math.max(0, Math.floor(dy * BLOOM_SCALE))
      const bw = Math.max(1, Math.min(this.bloomCanvas.width - bx, Math.ceil(dw * BLOOM_SCALE) + 1))
      const bh = Math.max(1, Math.min(this.bloomCanvas.height - by, Math.ceil(dh * BLOOM_SCALE) + 1))

      bCtx.setTransform(1, 0, 0, 1, 0, 0)
      bCtx.clearRect(0, 0, this.bloomCanvas.width, this.bloomCanvas.height)
      bCtx.filter = 'blur(1.4px)'
      bCtx.drawImage(this.scratchCanvas, sx, sy, sw, sh, dx * BLOOM_SCALE, dy * BLOOM_SCALE, dw * BLOOM_SCALE, dh * BLOOM_SCALE)
      bCtx.filter = 'none'

      ctx.globalCompositeOperation = 'lighter'
      ctx.globalAlpha = Math.min(0.15, 0.08 * glow) * alpha
      ctx.drawImage(this.bloomCanvas, bx, by, bw, bh, bx / BLOOM_SCALE, by / BLOOM_SCALE, bw / BLOOM_SCALE, bh / BLOOM_SCALE)
    }

    ctx.globalCompositeOperation = 'source-over'
    ctx.globalAlpha = 0.36 * alpha
    ctx.drawImage(this.scratchCanvas, sx, sy, sw, sh, dx, dy, dw, dh)
    ctx.restore()
  }

  /**
   * Fills a Catmull-Rom variable-width ribbon at opaque alpha (`1.0`) so multi-chunk
   * along-curve gradients never double-blend at joints. Caller controls final compositing alpha.
   */
  private fillRibbonOpaque(
    ctx: CanvasRenderingContext2D,
    samples: readonly SplineSample[],
    widthMult: number,
    chisel: boolean,
    solidRgb: Rgb,
    lut: Uint8Array | null,
    whiteMix: number,
  ): void {
    const n = samples.length

    if (!lut || n <= 1) {
      const baseRgb = lut ? sampleLutRgb(lut, 0.5) : solidRgb
      const col = whiteMix > 0 ? mixToWhite(baseRgb, whiteMix) : baseRgb
      traceRibbonOutline(ctx, samples, widthMult, chisel)
      ctx.fillStyle = rgbCss(col)
      ctx.fill()
      return
    }

    ctx.save()
    traceRibbonOutline(ctx, samples, widthMult, chisel)
    ctx.clip()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'

    const stride = n > 140 ? 5 : n > 60 ? 3 : 2
    for (let i = 0; i < n - 1; i += stride) {
      const end = Math.min(n - 1, i + stride)
      const a = samples[i]!
      const b = samples[end]!

      let c0 = sampleLutRgb(lut, a.t)
      let c1 = sampleLutRgb(lut, b.t)
      if (whiteMix > 0) {
        c0 = mixToWhite(c0, whiteMix)
        c1 = mixToWhite(c1, whiteMix)
      }

      let maxR = a.r
      for (let k = i + 1; k <= end; k++) {
        if (samples[k]!.r > maxR) maxR = samples[k]!.r
      }

      const dx = b.x - a.x
      const dy = b.y - a.y
      const dist = Math.hypot(dx, dy)
      if (dist > 0.5) {
        const grad = ctx.createLinearGradient(a.x, a.y, b.x, b.y)
        grad.addColorStop(0, rgbCss(c0))
        grad.addColorStop(1, rgbCss(c1))
        ctx.strokeStyle = grad
      } else {
        ctx.strokeStyle = rgbCss(c0)
      }

      ctx.lineWidth = Math.max(2, maxR * widthMult * 2.6 + 2)
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      for (let k = i + 1; k <= end; k++) {
        const s = samples[k]!
        ctx.lineTo(s.x, s.y)
      }
      ctx.stroke()
    }

    ctx.restore()
  }

  private renderEphemeralEmbers(
    ctx: CanvasRenderingContext2D,
    samples: readonly SplineSample[],
    solidRgb: Rgb,
    lut: Uint8Array | null,
    alpha: number,
    bloomBoost: number,
    nowMs: number,
  ): void {
    const step = Math.max(6, Math.floor(samples.length / 18))
    const drift = bloomBoost * 28
    ctx.save()
    ctx.globalCompositeOperation = 'lighter'
    for (let i = 0; i < samples.length; i += step) {
      const s = samples[i]!
      const seed = Math.sin(i * 12.9898 + s.x * 0.05) * 43758.5453
      const frac = seed - Math.floor(seed)
      const jitterX = (frac - 0.5) * 18 * bloomBoost
      const riseY = -drift * (0.5 + frac * 0.9) + Math.sin(nowMs * 0.005 + i) * 2
      const baseRgb = lut ? sampleLutRgb(lut, s.t) : solidRgb
      const col = mixToWhite(baseRgb, 0.55)
      ctx.fillStyle = rgbCss(col)
      ctx.globalAlpha = alpha * Math.min(0.8, bloomBoost * 1.9)
      ctx.beginPath()
      ctx.arc(s.x + jitterX, s.y + riseY, Math.max(1.1, s.r * 0.34), 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()
  }

  private drawEraserRing(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
    ctx.save()
    ctx.globalCompositeOperation = 'source-over'
    ctx.fillStyle = 'rgba(255, 110, 145, 0.1)'
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fill()

    ctx.strokeStyle = 'rgba(255, 165, 195, 0.85)'
    ctx.lineWidth = 1.5
    ctx.setLineDash([4, 4])
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.stroke()
    ctx.restore()
  }

  private ensureStatic(): CanvasRenderingContext2D | null {
    if (!this.staticCanvas) {
      const c = document.createElement('canvas')
      c.width = Math.max(1, Math.round(this.viewW * this.dpr))
      c.height = Math.max(1, Math.round(this.viewH * this.dpr))
      const sCtx = c.getContext('2d', { alpha: true })
      if (!sCtx) return null
      this.staticCanvas = c
      this.staticCtx = sCtx
    }
    return this.staticCtx
  }

  private ensureScratch(): CanvasRenderingContext2D | null {
    if (!this.scratchCanvas) {
      const c = document.createElement('canvas')
      c.width = Math.max(1, Math.round(this.viewW * this.dpr))
      c.height = Math.max(1, Math.round(this.viewH * this.dpr))
      const sCtx = c.getContext('2d', { alpha: true })
      if (!sCtx) return null
      this.scratchCanvas = c
      this.scratchCtx = sCtx
    }
    return this.scratchCtx
  }

  private ensureBloom(): CanvasRenderingContext2D | null {
    if (!this.bloomCanvas) {
      const c = document.createElement('canvas')
      c.width = Math.max(1, Math.ceil(this.viewW * BLOOM_SCALE))
      c.height = Math.max(1, Math.ceil(this.viewH * BLOOM_SCALE))
      const bCtx = c.getContext('2d', { alpha: true })
      if (!bCtx) return null
      this.bloomCanvas = c
      this.bloomCtx = bCtx
    }
    return this.bloomCtx
  }

  dispose(): void {
    this.splineCache.clear()
    this.ghosts.length = 0
    for (const c of [this.staticCanvas, this.scratchCanvas, this.bloomCanvas]) {
      if (c) {
        c.width = 0
        c.height = 0
      }
    }
    this.staticCanvas = null
    this.staticCtx = null
    this.scratchCanvas = null
    this.scratchCtx = null
    this.bloomCanvas = null
    this.bloomCtx = null
  }
}
