export interface UiStrings {
  drawOn: string
  drawLocked: string
  drawToggleTip: string
  neon: string
  ink: string
  highlighter: string
  eraser: string
  colorTip: string
  customColor: string
  gradientTip: string
  sizeTip: string
  undoTip: string
  redoTip: string
  clearTip: string
  ephemeralBadge: (sec: number) => string
  roomSolo: string
  roomLive: (count: number) => string
  dockLabel: string
}

export const UI_TEXTS: { en: UiStrings } & Record<string, UiStrings> = {
  en: {
    drawOn: 'Draw',
    drawLocked: 'Locked',
    drawToggleTip: 'Toggle drawing mode or click-through desktop lock (Esc)',
    neon: 'Neon',
    ink: 'Ink',
    highlighter: 'Marker',
    eraser: 'Eraser',
    colorTip: 'Pick solid ink color',
    customColor: 'Custom color',
    gradientTip: 'Toggle flowing multi-stop Gradient Ink (G)',
    sizeTip: 'Brush size ([ / ])',
    undoTip: 'Undo (Ctrl+Z)',
    redoTip: 'Redo (Ctrl+Y)',
    clearTip: 'Clear canvas',
    ephemeralBadge: (sec: number) => `${sec}s fade`,
    roomSolo: 'Solo',
    roomLive: (count: number) => `${count} live`,
    dockLabel: 'Live Whiteboard Studio Dock',
  },
  fr: {
    drawOn: 'Dessiner',
    drawLocked: 'Verrouillé',
    drawToggleTip: 'Basculer le dessin ou laisser les clics traverser vers le bureau (Échap)',
    neon: 'Néon',
    ink: 'Encre',
    highlighter: 'Surligneur',
    eraser: 'Gomme',
    colorTip: 'Choisir une couleur libre',
    customColor: 'Couleur libre',
    gradientTip: 'Activer l’encre dégradée le long du trait (G)',
    sizeTip: 'Épaisseur du trait ([ / ])',
    undoTip: 'Annuler (Ctrl+Z)',
    redoTip: 'Rétablir (Ctrl+Y)',
    clearTip: 'Effacer le tableau',
    ephemeralBadge: (sec: number) => `Éphémère ${sec}s`,
    roomSolo: 'Solo',
    roomLive: (count: number) => `${count} en ligne`,
    dockLabel: 'Barre Studio Tableau Blanc',
  },
}
