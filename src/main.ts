import { connect, type RawJson, type Rect, type RoomPeerInfo, type SettingsOf } from '@mywallpaper/sdk'
import definition from '../addon.ts'
import { normalizeGradient, normalizeHex6 } from './gradient.ts'
import { UI_TEXTS } from './i18n.ts'
import { PeerPresenceOverlay } from './presence.ts'
import { WhiteboardRenderer } from './renderer.ts'
import {
  ROOM_CHUNK_MAX_POINTS,
  applyEndTapers,
  computeWidthScale,
  decodePoints,
  encodePoints,
  hitTestStroke,
} from './spline.ts'
import {
  DEFAULT_SOLID_COLOR,
  MAX_POINTS_PER_STROKE,
  MAX_STROKES,
  STORAGE_KEY,
  type BoardOptions,
  type BrushMode,
  type PersistedBoard,
  type Stroke,
  type StrokePoint,
  type ToolMode,
} from './types.ts'
import { StudioDockUi, type StudioDockState } from './ui.ts'

type Settings = SettingsOf<typeof definition>

const BRUSH_MODES: readonly BrushMode[] = ['neon', 'ink', 'highlighter']
const TOOL_MODES: readonly ToolMode[] = ['neon', 'ink', 'highlighter', 'eraser']

const ROOM_CURSOR_INTERVAL_MS = 50 // <= 20 Hz state channel
const ROOM_STROKE_INTERVAL_MS = 210 // <= 5 Hz pulse channel
const ROOM_ACTION_INTERVAL_MS = 340 // <= 3 Hz pulse channel

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v)
const num = (v: unknown, fallback: number, lo: number, hi: number): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  return v < lo ? lo : v > hi ? hi : v
}
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback)
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback

function optionsOf(settings: Partial<Settings> | undefined): BoardOptions {
  const s = settings ?? {}
  return {
    brushMode: oneOf(s.brushMode, BRUSH_MODES, 'neon'),
    brushSize: Math.round(num(s.brushSize, 5, 1, 28)),
    velocityTaper: num(s.velocityTaper, 0.55, 0, 1),
    ephemeralSeconds: Math.round(num(s.ephemeralSeconds, 0, 0, 60)),
    glowIntensity: num(s.glowIntensity, 0.85, 0, 1.5),
    inkGradient: normalizeGradient(s.inkGradient),
    canvasOpacity: num(s.canvasOpacity, 0, 0, 0.9),
    autoHideToolbar: bool(s.autoHideToolbar, true),
    showPeerCursors: bool(s.showPeerCursors, true),
    opacity: num(s.opacity, 1.0, 0.15, 1.0),
  }
}

const mw = await connect(definition)

const canvas = document.createElement('canvas')
canvas.className = 'wb-canvas wb-draw-active'
document.body.appendChild(canvas)

let options = optionsOf(mw.settings)
let strings = mw.texts(UI_TEXTS)
let disposed = false

// Interactive Studio State
let drawMode = true
let activeTool: ToolMode = options.brushMode
let solidColor = DEFAULT_SOLID_COLOR
let useGradient = true
let activeBrushSize = options.brushSize

// Stroke History & Live Buffers
let nextLocalStrokeId = 1
const strokes: Stroke[] = []
const undoStack: Array<
  | { kind: 'add'; stroke: Stroke }
  | { kind: 'erase'; stroke: Stroke; index: number }
  | { kind: 'clear'; snapshot: Stroke[] }
> = []
const redoStack: Array<
  | { kind: 'add'; stroke: Stroke }
  | { kind: 'erase'; stroke: Stroke; index: number }
  | { kind: 'clear'; snapshot: Stroke[] }
> = []

let activeStroke: Stroke | null = null
let activePointerId: number | null = null
let lastRawX = 0
let lastRawY = 0
let lastRawTime = 0
let smoothX = 0
let smoothY = 0
let smoothSpeed = 0

// Remote live strokes (stitched from 20 Hz `cursor` + upgraded by `stroke` pulse chunks)
const remoteLiveStrokes = new Map<string, Stroke>()
const remoteStrokeChunks = new Map<
  string,
  {
    owner: string
    createdAt: number
    stroke: Stroke
    chunksBySeq: Map<number, ReturnType<typeof decodePoints>>
  }
>()
const REMOTE_CHUNKS_MAX_PER_PEER = 8
const REMOTE_CHUNKS_TTL_MS = 15_000
const remotePeerLastPos = new Map<string, { x: number; y: number; at: number; speed: number }>()

function isKnownRoomPeer(peerId: string): boolean {
  return mw.room.peers.some((p) => p.id === peerId)
}

function pruneStaleRemoteChunks(nowMs: number): void {
  for (const [key, entry] of remoteStrokeChunks) {
    if (nowMs - entry.createdAt > REMOTE_CHUNKS_TTL_MS) {
      remoteStrokeChunks.delete(key)
    }
  }
}

// Outbound Room Queues (respecting channel rate limits cleanly)
interface QueuedStrokePulse {
  strokeId: number
  seq: number
  done: boolean
  mode: BrushMode
  color: string
  size: number
  gradient: boolean
  ephemeral: number
  pts: string
}
const strokePulseQueue: QueuedStrokePulse[] = []
let strokePulseTimer: number | null = null
let lastStrokePulseAt = 0
let lastActionPulseAt = 0

let lastCursorSentAt = 0
let cursorTimer: number | null = null
let pendingCursor: {
  x: number
  y: number
  down: boolean
  mode: ToolMode
  color: string
  size: number
  gradient: boolean
  strokeId: number
} | null = null

// Storage Persistence & CatchRegions
let saveTimer: number | null = null
let lastCatchSig = ''
let lastCatchAt = 0

const peerInterp = mw.room.interpolate({ smoothing: 20, staleMs: 3600, fadeMs: 320 })
const renderer = new WhiteboardRenderer(canvas, options)
const presence = new PeerPresenceOverlay(document.body, peerInterp, options.showPeerCursors)
presence.setOpacity(options.opacity)

function dockState(): StudioDockState {
  return {
    drawMode,
    tool: activeTool,
    solidColor,
    useGradient,
    brushSize: activeBrushSize,
    ephemeralSeconds: options.ephemeralSeconds,
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
    canClear: strokes.length > 0,
    inkGradient: options.inkGradient,
    autoHide: options.autoHideToolbar,
    opacity: options.opacity,
  }
}

const ui = new StudioDockUi(dockState(), strings, {
  onToggleDraw: () => setDrawMode(!drawMode),
  onSelectTool: (tool) => {
    activeTool = tool
    if (!drawMode) drawMode = true
    updateCanvasClasses()
    ui.sync(dockState())
    syncCatchRegions(performance.now(), true)
    if (tool !== 'eraser') {
      renderer.setEraserCursor(0, 0, 16, false)
    }
  },
  onSelectSolidColor: (hex) => {
    solidColor = normalizeHex6(hex, DEFAULT_SOLID_COLOR)
    useGradient = false
    if (activeTool === 'eraser') activeTool = options.brushMode
    if (!drawMode) drawMode = true
    updateCanvasClasses()
    ui.sync(dockState())
    syncCatchRegions(performance.now(), true)
  },
  onToggleGradientInk: () => {
    useGradient = !useGradient
    if (activeTool === 'eraser') activeTool = options.brushMode
    if (!drawMode) drawMode = true
    updateCanvasClasses()
    ui.sync(dockState())
    syncCatchRegions(performance.now(), true)
  },
  onChangeSize: (size) => {
    activeBrushSize = Math.max(1, Math.min(28, Math.round(size)))
    ui.sync(dockState())
  },
  onUndo: () => performUndo(),
  onRedo: () => performRedo(),
  onClear: () => performClear(true),
  onLayoutChanged: () => syncCatchRegions(performance.now(), true),
})

function updateCanvasClasses(): void {
  canvas.classList.toggle('wb-locked', !drawMode)
  canvas.classList.toggle('wb-draw-active', drawMode && activeTool !== 'eraser')
  canvas.classList.toggle('wb-eraser-active', drawMode && activeTool === 'eraser')
}

function setDrawMode(next: boolean): void {
  drawMode = next
  if (!drawMode) {
    finishLocalStroke()
    renderer.setEraserCursor(0, 0, 16, false)
    ui.setColorPopOpen(false)
  }
  updateCanvasClasses()
  ui.sync(dockState())
  syncCatchRegions(performance.now(), true)
  mw.redraw()
}

// ===== Storage Persistence (when ephemeralSeconds === 0) =====
function scheduleSave(immediate = false): void {
  if (disposed) return
  if (immediate) {
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer)
      saveTimer = null
    }
    void persistNow()
    return
  }
  if (saveTimer !== null) return
  saveTimer = window.setTimeout(() => {
    saveTimer = null
    void persistNow()
  }, 900)
}

async function persistNow(): Promise<void> {
  if (disposed) return
  try {
    const persistent = strokes.filter((s) => s.ttlMs === 0).slice(-MAX_STROKES)
    const payload: PersistedBoard = {
      v: 2,
      nextId: nextLocalStrokeId,
      strokes: persistent.map((s) => ({
        id: s.id,
        n: s.numericId,
        m: s.mode,
        c: s.color,
        g: s.useGradient,
        s: s.size,
        p: encodePoints(s.points),
      })),
    }
    await mw.storage.set(STORAGE_KEY, payload as unknown as RawJson)
  } catch {
    // Gracefully ignore in read-only live previews
  }
}

async function hydrateFromStorage(): Promise<void> {
  try {
    const raw = await mw.storage.get(STORAGE_KEY)
    if (disposed || !raw || typeof raw !== 'object') return
    const data = raw as Partial<PersistedBoard>
    if (data.v !== 2 || !Array.isArray(data.strokes)) return
    if (typeof data.nextId === 'number' && Number.isFinite(data.nextId) && data.nextId > nextLocalStrokeId) {
      nextLocalStrokeId = Math.floor(data.nextId)
    }
    for (const item of data.strokes.slice(-MAX_STROKES)) {
      if (!item || typeof item !== 'object') continue
      const pts = typeof item.p === 'string' ? decodePoints(item.p) : []
      if (pts.length === 0) continue
      const mode = oneOf(item.m, BRUSH_MODES, 'neon')
      strokes.push({
        id: typeof item.id === 'string' && item.id ? item.id : `local:${nextLocalStrokeId++}`,
        numericId: typeof item.n === 'number' && Number.isFinite(item.n) ? item.n : nextLocalStrokeId++,
        owner: 'local',
        mode,
        color: normalizeHex6(item.c, DEFAULT_SOLID_COLOR),
        useGradient: Boolean(item.g),
        size: Math.round(num(item.s, 5, 1, 28)),
        bornAt: null,
        ttlMs: 0,
        points: pts,
      })
    }
    renderer.markDirty(true)
    ui.sync(dockState())
    mw.redraw()
  } catch {
    // Clean empty canvas on first launch
  }
}

// ===== Smart Click-Through CatchRegions =====
function syncCatchRegions(nowMs: number, force = false): void {
  if (disposed) return
  if (!force && nowMs - lastCatchAt < 90) return
  lastCatchAt = nowMs

  const rects: Rect[] = drawMode
    ? [{ x: 0, y: 0, w: Math.max(1, window.innerWidth), h: Math.max(1, window.innerHeight) }]
    : ui.getCatchRects()

  const sig = rects.map((r) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}`).join(';')
  if (sig === lastCatchSig) return
  lastCatchSig = sig

  try {
    mw.catchRegions(rects)
  } catch {
    // Ignored outside foreground overlay contexts
  }
}

// ===== Outbound mw.room E2EE Sync =====
function flushCursor(now = performance.now()): void {
  if (!pendingCursor) return
  if (!mw.room.active || mw.room.paused) {
    pendingCursor = null
    if (cursorTimer !== null) {
      window.clearTimeout(cursorTimer)
      cursorTimer = null
    }
    return
  }
  const wait = ROOM_CURSOR_INTERVAL_MS - (now - lastCursorSentAt)
  if (wait > 0) {
    if (cursorTimer === null) {
      cursorTimer = window.setTimeout(() => {
        cursorTimer = null
        flushCursor(performance.now())
      }, Math.ceil(wait))
    }
    return
  }
  const pkt = pendingCursor
  pendingCursor = null
  lastCursorSentAt = now
  mw.room.setState('cursor', pkt)
}

function publishCursor(nx: number, ny: number, isDown: boolean, strokeId: number): void {
  if (!mw.room.active || mw.room.paused) return
  pendingCursor = {
    x: clamp01(nx),
    y: clamp01(ny),
    down: isDown,
    mode: activeTool,
    color: solidColor,
    size: activeBrushSize,
    gradient: useGradient,
    strokeId,
  }
  flushCursor(performance.now())
}

function flushStrokePulses(): void {
  if (strokePulseQueue.length === 0) return
  if (!mw.room.active || mw.room.paused) {
    strokePulseQueue.length = 0
    return
  }
  const now = performance.now()
  const wait = ROOM_STROKE_INTERVAL_MS - (now - lastStrokePulseAt)
  if (wait > 0) {
    if (strokePulseTimer === null) {
      strokePulseTimer = window.setTimeout(() => {
        strokePulseTimer = null
        flushStrokePulses()
      }, Math.ceil(wait))
    }
    return
  }
  const item = strokePulseQueue.shift()!
  lastStrokePulseAt = now
  mw.room.pulse('stroke', {
    strokeId: item.strokeId,
    seq: item.seq,
    done: item.done,
    mode: item.mode,
    color: item.color,
    size: item.size,
    gradient: item.gradient,
    ephemeral: item.ephemeral,
    p1: item.pts.slice(0, 64),
    p2: item.pts.slice(64, 128),
    p3: item.pts.slice(128, 192),
    p4: item.pts.slice(192, 256),
  })
  if (strokePulseQueue.length > 0 && strokePulseTimer === null) {
    strokePulseTimer = window.setTimeout(() => {
      strokePulseTimer = null
      flushStrokePulses()
    }, ROOM_STROKE_INTERVAL_MS)
  }
}

function broadcastCompletedStroke(stroke: Stroke): void {
  if (!mw.room.active || mw.room.paused) return
  const pts = stroke.points
  if (pts.length === 0) return

  // Downsample ultra-long strokes lightly if needed so sync stays snappy
  const maxSyncPts = ROOM_CHUNK_MAX_POINTS * 6
  const syncPts: StrokePoint[] =
    pts.length <= maxSyncPts
      ? pts
      : pts.filter((_, idx) => idx === 0 || idx === pts.length - 1 || idx % Math.ceil(pts.length / maxSyncPts) === 0)

  const ephemeralSec = stroke.ttlMs > 0 ? Math.round(stroke.ttlMs / 1000) : 0
  const totalChunks = Math.ceil(syncPts.length / ROOM_CHUNK_MAX_POINTS)
  for (let c = 0; c < totalChunks; c++) {
    const slice = syncPts.slice(c * ROOM_CHUNK_MAX_POINTS, (c + 1) * ROOM_CHUNK_MAX_POINTS)
    strokePulseQueue.push({
      strokeId: stroke.numericId,
      seq: c,
      done: c === totalChunks - 1,
      mode: stroke.mode,
      color: stroke.color,
      size: stroke.size,
      gradient: stroke.useGradient,
      ephemeral: ephemeralSec,
      pts: encodePoints(slice),
    })
  }
  flushStrokePulses()
}

function broadcastAction(kind: 'undo' | 'erase' | 'clear', strokeId = 0): void {
  if (!mw.room.active || mw.room.paused) return
  const now = performance.now()
  if (now - lastActionPulseAt < ROOM_ACTION_INTERVAL_MS && kind !== 'clear') return
  lastActionPulseAt = now
  mw.room.pulse('action', { kind, strokeId })
}

// ===== Undo / Redo / Clear / Vector Eraser =====
function pushUndo(entry: (typeof undoStack)[number]): void {
  undoStack.push(entry)
  if (undoStack.length > 80) undoStack.shift()
  redoStack.length = 0
}

function performUndo(): void {
  const op = undoStack.pop()
  if (!op) return
  if (op.kind === 'add') {
    const idx = strokes.findIndex((s) => s.id === op.stroke.id)
    if (idx !== -1) {
      const [removed] = strokes.splice(idx, 1)
      if (removed) renderer.addDissolveGhost(removed, performance.now())
      renderer.invalidateStroke(op.stroke.id)
    }
    broadcastAction('undo', op.stroke.numericId)
  } else if (op.kind === 'erase') {
    const insertAt = Math.min(op.index, strokes.length)
    strokes.splice(insertAt, 0, op.stroke)
    renderer.markDirty(true)
    broadcastCompletedStroke(op.stroke)
  } else if (op.kind === 'clear') {
    strokes.push(...op.snapshot)
    renderer.markDirty(true)
  }
  redoStack.push(op)
  ui.sync(dockState())
  scheduleSave()
  mw.redraw()
}

function performRedo(): void {
  const op = redoStack.pop()
  if (!op) return
  if (op.kind === 'add') {
    strokes.push(op.stroke)
    renderer.markDirty(true)
    broadcastCompletedStroke(op.stroke)
  } else if (op.kind === 'erase') {
    const idx = strokes.findIndex((s) => s.id === op.stroke.id)
    if (idx !== -1) {
      const [removed] = strokes.splice(idx, 1)
      if (removed) renderer.addDissolveGhost(removed, performance.now())
      renderer.invalidateStroke(op.stroke.id)
      broadcastAction('erase', op.stroke.numericId)
    }
  } else if (op.kind === 'clear') {
    strokes.length = 0
    renderer.clearCache()
    broadcastAction('clear', 0)
  }
  undoStack.push(op)
  ui.sync(dockState())
  scheduleSave()
  mw.redraw()
}

function performClear(broadcast: boolean): void {
  if (strokes.length === 0 && !activeStroke) return
  if (strokes.length > 0) {
    const now = performance.now()
    for (let i = Math.max(0, strokes.length - 12); i < strokes.length; i++) {
      renderer.addDissolveGhost(strokes[i]!, now)
    }
    pushUndo({ kind: 'clear', snapshot: [...strokes] })
    strokes.length = 0
  }
  activeStroke = null
  renderer.clearCache()
  if (broadcast) broadcastAction('clear', 0)
  ui.sync(dockState())
  scheduleSave()
  mw.redraw()
}

function eraseAtPoint(px: number, py: number): void {
  const eraserR = Math.max(12, activeBrushSize * 1.45)
  const w = Math.max(1, window.innerWidth)
  const h = Math.max(1, window.innerHeight)
  const now = performance.now()

  for (let i = strokes.length - 1; i >= 0; i--) {
    const stroke = strokes[i]!
    if (hitTestStroke(stroke, px, py, eraserR, w, h)) {
      strokes.splice(i, 1)
      renderer.addDissolveGhost(stroke, now)
      renderer.invalidateStroke(stroke.id)
      pushUndo({ kind: 'erase', stroke, index: i })
      broadcastAction('erase', stroke.numericId)
      ui.sync(dockState())
      scheduleSave()
      mw.redraw()
      break
    }
  }
}

// ===== Local Pointer Drawing with Silky Velocity Taper =====
function beginLocalStroke(e: PointerEvent): void {
  if (!drawMode || ui.containsEventTarget(e.target)) return
  if (e.pointerType === 'mouse' && e.button !== 0) return

  if (ui.isColorPopOpen()) {
    ui.setColorPopOpen(false)
  }

  activePointerId = e.pointerId
  try {
    canvas.setPointerCapture(e.pointerId)
  } catch {
    // Synthetic replayed events may not support pointer capture
  }

  const w = Math.max(1, window.innerWidth)
  const h = Math.max(1, window.innerHeight)
  const x = e.clientX
  const y = e.clientY
  const nx = clamp01(x / w)
  const ny = clamp01(y / h)

  if (activeTool === 'eraser') {
    renderer.setEraserCursor(x, y, Math.max(12, activeBrushSize * 1.45), true)
    eraseAtPoint(x, y)
    publishCursor(nx, ny, true, 0)
    return
  }

  const now = performance.now()
  const numericId = nextLocalStrokeId++
  const ttlMs = options.ephemeralSeconds > 0 ? options.ephemeralSeconds * 1000 : 0
  const hasPen = e.pointerType === 'pen' && e.pressure > 0
  const startW = computeWidthScale(260, options.velocityTaper, e.pressure, hasPen)

  lastRawX = x
  lastRawY = y
  lastRawTime = now
  smoothX = x
  smoothY = y
  smoothSpeed = 260

  activeStroke = {
    id: `local:${numericId}`,
    numericId,
    owner: 'local',
    mode: activeTool,
    color: solidColor,
    useGradient,
    size: activeBrushSize,
    bornAt: ttlMs > 0 ? now : null,
    ttlMs,
    points: [{ x: nx, y: ny, w: startW }],
    live: true,
  }

  renderer.markDirty()
  publishCursor(nx, ny, true, numericId)
  mw.redraw()
}

function moveLocalStroke(e: PointerEvent): void {
  const w = Math.max(1, window.innerWidth)
  const h = Math.max(1, window.innerHeight)
  const x = e.clientX
  const y = e.clientY

  if (y >= h - 86) {
    ui.touch()
  }

  if (drawMode && activeTool === 'eraser') {
    renderer.setEraserCursor(x, y, Math.max(12, activeBrushSize * 1.45), !ui.containsEventTarget(e.target))
  }

  const nx = clamp01(x / w)
  const ny = clamp01(y / h)

  if (activePointerId !== e.pointerId) {
    if (drawMode) {
      publishCursor(nx, ny, false, 0)
    }
    return
  }

  if (activeTool === 'eraser') {
    eraseAtPoint(x, y)
    publishCursor(nx, ny, true, 0)
    return
  }

  if (!activeStroke) return

  const samples = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : []
  const eventsToProcess = samples.length > 0 ? samples : [e]
  const now = performance.now()

  for (let i = 0; i < eventsToProcess.length; i++) {
    const ev = eventsToProcess[i]!
    const px = ev.clientX
    const py = ev.clientY
    const dist = Math.hypot(px - lastRawX, py - lastRawY)
    if (dist < 2.1) continue

    const dt = Math.max(0.004, (now - lastRawTime) * 0.001)
    const instSpeed = dist / dt
    smoothSpeed += (instSpeed - smoothSpeed) * 0.28

    // Gentle low-pass stabilization removes mouse micro-jitter while feeling instantaneous
    smoothX += (px - smoothX) * 0.62
    smoothY += (py - smoothY) * 0.62

    const hasPen = ev.pointerType === 'pen' && ev.pressure > 0
    const widthScale = computeWidthScale(smoothSpeed, options.velocityTaper, ev.pressure, hasPen)

    if (activeStroke.points.length < MAX_POINTS_PER_STROKE) {
      activeStroke.points.push({
        x: clamp01(smoothX / w),
        y: clamp01(smoothY / h),
        w: widthScale,
      })
    }

    lastRawX = px
    lastRawY = py
    lastRawTime = now
  }

  renderer.markDirty()
  publishCursor(nx, ny, true, activeStroke.numericId)
  mw.redraw()
}

function finishLocalStroke(e?: PointerEvent): void {
  if (e && activePointerId !== null && e.pointerId !== activePointerId) return
  if (activePointerId !== null) {
    try {
      canvas.releasePointerCapture(activePointerId)
    } catch {
      // Ignore if capture was already released
    }
  }
  activePointerId = null

  const completed = activeStroke
  activeStroke = null

  if (completed && completed.points.length > 0) {
    completed.live = false
    applyEndTapers(completed.points, options.velocityTaper)
    if (completed.ttlMs > 0) {
      completed.bornAt = performance.now()
    }
    strokes.push(completed)
    while (strokes.length > MAX_STROKES) {
      const oldest = strokes.shift()
      if (oldest) renderer.invalidateStroke(oldest.id)
    }
    pushUndo({ kind: 'add', stroke: completed })
    broadcastCompletedStroke(completed)
    renderer.invalidateStroke(completed.id)
    ui.sync(dockState())
    if (completed.ttlMs === 0) {
      scheduleSave()
    }
  }

  if (e) {
    const w = Math.max(1, window.innerWidth)
    const h = Math.max(1, window.innerHeight)
    publishCursor(e.clientX / w, e.clientY / h, false, 0)
  }
  mw.redraw()
}

// ===== Inbound mw.room Handlers =====
function promoteRemoteLiveStroke(peerId: string): void {
  const live = remoteLiveStrokes.get(peerId)
  if (!live) return
  remoteLiveStrokes.delete(peerId)
  if (live.points.length === 0) return
  live.live = false
  applyEndTapers(live.points, options.velocityTaper * 0.7)
  if (live.ttlMs > 0) live.bornAt = performance.now()

  const existingIdx = strokes.findIndex((s) => s.id === live.id)
  if (existingIdx !== -1) {
    strokes[existingIdx] = live
  } else {
    strokes.push(live)
    while (strokes.length > MAX_STROKES) {
      const oldest = strokes.shift()
      if (oldest) renderer.invalidateStroke(oldest.id)
    }
  }
  renderer.invalidateStroke(live.id)
  ui.sync(dockState())
}

const stopRoomPeers = mw.room.onPeers((peers: readonly RoomPeerInfo[], status) => {
  presence.onPeersChanged(peers, status.active, status.paused)
  ui.setRoomPeers(status.active, status.paused, peers)
  if (!status.active || status.paused) {
    remoteLiveStrokes.clear()
    remoteStrokeChunks.clear()
    remotePeerLastPos.clear()
  }
  mw.redraw()
})

const stopRoomCursor = mw.room.onState('cursor', (pkt) => {
  if (!mw.room.active || mw.room.paused || !isKnownRoomPeer(pkt.peer)) return
  wakeFrameLoop()
  presence.onRemoteCursor(pkt.peer, pkt.values)

  const x = clamp01(num(pkt.values.x, 0.5, 0, 1))
  const y = clamp01(num(pkt.values.y, 0.5, 0, 1))
  const down = bool(pkt.values.down, false)
  const tool = oneOf(pkt.values.mode, TOOL_MODES, 'neon')
  const color = normalizeHex6(pkt.values.color, '#7b61ff')
  const size = Math.round(num(pkt.values.size, 5, 1, 28))
  const grad = bool(pkt.values.gradient, false)
  const strokeId = Math.round(num(pkt.values.strokeId, 0, 0, 1000000))

  const now = performance.now()
  const w = Math.max(1, window.innerWidth)
  const h = Math.max(1, window.innerHeight)

  if (down && tool !== 'eraser' && strokeId > 0) {
    const key = `${pkt.peer}:${strokeId}`
    let live = remoteLiveStrokes.get(pkt.peer)
    if (live && live.id !== key) {
      promoteRemoteLiveStroke(pkt.peer)
      live = undefined
    }
    if (!live) {
      const ttlMs = options.ephemeralSeconds > 0 ? options.ephemeralSeconds * 1000 : 0
      live = {
        id: key,
        numericId: strokeId,
        owner: pkt.peer,
        mode: tool,
        color,
        useGradient: grad,
        size,
        bornAt: ttlMs > 0 ? now : null,
        ttlMs,
        points: [],
        live: true,
      }
      remoteLiveStrokes.set(pkt.peer, live)
      remotePeerLastPos.set(pkt.peer, { x: x * w, y: y * h, at: now, speed: 240 })
    }

    const prev = remotePeerLastPos.get(pkt.peer)
    let widthScale = 1
    if (prev) {
      const dist = Math.hypot(x * w - prev.x, y * h - prev.y)
      const dt = Math.max(0.01, (now - prev.at) * 0.001)
      const speed = prev.speed + (dist / dt - prev.speed) * 0.3
      widthScale = computeWidthScale(speed, options.velocityTaper, 0, false)
      prev.x = x * w
      prev.y = y * h
      prev.at = now
      prev.speed = speed
    }

    const lastPt = live.points[live.points.length - 1]
    if (!lastPt || Math.hypot((x - lastPt.x) * w, (y - lastPt.y) * h) >= 1.5) {
      if (live.points.length < MAX_POINTS_PER_STROKE) {
        live.points.push({ x, y, w: widthScale })
        renderer.markDirty()
      }
    }
  } else if (!down && remoteLiveStrokes.has(pkt.peer)) {
    promoteRemoteLiveStroke(pkt.peer)
  }

  mw.redraw()
})

const stopRoomStroke = mw.room.onPulse('stroke', (pkt) => {
  if (!mw.room.active || mw.room.paused || !isKnownRoomPeer(pkt.peer)) return
  const nowMs = performance.now()
  pruneStaleRemoteChunks(nowMs)
  const strokeId = Math.round(num(pkt.values.strokeId, 0, 0, 1000000))
  const seq = Math.round(num(pkt.values.seq, 0, 0, 512))
  const done = bool(pkt.values.done, true)
  const mode = oneOf(pkt.values.mode, BRUSH_MODES, 'neon')
  const color = normalizeHex6(pkt.values.color, '#7b61ff')
  const size = Math.round(num(pkt.values.size, 5, 1, 28))
  const grad = bool(pkt.values.gradient, false)
  const ephemeralSec = Math.round(num(pkt.values.ephemeral, options.ephemeralSeconds, 0, 60))
  const ptsRaw = [pkt.values.p1, pkt.values.p2, pkt.values.p3, pkt.values.p4]
    .map((v) => (typeof v === 'string' ? v : ''))
    .join('')
  const decoded = decodePoints(ptsRaw)
  if (strokeId <= 0 || decoded.length === 0) return

  const key = `${pkt.peer}:${strokeId}`
  let assembly = remoteStrokeChunks.get(key)
  if (!assembly) {
    let peerAssemblies = 0
    for (const entry of remoteStrokeChunks.values()) {
      if (entry.owner === pkt.peer) peerAssemblies += 1
    }
    if (peerAssemblies >= REMOTE_CHUNKS_MAX_PER_PEER) return
    const ttlMs = ephemeralSec > 0 ? ephemeralSec * 1000 : 0
    assembly = {
      owner: pkt.peer,
      createdAt: nowMs,
      stroke: {
        id: key,
        numericId: strokeId,
        owner: pkt.peer,
        mode,
        color,
        useGradient: grad,
        size,
        bornAt: ttlMs > 0 ? nowMs : null,
        ttlMs,
        points: [],
      },
      chunksBySeq: new Map(),
    }
    remoteStrokeChunks.set(key, assembly)
  }

  if (!assembly.chunksBySeq.has(seq) && assembly.chunksBySeq.size < 64) {
    assembly.chunksBySeq.set(seq, decoded)
  }

  if (done) {
    remoteStrokeChunks.delete(key)
    const orderedSeqs = [...assembly.chunksBySeq.keys()].sort((a, b) => a - b)
    for (const s of orderedSeqs) {
      const pts = assembly.chunksBySeq.get(s)
      if (!pts) continue
      for (const pt of pts) {
        if (assembly.stroke.points.length < MAX_POINTS_PER_STROKE) {
          assembly.stroke.points.push(pt)
        }
      }
    }
    const live = remoteLiveStrokes.get(pkt.peer)
    if (live && live.id === key) {
      remoteLiveStrokes.delete(pkt.peer)
    }
    if (assembly.stroke.ttlMs > 0) {
      assembly.stroke.bornAt = nowMs
    }
    const existingIdx = strokes.findIndex((s) => s.id === key)
    if (existingIdx !== -1) {
      strokes[existingIdx] = assembly.stroke
    } else {
      strokes.push(assembly.stroke)
      while (strokes.length > MAX_STROKES) {
        const oldest = strokes.shift()
        if (oldest) renderer.invalidateStroke(oldest.id)
      }
    }
    renderer.invalidateStroke(key)
    ui.sync(dockState())
    if (assembly.stroke.ttlMs === 0 && options.ephemeralSeconds === 0) {
      scheduleSave()
    }
    wakeFrameLoop()
    mw.redraw()
  }
})

const stopRoomAction = mw.room.onPulse('action', (pkt) => {
  if (!mw.room.active || mw.room.paused || !isKnownRoomPeer(pkt.peer)) return
  const kind = oneOf(pkt.values.kind, ['undo', 'erase', 'clear'] as const, 'undo')
  const strokeId = Math.round(num(pkt.values.strokeId, 0, 0, 1000000))
  const now = performance.now()

  if (kind === 'clear') {
    // Only clear strokes authored by this remote peer; never destroy local persisted artwork!
    let removedAny = false
    for (let i = strokes.length - 1; i >= 0; i -= 1) {
      if (strokes[i]?.owner === pkt.peer) {
        const [removed] = strokes.splice(i, 1)
        if (removed) renderer.invalidateStroke(removed.id)
        removedAny = true
      }
    }
    remoteLiveStrokes.delete(pkt.peer)
    for (const [k, entry] of remoteStrokeChunks) {
      if (entry.owner === pkt.peer) remoteStrokeChunks.delete(k)
    }
    if (removedAny) {
      ui.sync(dockState())
      wakeFrameLoop()
      mw.redraw()
    }
    return
  }

  if (strokeId > 0) {
    // Enforce strict owner isolation: a peer may only undo or erase its own strokes.
    const exactId = `${pkt.peer}:${strokeId}`
    const idx = strokes.findIndex((s) => s.id === exactId && s.owner === pkt.peer)
    if (idx !== -1) {
      const [removed] = strokes.splice(idx, 1)
      if (removed) {
        renderer.addDissolveGhost(removed, now)
        renderer.invalidateStroke(removed.id)
      }
      ui.sync(dockState())
      wakeFrameLoop()
      mw.redraw()
    }
  }
})

const stopRoomLeft = mw.room.onPeerLeft((peerId) => {
  presence.removePeer(peerId)
  promoteRemoteLiveStroke(peerId)
  remotePeerLastPos.delete(peerId)
  for (const [k, entry] of remoteStrokeChunks) {
    if (entry.owner === peerId) remoteStrokeChunks.delete(k)
  }
  ui.setRoomPeers(mw.room.active, mw.room.paused, mw.room.peers)
  mw.redraw()
})

// ===== Settings, Commands & Keyboard Shortcuts =====
function applySettings(nextSettings: Settings): void {
  const prev = options
  options = optionsOf(nextSettings)
  if (prev.brushMode !== options.brushMode) {
    activeTool = options.brushMode
  }
  if (prev.brushSize !== options.brushSize) {
    activeBrushSize = options.brushSize
  }
  renderer.applyOptions(options)
  presence.setShowCursors(options.showPeerCursors)
  presence.setOpacity(options.opacity)
  updateCanvasClasses()
  ui.sync(dockState())
  syncCatchRegions(performance.now(), true)
  mw.redraw()
}

const stopCmdToggle = mw.onCommand('board.toggle', () => {
  setDrawMode(!drawMode)
  return {}
})
const stopCmdUndo = mw.onCommand('board.undo', () => {
  performUndo()
  return {}
})
const stopCmdRedo = mw.onCommand('board.redo', () => {
  performRedo()
  return {}
})
const stopCmdClear = mw.onCommand('board.clear', () => {
  performClear(true)
  return {}
})

const onKeyDown = (e: KeyboardEvent): void => {
  if (e.target instanceof HTMLInputElement && e.target.type !== 'range') return
  const mod = e.ctrlKey || e.metaKey
  if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault()
    if (e.shiftKey) performRedo()
    else performUndo()
    return
  }
  if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault()
    performRedo()
    return
  }
  if (e.key === 'Escape') {
    if (ui.isColorPopOpen()) ui.setColorPopOpen(false)
    else setDrawMode(!drawMode)
    return
  }
  if (!drawMode) return
  if (e.key === '1') {
    activeTool = 'neon'
    updateCanvasClasses()
    ui.sync(dockState())
  } else if (e.key === '2') {
    activeTool = 'ink'
    updateCanvasClasses()
    ui.sync(dockState())
  } else if (e.key === '3') {
    activeTool = 'highlighter'
    updateCanvasClasses()
    ui.sync(dockState())
  } else if (e.key === '4') {
    activeTool = 'eraser'
    updateCanvasClasses()
    ui.sync(dockState())
  } else if (e.key.toLowerCase() === 'g') {
    useGradient = !useGradient
    ui.sync(dockState())
  } else if (e.key === '[') {
    activeBrushSize = Math.max(1, activeBrushSize - 1)
    ui.sync(dockState())
  } else if (e.key === ']') {
    activeBrushSize = Math.min(28, activeBrushSize + 1)
    ui.sync(dockState())
  }
}

const onPointerLeave = (): void => {
  renderer.setEraserCursor(0, 0, 16, false)
  finishLocalStroke()
}

canvas.addEventListener('pointerdown', beginLocalStroke)
window.addEventListener('pointermove', moveLocalStroke)
window.addEventListener('pointerup', finishLocalStroke)
window.addEventListener('pointercancel', finishLocalStroke)
document.addEventListener('pointerleave', onPointerLeave)
window.addEventListener('keydown', onKeyDown)

// ===== Resize & Frame Loop =====
function resize(): void {
  const w = Math.max(1, window.innerWidth)
  const h = Math.max(1, window.innerHeight)
  renderer.resize(w, h)
  presence.resize(w, h)
  syncCatchRegions(performance.now(), true)
  mw.redraw()
}

const resized = new ResizeObserver(resize)
resized.observe(canvas)
const stopSpan = mw.onSpan(resize)
const stopSettings = mw.onSettings(applySettings)
const stopSurroundings = mw.onSurroundings(() => {
  strings = mw.texts(UI_TEXTS)
  ui.setStrings(strings)
  ui.sync(dockState())
  ui.setRoomPeers(mw.room.active, mw.room.paused, mw.room.peers)
})
const stopSuspend = mw.onSuspend(() => {
  finishLocalStroke()
  if (cursorTimer !== null) {
    window.clearTimeout(cursorTimer)
    cursorTimer = null
  }
  if (strokePulseTimer !== null) {
    window.clearTimeout(strokePulseTimer)
    strokePulseTimer = null
  }
  stopIdleFrame()
})
const stopResume = mw.onResume(() => {
  presence.resetClock()
  renderer.markDirty()
  wakeFrameLoop()
  mw.redraw()
})

// Seed room state & hydrate saved artwork
if (mw.room.peers.length > 0 || mw.room.active) {
  presence.onPeersChanged(mw.room.peers, mw.room.active, mw.room.paused)
  ui.setRoomPeers(mw.room.active, mw.room.paused, mw.room.peers)
}
void hydrateFromStorage()
resize()

// Demand-driven frame loop (0% idle CPU/GPU when locked & still; 60 FPS during active drawing/animations).
let stopFrame: (() => void) | null = null
let activeUntilMs = performance.now() + 2500

function stopIdleFrame(): void {
  if (stopFrame !== null) {
    stopFrame()
    stopFrame = null
  }
}

function renderOnce(now: number): void {
  const expired = renderer.draw(strokes, remoteLiveStrokes, activeStroke, now)
  if (expired) {
    ui.sync(dockState())
  }
  presence.draw(mw.room.active, mw.room.paused, now)
  ui.updateAutoHide(now, activeStroke !== null)
  syncCatchRegions(now)
  mw.ready()
}

function hasOngoingAnimation(now: number): boolean {
  if (activeStroke !== null || remoteLiveStrokes.size > 0) return true
  if (strokes.some((s) => s.ttlMs > 0)) return true
  return now < activeUntilMs
}

function wakeFrameLoop(durationMs = 2500): void {
  if (disposed || !mw.running()) return
  activeUntilMs = Math.max(activeUntilMs, performance.now() + durationMs)
  if (stopFrame === null) {
    stopFrame = mw.onFrame(() => {
      const now = performance.now()
      renderOnce(now)
      if (!hasOngoingAnimation(now)) {
        stopIdleFrame()
      }
    }, { maxFps: 60 })
  }
}

const stopDraw = mw.onDraw(() => {
  renderOnce(performance.now())
})
canvas.addEventListener('pointerdown', () => wakeFrameLoop(4000), { passive: true })
window.addEventListener('pointermove', () => {
  if (activeStroke !== null) wakeFrameLoop(3000)
}, { passive: true })
wakeFrameLoop(1500)

mw.onDispose(() => {
  scheduleSave(true)
  disposed = true
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer)
    saveTimer = null
  }
  if (cursorTimer !== null) {
    window.clearTimeout(cursorTimer)
    cursorTimer = null
  }
  if (strokePulseTimer !== null) {
    window.clearTimeout(strokePulseTimer)
    strokePulseTimer = null
  }
  stopIdleFrame()
  stopDraw()
  stopSpan()
  stopSettings()
  stopSurroundings()
  stopSuspend()
  stopResume()
  stopCmdToggle()
  stopCmdUndo()
  stopCmdRedo()
  stopCmdClear()
  stopRoomPeers()
  stopRoomCursor()
  stopRoomStroke()
  stopRoomAction()
  stopRoomLeft()
  resized.disconnect()
  canvas.removeEventListener('pointerdown', beginLocalStroke)
  window.removeEventListener('pointermove', moveLocalStroke)
  window.removeEventListener('pointerup', finishLocalStroke)
  window.removeEventListener('pointercancel', finishLocalStroke)
  document.removeEventListener('pointerleave', onPointerLeave)
  window.removeEventListener('keydown', onKeyDown)
  ui.dispose()
  presence.dispose()
  renderer.dispose()
})
