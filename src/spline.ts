import type { BrushMode, Stroke, StrokePoint } from './types.ts'

export interface SplineSample {
  x: number
  y: number
  /** Effective half-width in CSS px before brush-specific multiplier. */
  r: number
  /** Unit tangent along curve. */
  tx: number
  ty: number
  /** Unit normal perpendicular to tangent. */
  nx: number
  ny: number
  /** Normalized cumulative arc length in [0, 1]. */
  t: number
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)
const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v)

/** 64-char URL-safe alphabet for compact 5-char-per-point encoding (12b x, 12b y, 6b width = 30 bits). */
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const B64_INV = new Int8Array(128).fill(-1)
for (let i = 0; i < B64.length; i++) {
  B64_INV[B64.charCodeAt(i)] = i
}

/** Max points fitting inside a 240-byte `shortText` room pulse field (`48 * 5 = 240`). */
export const ROOM_CHUNK_MAX_POINTS = 48

export function encodePoints(points: readonly StrokePoint[]): string {
  let out = ''
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!
    const qx = Math.round(clamp01(pt.x) * 4095)
    const qy = Math.round(clamp01(pt.y) * 4095)
    const qw = Math.round(clamp((pt.w - 0.2) / 1.6, 0, 1) * 63)
    // Pack into 5 x 6-bit symbols: [qx_hi6][qx_lo6][qy_hi6][qy_lo6][qw_6]
    out +=
      B64[(qx >> 6) & 63]! +
      B64[qx & 63]! +
      B64[(qy >> 6) & 63]! +
      B64[qy & 63]! +
      B64[qw & 63]!
  }
  return out
}

export function decodePoints(encoded: string): StrokePoint[] {
  const count = Math.floor(encoded.length / 5)
  const pts: StrokePoint[] = []
  for (let i = 0; i < count; i++) {
    const o = i * 5
    const c0 = encoded.charCodeAt(o)
    const c1 = encoded.charCodeAt(o + 1)
    const c2 = encoded.charCodeAt(o + 2)
    const c3 = encoded.charCodeAt(o + 3)
    const c4 = encoded.charCodeAt(o + 4)
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128 || c4 >= 128) continue
    const v0 = B64_INV[c0]!
    const v1 = B64_INV[c1]!
    const v2 = B64_INV[c2]!
    const v3 = B64_INV[c3]!
    const v4 = B64_INV[c4]!
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0 || v4 < 0) continue
    const qx = (v0 << 6) | v1
    const qy = (v2 << 6) | v3
    const qw = v4
    pts.push({
      x: qx / 4095,
      y: qy / 4095,
      w: 0.2 + (qw / 63) * 1.6,
    })
  }
  return pts
}

/** Computes responsive velocity + pressure width scale in [0.24, 1.55]. */
export function computeWidthScale(
  speedPxPerSec: number,
  velocityTaper: number,
  pressure: number,
  hasPenPressure: boolean,
): number {
  const taper = clamp01(velocityTaper)
  if (hasPenPressure && pressure > 0.02) {
    const pFactor = 0.35 + clamp(pressure, 0.05, 1) * 1.15
    const speedNorm = clamp01((speedPxPerSec - 90) / 1450)
    const vFactor = 1.0 + taper * (0.28 - speedNorm * 0.62)
    return clamp(pFactor * vFactor, 0.24, 1.55)
  }
  // Natural calligraphic speed curve: slow = rich thick ink, fast flick = crisp tapered hairline
  const speedNorm = clamp01((speedPxPerSec - 65) / 1280)
  const slowBoost = (1 - speedNorm) * (1 - speedNorm) * 0.34 * taper
  const fastThin = Math.pow(speedNorm, 0.78) * 0.72 * taper
  return clamp(1.0 + slowBoost - fastThin, 0.24, 1.48)
}

/** Applies a smooth, delicate taper on stroke entry and flicked exit when the stroke finishes. */
export function applyEndTapers(points: StrokePoint[], taperStrength: number): void {
  const n = points.length
  if (n < 3 || taperStrength <= 0.01) return
  const headCount = Math.min(4, Math.floor(n * 0.25))
  const tailCount = Math.min(5, Math.floor(n * 0.3))
  const minEnd = 1 - clamp01(taperStrength) * 0.62

  for (let i = 0; i < headCount; i++) {
    const f = (i + 0.35) / headCount
    const scale = minEnd + (1 - minEnd) * Math.sin(f * Math.PI * 0.5)
    points[i]!.w = clamp(points[i]!.w * scale, 0.22, 1.55)
  }
  for (let i = 0; i < tailCount; i++) {
    const idx = n - 1 - i
    const f = (i + 0.25) / tailCount
    const scale = minEnd + (1 - minEnd) * Math.sin(f * Math.PI * 0.5)
    points[idx]!.w = clamp(points[idx]!.w * scale, 0.22, 1.55)
  }
}

/** Centripetal Catmull-Rom interpolation (alpha = 0.5 avoids cusps & overshoot loops). */
function evalCentripetalCR(
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  p3x: number,
  p3y: number,
  u: number,
): [number, number] {
  const d01 = Math.max(1e-3, Math.pow(Math.hypot(p1x - p0x, p1y - p0y), 0.5))
  const d12 = Math.max(1e-3, Math.pow(Math.hypot(p2x - p1x, p2y - p1y), 0.5))
  const d23 = Math.max(1e-3, Math.pow(Math.hypot(p3x - p2x, p3y - p2y), 0.5))

  const t0 = 0
  const t1 = t0 + d01
  const t2 = t1 + d12
  const t3 = t2 + d23
  const t = t1 + u * (t2 - t1)

  const a1x = ((t1 - t) / (t1 - t0)) * p0x + ((t - t0) / (t1 - t0)) * p1x
  const a1y = ((t1 - t) / (t1 - t0)) * p0y + ((t - t0) / (t1 - t0)) * p1y
  const a2x = ((t2 - t) / (t2 - t1)) * p1x + ((t - t1) / (t2 - t1)) * p2x
  const a2y = ((t2 - t) / (t2 - t1)) * p1y + ((t - t1) / (t2 - t1)) * p2y
  const a3x = ((t3 - t) / (t3 - t2)) * p2x + ((t - t2) / (t3 - t2)) * p3x
  const a3y = ((t3 - t) / (t3 - t2)) * p2y + ((t - t2) / (t3 - t2)) * p3y

  const b1x = ((t2 - t) / (t2 - t0)) * a1x + ((t - t0) / (t2 - t0)) * a2x
  const b1y = ((t2 - t) / (t2 - t0)) * a1y + ((t - t0) / (t2 - t0)) * a2y
  const b2x = ((t3 - t) / (t3 - t1)) * a2x + ((t - t1) / (t3 - t1)) * a3x
  const b2y = ((t3 - t) / (t3 - t1)) * a2y + ((t - t1) / (t3 - t1)) * a3y

  const cx = ((t2 - t) / (t2 - t1)) * b1x + ((t - t1) / (t2 - t1)) * b2x
  const cy = ((t2 - t) / (t2 - t1)) * b1y + ((t - t1) / (t2 - t1)) * b2y
  return [cx, cy]
}

const NIB_ANGLE_RAD = (38 * Math.PI) / 180
const NIB_AXIS_X = Math.cos(NIB_ANGLE_RAD)
const NIB_AXIS_Y = Math.sin(NIB_ANGLE_RAD)

/**
 * Evaluates a stroke into dense screen-space spline samples with smooth normals,
 * brush-mode-aware effective radii, and normalized cumulative arc length `t`.
 */
export function evaluateSpline(
  points: readonly StrokePoint[],
  baseSizePx: number,
  mode: BrushMode,
  viewW: number,
  viewH: number,
): SplineSample[] {
  const n = points.length
  if (n === 0) return []

  const baseHalf = Math.max(0.65, baseSizePx * 0.5)

  if (n === 1) {
    const p = points[0]!
    return [
      {
        x: p.x * viewW,
        y: p.y * viewH,
        r: Math.max(0.8, baseHalf * p.w),
        tx: 1,
        ty: 0,
        nx: 0,
        ny: 1,
        t: 0,
      },
    ]
  }

  // Convert normalized points to screen space once
  const sx = new Float64Array(n)
  const sy = new Float64Array(n)
  const sw = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const p = points[i]!
    sx[i] = p.x * viewW
    sy[i] = p.y * viewH
    sw[i] = p.w
  }

  const rawX: number[] = []
  const rawY: number[] = []
  const rawW: number[] = []

  if (n === 2) {
    const dist = Math.hypot(sx[1]! - sx[0]!, sy[1]! - sy[0]!)
    const steps = clamp(Math.ceil(dist / 5), 2, 16)
    for (let s = 0; s <= steps; s++) {
      const u = s / steps
      rawX.push(sx[0]! + (sx[1]! - sx[0]!) * u)
      rawY.push(sy[0]! + (sy[1]! - sy[0]!) * u)
      rawW.push(sw[0]! + (sw[1]! - sw[0]!) * u)
    }
  } else {
    for (let i = 0; i < n - 1; i++) {
      const p1x = sx[i]!
      const p1y = sy[i]!
      const p2x = sx[i + 1]!
      const p2y = sy[i + 1]!
      const p0x = i > 0 ? sx[i - 1]! : p1x + (p1x - p2x)
      const p0y = i > 0 ? sy[i - 1]! : p1y + (p1y - p2y)
      const p3x = i + 2 < n ? sx[i + 2]! : p2x + (p2x - p1x)
      const p3y = i + 2 < n ? sy[i + 2]! : p2y + (p2y - p1y)

      const segLen = Math.hypot(p2x - p1x, p2y - p1y)
      const steps = clamp(Math.ceil(segLen / 4.5), 2, 14)
      const w1 = sw[i]!
      const w2 = sw[i + 1]!

      const startStep = i === 0 ? 0 : 1
      for (let s = startStep; s <= steps; s++) {
        const u = s / steps
        const [cx, cy] = evalCentripetalCR(p0x, p0y, p1x, p1y, p2x, p2y, p3x, p3y, u)
        // Smoothstep width interpolation prevents pinched width transitions
        const wu = u * u * (3 - 2 * u)
        rawX.push(cx)
        rawY.push(cy)
        rawW.push(w1 + (w2 - w1) * wu)
      }
    }
  }

  const m = rawX.length
  const samples: SplineSample[] = new Array(m)
  let accumLen = 0
  const cumLen = new Float64Array(m)

  for (let i = 1; i < m; i++) {
    accumLen += Math.hypot(rawX[i]! - rawX[i - 1]!, rawY[i]! - rawY[i - 1]!)
    cumLen[i] = accumLen
  }
  const invLen = accumLen > 1e-4 ? 1 / accumLen : 0

  let lastTx = 1
  let lastTy = 0
  for (let i = 0; i < m; i++) {
    const i0 = Math.max(0, i - 1)
    const i1 = Math.min(m - 1, i + 1)
    const dx = rawX[i1]! - rawX[i0]!
    const dy = rawY[i1]! - rawY[i0]!
    const len = Math.hypot(dx, dy)
    if (len > 1e-4) {
      lastTx = dx / len
      lastTy = dy / len
    }
    const nx = -lastTy
    const ny = lastTx

    let r = baseHalf * rawW[i]!
    if (mode === 'ink') {
      // Subtle 38 deg fountain-pen nib anisotropy: swells gracefully on cross-strokes, refines on upstrokes
      const nibAlign = Math.abs(nx * NIB_AXIS_X + ny * NIB_AXIS_Y)
      r *= 0.62 + 0.48 * nibAlign
    } else if (mode === 'highlighter') {
      // Broad marker ribbon with gentle velocity responsiveness
      r = baseHalf * (1.85 + (rawW[i]! - 1) * 0.22)
    }

    samples[i] = {
      x: rawX[i]!,
      y: rawY[i]!,
      r: Math.max(0.55, r),
      tx: lastTx,
      ty: lastTy,
      nx,
      ny,
      t: cumLen[i]! * invLen,
    }
  }

  return samples
}

const CHISEL_ANGLE_RAD = (-26 * Math.PI) / 180
const CHISEL_X = Math.cos(CHISEL_ANGLE_RAD)
const CHISEL_Y = Math.sin(CHISEL_ANGLE_RAD)

/**
 * Traces a single unified closed variable-width outline path for the entire spline.
 * Using ONE filled path guarantees zero alpha overlap artifacts (critical for Highlighter)
 * and silky continuous edges for Neon and Calligraphy Ink.
 */
export function traceRibbonOutline(
  ctx: CanvasRenderingContext2D,
  samples: readonly SplineSample[],
  widthMult: number,
  chisel: boolean,
): void {
  const n = samples.length
  if (n === 0) return

  if (n === 1) {
    const s = samples[0]!
    const rad = Math.max(0.55, s.r * widthMult)
    ctx.beginPath()
    if (chisel) {
      const cx = CHISEL_X * rad
      const cy = CHISEL_Y * rad
      const perpX = -CHISEL_Y * rad * 0.28
      const perpY = CHISEL_X * rad * 0.28
      ctx.moveTo(s.x - cx - perpX, s.y - cy - perpY)
      ctx.lineTo(s.x + cx - perpX, s.y + cy - perpY)
      ctx.lineTo(s.x + cx + perpX, s.y + cy + perpY)
      ctx.lineTo(s.x - cx + perpX, s.y - cy + perpY)
      ctx.closePath()
    } else {
      ctx.arc(s.x, s.y, rad, 0, Math.PI * 2)
    }
    return
  }

  ctx.beginPath()

  if (chisel) {
    // Twist-proof Copic chisel marker ribbon: continuous normal orientation + chisel-angle width modulation + crisp flat ends
    const widthAt = (s: SplineSample): number => {
      const align = Math.abs(s.nx * CHISEL_X + s.ny * CHISEL_Y)
      return Math.max(1.4, s.r * widthMult * (0.48 + 0.56 * align))
    }
    const first = samples[0]!
    const r0 = widthAt(first)
    ctx.moveTo(first.x + first.nx * r0, first.y + first.ny * r0)
    for (let i = 1; i < n; i++) {
      const s = samples[i]!
      const r = widthAt(s)
      ctx.lineTo(s.x + s.nx * r, s.y + s.ny * r)
    }
    for (let i = n - 1; i >= 0; i--) {
      const s = samples[i]!
      const r = widthAt(s)
      ctx.lineTo(s.x - s.nx * r, s.y - s.ny * r)
    }
    ctx.closePath()
    return
  }

  const first = samples[0]!
  const last = samples[n - 1]!
  const r0 = Math.max(0.55, first.r * widthMult)
  const rEnd = Math.max(0.55, last.r * widthMult)

  // Left edge forward
  ctx.moveTo(first.x + first.nx * r0, first.y + first.ny * r0)
  for (let i = 1; i < n; i++) {
    const s = samples[i]!
    const r = Math.max(0.55, s.r * widthMult)
    ctx.lineTo(s.x + s.nx * r, s.y + s.ny * r)
  }

  // Smooth semicircular end cap
  const endAngle = Math.atan2(last.ny, last.nx)
  ctx.arc(last.x, last.y, rEnd, endAngle, endAngle + Math.PI, true)

  // Right edge backward
  for (let i = n - 2; i >= 0; i--) {
    const s = samples[i]!
    const r = Math.max(0.55, s.r * widthMult)
    ctx.lineTo(s.x - s.nx * r, s.y - s.ny * r)
  }

  // Smooth semicircular start cap
  const startAngle = Math.atan2(-first.ny, -first.nx)
  ctx.arc(first.x, first.y, r0, startAngle, startAngle + Math.PI, true)
  ctx.closePath()
}

/** Distance from point (px, py) to line segment (ax, ay)-(bx, by). */
function distToSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax
  const vy = by - ay
  const lenSq = vx * vx + vy * vy
  if (lenSq < 1e-6) {
    const dx = px - ax
    const dy = py - ay
    return dx * dx + dy * dy
  }
  const t = clamp01(((px - ax) * vx + (py - ay) * vy) / lenSq)
  const cx = ax + vx * t
  const cy = ay + vy * t
  const dx = px - cx
  const dy = py - cy
  return dx * dx + dy * dy
}

/** Fast hit-test for the vector stroke eraser in CSS pixels. */
export function hitTestStroke(
  stroke: Stroke,
  px: number,
  py: number,
  eraserRadiusPx: number,
  viewW: number,
  viewH: number,
): boolean {
  const pts = stroke.points
  if (pts.length === 0) return false
  const hitR = eraserRadiusPx + stroke.size * (stroke.mode === 'highlighter' ? 0.95 : 0.65)
  const hitRSq = hitR * hitR

  if (pts.length === 1) {
    const dx = pts[0]!.x * viewW - px
    const dy = pts[0]!.y * viewH - py
    return dx * dx + dy * dy <= hitRSq
  }

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!
    const b = pts[i + 1]!
    if (distToSegmentSq(px, py, a.x * viewW, a.y * viewH, b.x * viewW, b.y * viewH) <= hitRSq) {
      return true
    }
  }
  return false
}
