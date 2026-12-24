import type { Gradient } from '@mywallpaper/sdk'

export const GRADIENT_LUT_SIZE = 256

export const DEFAULT_INK_GRADIENT: Gradient = {
  kind: 'linear',
  angle: 90,
  stops: [
    { at: 0, color: '#38f9d7' },
    { at: 0.5, color: '#7b61ff' },
    { at: 1, color: '#ff4fd8' },
  ],
}

export interface Rgb {
  r: number
  g: number
  b: number
}

interface ParsedStop {
  at: number
  r: number
  g: number
  b: number
  a: number
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)

export function parseHexRgba(hex: string): [number, number, number, number] | null {
  const s = hex.trim()
  if (!s.startsWith('#')) return null
  const body = s.slice(1)
  if (body.length === 3) {
    const r = Number.parseInt(body[0]! + body[0]!, 16)
    const g = Number.parseInt(body[1]! + body[1]!, 16)
    const b = Number.parseInt(body[2]! + body[2]!, 16)
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null
    return [r / 255, g / 255, b / 255, 1]
  }
  if (body.length === 6) {
    const n = Number.parseInt(body, 16)
    if (!Number.isFinite(n)) return null
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1]
  }
  if (body.length === 8) {
    const n = Number.parseInt(body, 16)
    if (!Number.isFinite(n)) return null
    return [
      ((n >>> 24) & 255) / 255,
      ((n >>> 16) & 255) / 255,
      ((n >>> 8) & 255) / 255,
      (n & 255) / 255,
    ]
  }
  return null
}

export function normalizeHex6(input: unknown, fallback = '#38f9d7'): string {
  if (typeof input !== 'string') return fallback
  const rgba = parseHexRgba(input)
  if (!rgba) return fallback
  const r = Math.round(clamp(rgba[0], 0, 1) * 255).toString(16).padStart(2, '0')
  const g = Math.round(clamp(rgba[1], 0, 1) * 255).toString(16).padStart(2, '0')
  const b = Math.round(clamp(rgba[2], 0, 1) * 255).toString(16).padStart(2, '0')
  return `#${r}${g}${b}`
}

export function hexToRgb(hex: string, fallback: Rgb = { r: 56, g: 249, b: 215 }): Rgb {
  const rgba = parseHexRgba(hex)
  if (!rgba) return fallback
  return {
    r: Math.round(clamp(rgba[0], 0, 1) * 255),
    g: Math.round(clamp(rgba[1], 0, 1) * 255),
    b: Math.round(clamp(rgba[2], 0, 1) * 255),
  }
}

export function mixToWhite(rgb: Rgb, amount: number): Rgb {
  const k = clamp(amount, 0, 1)
  return {
    r: Math.round(rgb.r + (255 - rgb.r) * k),
    g: Math.round(rgb.g + (255 - rgb.g) * k),
    b: Math.round(rgb.b + (255 - rgb.b) * k),
  }
}

export function rgbCss(rgb: Rgb, alpha = 1): string {
  if (alpha >= 0.999) return `rgb(${rgb.r},${rgb.g},${rgb.b})`
  return `rgba(${rgb.r},${rgb.g},${rgb.b},${clamp(alpha, 0, 1).toFixed(3)})`
}

export function normalizeGradient(raw: unknown): Gradient {
  if (!raw || typeof raw !== 'object') return DEFAULT_INK_GRADIENT
  const g = raw as Record<string, unknown>
  const kind = g.kind === 'radial' ? 'radial' : 'linear'
  const angle = typeof g.angle === 'number' && Number.isFinite(g.angle) ? g.angle : 90
  const rawStops = Array.isArray(g.stops) ? g.stops : []
  const stops: Array<{ at: number; color: string }> = []
  for (const item of rawStops) {
    if (!item || typeof item !== 'object') continue
    const s = item as Record<string, unknown>
    const at = typeof s.at === 'number' && Number.isFinite(s.at) ? clamp(s.at, 0, 1) : null
    const color = typeof s.color === 'string' && parseHexRgba(s.color) !== null ? normalizeHex6(s.color) : null
    if (at !== null && color !== null) {
      stops.push({ at, color })
    }
  }
  if (stops.length < 2) return DEFAULT_INK_GRADIENT
  stops.sort((a, b) => a.at - b.at)
  return { kind, angle, stops }
}

export function rasterizeGradientLut(
  stopsInput: ReadonlyArray<{ at: number; color: string }>,
  out: Uint8Array,
): void {
  const parsed: ParsedStop[] = []
  for (const stop of stopsInput) {
    const rgba = parseHexRgba(stop.color)
    if (!rgba) continue
    parsed.push({ at: clamp(stop.at, 0, 1), r: rgba[0], g: rgba[1], b: rgba[2], a: rgba[3] })
  }
  if (parsed.length === 0) {
    parsed.push(
      { at: 0, r: 0.22, g: 0.98, b: 0.84, a: 1 },
      { at: 0.5, r: 0.48, g: 0.38, b: 1.0, a: 1 },
      { at: 1, r: 1.0, g: 0.31, b: 0.85, a: 1 },
    )
  } else if (parsed.length === 1) {
    const only = parsed[0]!
    parsed.push({ ...only, at: 1 })
  }
  parsed.sort((a, b) => a.at - b.at)

  const last = parsed.length - 1
  for (let i = 0; i < GRADIENT_LUT_SIZE; i++) {
    const t = i / (GRADIENT_LUT_SIZE - 1)
    let r: number
    let g: number
    let b: number
    let a: number

    if (t <= parsed[0]!.at) {
      const s = parsed[0]!
      r = s.r; g = s.g; b = s.b; a = s.a
    } else if (t >= parsed[last]!.at) {
      const s = parsed[last]!
      r = s.r; g = s.g; b = s.b; a = s.a
    } else {
      let k = 0
      while (k < last - 1 && parsed[k + 1]!.at < t) k++
      const s0 = parsed[k]!
      const s1 = parsed[k + 1]!
      const span = s1.at - s0.at
      const f = span > 1e-6 ? clamp((t - s0.at) / span, 0, 1) : 1
      r = s0.r + (s1.r - s0.r) * f
      g = s0.g + (s1.g - s0.g) * f
      b = s0.b + (s1.b - s0.b) * f
      a = s0.a + (s1.a - s0.a) * f
    }

    const o = i * 4
    out[o] = Math.round(clamp(r, 0, 1) * 255)
    out[o + 1] = Math.round(clamp(g, 0, 1) * 255)
    out[o + 2] = Math.round(clamp(b, 0, 1) * 255)
    out[o + 3] = Math.round(clamp(a, 0, 1) * 255)
  }
}

export function sampleLutRgb(lut: Uint8Array, t: number): Rgb {
  const idx = Math.round(clamp(t, 0, 1) * (GRADIENT_LUT_SIZE - 1)) * 4
  return {
    r: lut[idx]!,
    g: lut[idx + 1]!,
    b: lut[idx + 2]!,
  }
}

export function sampleLutHex(lut: Uint8Array, t: number): string {
  const { r, g, b } = sampleLutRgb(lut, t)
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`
}

export function gradientToCss(gradient: Gradient): string {
  const stops = gradient.stops.map((s) => `${s.color} ${Math.round(clamp(s.at, 0, 1) * 100)}%`).join(', ')
  if (gradient.kind === 'radial') {
    return `radial-gradient(circle, ${stops})`
  }
  return `linear-gradient(${Math.round(gradient.angle)}deg, ${stops})`
}
