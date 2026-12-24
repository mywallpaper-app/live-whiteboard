import type { Gradient } from '@mywallpaper/sdk'

export type BrushMode = 'neon' | 'ink' | 'highlighter'
export type ToolMode = BrushMode | 'eraser'

/** Normalized stroke control point: x, y in [0, 1], w = velocity/pressure width scale in [0.2, 1.8]. */
export interface StrokePoint {
  x: number
  y: number
  w: number
}

export interface Stroke {
  /** Unique globally-distinguishable key (`local:<n>` or `<peerId>:<strokeId>`). */
  id: string
  /** Numeric local/peer stroke sequence ID (used for room sync & undo). */
  numericId: number
  /** `'local'` or remote `peerId`. */
  owner: string
  mode: BrushMode
  /** Solid hex color (`#rrggbb`) used when `useGradient` is false (or fallback). */
  color: string
  /** Whether the stroke flows through the gradient LUT along its arc length. */
  useGradient: boolean
  /** Optional snapshot of gradient stops so persisted or custom strokes keep their look; undefined uses live inkGradient. */
  gradientStops?: ReadonlyArray<{ at: number; color: string }>
  /** Base brush size in CSS px (1..28). */
  size: number
  /** Creation timestamp (performance.now() ms) when ephemeral; null when persistent. */
  bornAt: number | null
  /** Ephemeral lifetime in ms (>0) or 0 when persistent. */
  ttlMs: number
  /** Control points in normalized [0..1] viewport coordinates. */
  points: StrokePoint[]
  /** True while the stroke is still actively being drawn. */
  live?: boolean
}

export interface BoardOptions {
  brushMode: BrushMode
  brushSize: number
  velocityTaper: number
  ephemeralSeconds: number
  glowIntensity: number
  inkGradient: Gradient
  canvasOpacity: number
  autoHideToolbar: boolean
  showPeerCursors: boolean
  opacity: number
}

export interface PersistedStroke {
  id: string
  n: number
  m: BrushMode
  c: string
  g: boolean
  s: number
  /** Compact encoded points string (same codec as room sync) for ultra-lean storage. */
  p: string
}

export interface PersistedBoard {
  v: 2
  nextId: number
  strokes: PersistedStroke[]
}

export const STORAGE_KEY = 'live-whiteboard-v2'
export const MAX_STROKES = 240
export const MAX_POINTS_PER_STROKE = 1400
export const DEFAULT_SOLID_COLOR = '#38f9d7'
