import { defineAddon, section, setting } from '@mywallpaper/sdk'

const empty = { type: 'object', properties: {}, additionalProperties: false }

const TOOL_MODES = ['neon', 'ink', 'highlighter', 'eraser']

export default defineAddon({
  id: 'rayandu924/live-whiteboard',
  madeWithAi: true,
  systems: ['windows', 'linux'],
  places: ['layer', 'desktop', 'overlay'],
  access: { switches: [] },
  pointer: 'take',
  storageSchema: 2,
  room: {
    schemaVersion: 1,
    maxPeers: 6,
    channels: {
      cursor: {
        mode: 'state',
        rateHz: 20,
        fields: {
          x: { type: 'f32', min: 0, max: 1 },
          y: { type: 'f32', min: 0, max: 1 },
          down: { type: 'bool' },
          mode: { type: 'enum', values: TOOL_MODES },
          color: { type: 'color' },
          size: { type: 'i32', min: 1, max: 28 },
          gradient: { type: 'bool' },
          strokeId: { type: 'i32', min: 0, max: 1000000 },
        },
      },
      stroke: {
        mode: 'pulse',
        rateHz: 5,
        fields: {
          strokeId: { type: 'i32', min: 0, max: 1000000 },
          seq: { type: 'i32', min: 0, max: 512 },
          done: { type: 'bool' },
          mode: { type: 'enum', values: ['neon', 'ink', 'highlighter'] },
          color: { type: 'color' },
          size: { type: 'i32', min: 1, max: 28 },
          gradient: { type: 'bool' },
          ephemeral: { type: 'i32', min: 0, max: 60 },
          p1: { type: 'shortText', maxBytes: 64 },
          p2: { type: 'shortText', maxBytes: 64 },
          p3: { type: 'shortText', maxBytes: 64 },
          p4: { type: 'shortText', maxBytes: 64 },
        },
      },
      action: {
        mode: 'pulse',
        rateHz: 3,
        fields: {
          kind: { type: 'enum', values: ['undo', 'erase', 'clear'] },
          strokeId: { type: 'i32', min: 0, max: 1000000 },
        },
      },
    },
  },
  commands: {
    'board.toggle': { input: empty, output: empty, example: {}, action: 'cmdToggleDraw' },
    'board.undo': { input: empty, output: empty, example: {}, action: 'cmdUndo' },
    'board.redo': { input: empty, output: empty, example: {}, action: 'cmdRedo' },
    'board.clear': { input: empty, output: empty, example: {}, action: 'cmdClear' },
  },
  settings: {
    brush: section('brush'),
    brushMode: setting.list({
      label: 'brushMode',
      description: 'brushMode.about',
      options: ['neon', 'ink', 'highlighter'],
      default: 'neon',
    }),
    brushSize: setting.number({
      label: 'brushSize',
      description: 'brushSize.about',
      min: 1,
      max: 28,
      step: 1,
      integer: true,
      default: 5,
    }),
    velocityTaper: setting.number({
      label: 'velocityTaper',
      description: 'velocityTaper.about',
      min: 0,
      max: 1,
      step: 0.05,
      default: 0.55,
    }),
    ephemeralSeconds: setting.number({
      label: 'ephemeralSeconds',
      description: 'ephemeralSeconds.about',
      min: 0,
      max: 60,
      step: 2,
      integer: true,
      default: 0,
    }),

    light: section('light'),
    inkGradient: setting.gradient({
      label: 'inkGradient',
      description: 'inkGradient.about',
      default: {
        kind: 'linear',
        angle: 90,
        stops: [
          { at: 0, color: '#38f9d7' },
          { at: 0.5, color: '#7b61ff' },
          { at: 1, color: '#ff4fd8' },
        ],
      },
    }),
    glowIntensity: setting.number({
      label: 'glowIntensity',
      description: 'glowIntensity.about',
      min: 0,
      max: 1.5,
      step: 0.05,
      default: 0.85,
    }),
    canvasOpacity: setting.number({
      label: 'canvasOpacity',
      description: 'canvasOpacity.about',
      min: 0,
      max: 0.9,
      step: 0.05,
      default: 0.0,
    }),
    opacity: setting.number({
      label: 'opacity',
      description: 'opacity.about',
      min: 0.15,
      max: 1.0,
      step: 0.05,
      default: 1.0,
    }),

    studio: section('studio'),
    autoHideToolbar: setting.boolean({
      label: 'autoHideToolbar',
      description: 'autoHideToolbar.about',
      default: true,
    }),
    showPeerCursors: setting.boolean({
      label: 'showPeerCursors',
      description: 'showPeerCursors.about',
      default: true,
    }),
  },
})
