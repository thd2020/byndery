// Curated color scheme catalog, WCAG contrast helpers, and format converters
// (Windows Terminal JSON, iTerm2 .itermcolors XML plist, Ghostty theme files).

export interface TerminalPalette {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
  selectionBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

export interface ColorScheme {
  id: string
  name: string
  appearance: 'dark' | 'light' | 'adaptive'
  builtIn?: boolean
  palette: TerminalPalette
  /** Optional light variant when appearance === 'adaptive'. */
  lightPalette?: TerminalPalette
}

export const PALETTE_KEYS: (keyof TerminalPalette)[] = [
  'background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground',
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'
]

export const ANSI_KEYS: (keyof TerminalPalette)[] = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'
]

const BYNDERY_DARK: TerminalPalette = {
  background: '#141312',
  foreground: '#edeae4',
  cursor: '#4fd1a5',
  cursorAccent: '#141312',
  selectionBackground: 'rgba(79, 209, 165, 0.24)',
  black: '#23211e',
  red: '#e57373',
  green: '#5cd6a9',
  yellow: '#e6b467',
  blue: '#7aa7e0',
  magenta: '#c594d9',
  cyan: '#5fc4c4',
  white: '#ddd8ce',
  brightBlack: '#68635c',
  brightRed: '#f28b8b',
  brightGreen: '#7be3bc',
  brightYellow: '#f2c87e',
  brightBlue: '#95bdf0',
  brightMagenta: '#d8aee8',
  brightCyan: '#7ad8d8',
  brightWhite: '#f7f5f0'
}

const BYNDERY_LIGHT: TerminalPalette = {
  background: '#faf8f5',
  foreground: '#211f1c',
  cursor: '#1a8b68',
  cursorAccent: '#faf8f5',
  selectionBackground: 'rgba(26, 139, 104, 0.18)',
  black: '#2c2925',
  red: '#b83232',
  green: '#1b7a58',
  yellow: '#9a6310',
  blue: '#295fa3',
  magenta: '#7f3e94',
  cyan: '#177575',
  white: '#e7e2da',
  brightBlack: '#767067',
  brightRed: '#d14343',
  brightGreen: '#23946c',
  brightYellow: '#b47717',
  brightBlue: '#3974bf',
  brightMagenta: '#9851b0',
  brightCyan: '#1e8f8f',
  brightWhite: '#faf8f5'
}

export const BUILTIN_SCHEMES: ColorScheme[] = [
  {
    id: 'byndery',
    name: 'byndery (Adaptive)',
    appearance: 'adaptive',
    builtIn: true,
    palette: BYNDERY_DARK,
    lightPalette: BYNDERY_LIGHT
  },
  {
    id: 'byndery-dark',
    name: 'byndery Dark',
    appearance: 'dark',
    builtIn: true,
    palette: BYNDERY_DARK
  },
  {
    id: 'byndery-light',
    name: 'byndery Light',
    appearance: 'light',
    builtIn: true,
    palette: BYNDERY_LIGHT
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5e0dc', cursorAccent: '#1e1e2e',
      selectionBackground: 'rgba(137, 180, 250, 0.25)',
      black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af',
      blue: '#89b4fa', magenta: '#f5c2e7', cyan: '#94e2d5', white: '#bac2de',
      brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1', brightYellow: '#f9e2af',
      brightBlue: '#89b4fa', brightMagenta: '#f5c2e7', brightCyan: '#94e2d5', brightWhite: '#a6adc8'
    }
  },
  {
    id: 'catppuccin-macchiato',
    name: 'Catppuccin Macchiato',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#24273a', foreground: '#cad3f5', cursor: '#f4dbd6', cursorAccent: '#24273a',
      selectionBackground: 'rgba(138, 173, 244, 0.25)',
      black: '#494d64', red: '#ed8796', green: '#a6da95', yellow: '#eed49f',
      blue: '#8aadf4', magenta: '#f5bde6', cyan: '#8bd5ca', white: '#b8c0e0',
      brightBlack: '#5b6078', brightRed: '#ed8796', brightGreen: '#a6da95', brightYellow: '#eed49f',
      brightBlue: '#8aadf4', brightMagenta: '#f5bde6', brightCyan: '#8bd5ca', brightWhite: '#a5adcb'
    }
  },
  {
    id: 'catppuccin-frappe',
    name: 'Catppuccin Frappe',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#303446', foreground: '#c6d0f5', cursor: '#f2d5cf', cursorAccent: '#303446',
      selectionBackground: 'rgba(140, 170, 238, 0.25)',
      black: '#51576d', red: '#e78284', green: '#a6d189', yellow: '#e5c890',
      blue: '#8caaee', magenta: '#f4b8e4', cyan: '#81c8be', white: '#b5bfe2',
      brightBlack: '#626880', brightRed: '#e78284', brightGreen: '#a6d189', brightYellow: '#e5c890',
      brightBlue: '#8caaee', brightMagenta: '#f4b8e4', brightCyan: '#81c8be', brightWhite: '#a5adce'
    }
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#eff1f5', foreground: '#4c4f69', cursor: '#dc8a78', cursorAccent: '#eff1f5',
      selectionBackground: 'rgba(30, 102, 245, 0.18)',
      black: '#5c5f77', red: '#d20f39', green: '#40a02b', yellow: '#df8e1d',
      blue: '#1e66f5', magenta: '#ea76cb', cyan: '#179299', white: '#acb0be',
      brightBlack: '#6c6f85', brightRed: '#d20f39', brightGreen: '#40a02b', brightYellow: '#df8e1d',
      brightBlue: '#1e66f5', brightMagenta: '#ea76cb', brightCyan: '#179299', brightWhite: '#bcc0cc'
    }
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#1a1b26',
      selectionBackground: 'rgba(51, 70, 124, 0.65)',
      black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68',
      blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
      brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a', brightYellow: '#e0af68',
      brightBlue: '#7aa2f7', brightMagenta: '#bb9af7', brightCyan: '#7dcfff', brightWhite: '#c0caf5'
    }
  },
  {
    id: 'tokyo-night-storm',
    name: 'Tokyo Night Storm',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#24283b', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#24283b',
      selectionBackground: 'rgba(54, 74, 130, 0.65)',
      black: '#1d202f', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68',
      blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
      brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a', brightYellow: '#e0af68',
      brightBlue: '#7aa2f7', brightMagenta: '#bb9af7', brightCyan: '#7dcfff', brightWhite: '#c0caf5'
    }
  },
  {
    id: 'tokyo-night-day',
    name: 'Tokyo Night Day',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#e1e2e7', foreground: '#3760bf', cursor: '#3760bf', cursorAccent: '#e1e2e7',
      selectionBackground: 'rgba(55, 96, 191, 0.18)',
      black: '#b4b5b9', red: '#f52a65', green: '#587539', yellow: '#8c6c3e',
      blue: '#2e7de9', magenta: '#9854f1', cyan: '#007197', white: '#6172b0',
      brightBlack: '#a1a6c5', brightRed: '#f52a65', brightGreen: '#587539', brightYellow: '#8c6c3e',
      brightBlue: '#2e7de9', brightMagenta: '#9854f1', brightCyan: '#007197', brightWhite: '#3760bf'
    }
  },
  {
    id: 'rose-pine',
    name: 'Rose Pine',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#191724', foreground: '#e0def4', cursor: '#524f67', cursorAccent: '#e0def4',
      selectionBackground: 'rgba(64, 61, 82, 0.7)',
      black: '#26233a', red: '#eb6f92', green: '#31748f', yellow: '#f6c177',
      blue: '#9ccfd8', magenta: '#c4a7e7', cyan: '#ebbcba', white: '#e0def4',
      brightBlack: '#6e6a86', brightRed: '#eb6f92', brightGreen: '#31748f', brightYellow: '#f6c177',
      brightBlue: '#9ccfd8', brightMagenta: '#c4a7e7', brightCyan: '#ebbcba', brightWhite: '#e0def4'
    }
  },
  {
    id: 'rose-pine-dawn',
    name: 'Rose Pine Dawn',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#faf4ed', foreground: '#575279', cursor: '#cecacd', cursorAccent: '#575279',
      selectionBackground: 'rgba(223, 218, 217, 0.7)',
      black: '#f2e9e1', red: '#b4637a', green: '#286983', yellow: '#ea9d34',
      blue: '#56949f', magenta: '#907aa9', cyan: '#d7827e', white: '#575279',
      brightBlack: '#9893a5', brightRed: '#b4637a', brightGreen: '#286983', brightYellow: '#ea9d34',
      brightBlue: '#56949f', brightMagenta: '#907aa9', brightCyan: '#d7827e', brightWhite: '#575279'
    }
  },
  {
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', cursorAccent: '#282828',
      selectionBackground: 'rgba(102, 92, 84, 0.65)',
      black: '#282828', red: '#cc241d', green: '#98971a', yellow: '#d79921',
      blue: '#458588', magenta: '#b16286', cyan: '#689d6a', white: '#a89984',
      brightBlack: '#928374', brightRed: '#fb4934', brightGreen: '#b8bb26', brightYellow: '#fabd2f',
      brightBlue: '#83a598', brightMagenta: '#d3869b', brightCyan: '#8ec07c', brightWhite: '#ebdbb2'
    }
  },
  {
    id: 'gruvbox-light',
    name: 'Gruvbox Light',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#fbf1c7', foreground: '#3c3836', cursor: '#3c3836', cursorAccent: '#fbf1c7',
      selectionBackground: 'rgba(189, 174, 147, 0.5)',
      black: '#fbf1c7', red: '#cc241d', green: '#98971a', yellow: '#d79921',
      blue: '#458588', magenta: '#b16286', cyan: '#689d6a', white: '#7c6f64',
      brightBlack: '#928374', brightRed: '#9d0006', brightGreen: '#79740e', brightYellow: '#b57614',
      brightBlue: '#076678', brightMagenta: '#8f3f71', brightCyan: '#427b58', brightWhite: '#3c3836'
    }
  },
  {
    id: 'nord',
    name: 'Nord',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', cursorAccent: '#2e3440',
      selectionBackground: 'rgba(76, 86, 106, 0.65)',
      black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b',
      blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0',
      brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b',
      brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4'
    }
  },
  {
    id: 'dracula',
    name: 'Dracula',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2', cursorAccent: '#282a36',
      selectionBackground: 'rgba(68, 71, 90, 0.75)',
      black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c',
      blue: '#bd93f9', magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2',
      brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94', brightYellow: '#ffffa5',
      brightBlue: '#d6acff', brightMagenta: '#ff92df', brightCyan: '#a4ffff', brightWhite: '#ffffff'
    }
  },
  {
    id: 'one-dark',
    name: 'One Half Dark',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#282c34', foreground: '#dcdfe4', cursor: '#a3b3cc', cursorAccent: '#282c34',
      selectionBackground: 'rgba(71, 78, 93, 0.75)',
      black: '#282c34', red: '#e06c75', green: '#98c379', yellow: '#e5c07b',
      blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#dcdfe4',
      brightBlack: '#5a6374', brightRed: '#e06c75', brightGreen: '#98c379', brightYellow: '#e5c07b',
      brightBlue: '#61afef', brightMagenta: '#c678dd', brightCyan: '#56b6c2', brightWhite: '#dcdfe4'
    }
  },
  {
    id: 'one-light',
    name: 'One Half Light',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#fafafa', foreground: '#383a42', cursor: '#4f525d', cursorAccent: '#fafafa',
      selectionBackground: 'rgba(191, 206, 238, 0.6)',
      black: '#383a42', red: '#e45649', green: '#50a14f', yellow: '#c18401',
      blue: '#0184bc', magenta: '#a626a4', cyan: '#0997b3', white: '#fafafa',
      brightBlack: '#4f525d', brightRed: '#df6c75', brightGreen: '#98c379', brightYellow: '#e4c07a',
      brightBlue: '#61afef', brightMagenta: '#c577dd', brightCyan: '#56b5c1', brightWhite: '#ffffff'
    }
  },
  {
    id: 'solarized-dark',
    name: 'Solarized Dark',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#002b36', foreground: '#839496', cursor: '#93a1a1', cursorAccent: '#002b36',
      selectionBackground: 'rgba(7, 54, 66, 0.85)',
      black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900',
      blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5',
      brightBlack: '#586e75', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83',
      brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3'
    }
  },
  {
    id: 'solarized-light',
    name: 'Solarized Light',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#fdf6e3', foreground: '#657b83', cursor: '#586e75', cursorAccent: '#fdf6e3',
      selectionBackground: 'rgba(238, 232, 213, 0.85)',
      black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900',
      blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5',
      brightBlack: '#002b36', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83',
      brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3'
    }
  },
  {
    id: 'kanagawa',
    name: 'Kanagawa',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#1f1f28', foreground: '#dcd7ba', cursor: '#c8c093', cursorAccent: '#1f1f28',
      selectionBackground: 'rgba(45, 79, 103, 0.7)',
      black: '#090618', red: '#c34043', green: '#76946a', yellow: '#c0a36e',
      blue: '#7e9cd8', magenta: '#957fb8', cyan: '#6a9589', white: '#c8c093',
      brightBlack: '#727169', brightRed: '#e82424', brightGreen: '#98bb6c', brightYellow: '#e6c384',
      brightBlue: '#7fb4ca', brightMagenta: '#938aa9', brightCyan: '#7aa89f', brightWhite: '#dcd7ba'
    }
  },
  {
    id: 'everforest-dark',
    name: 'Everforest Dark',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#2d353b', foreground: '#d3c6aa', cursor: '#d3c6aa', cursorAccent: '#2d353b',
      selectionBackground: 'rgba(84, 58, 72, 0.7)',
      black: '#475258', red: '#e67e80', green: '#a7c080', yellow: '#dbbc7f',
      blue: '#7fbbb3', magenta: '#d699b6', cyan: '#83c092', white: '#d3c6aa',
      brightBlack: '#7a8478', brightRed: '#e67e80', brightGreen: '#a7c080', brightYellow: '#dbbc7f',
      brightBlue: '#7fbbb3', brightMagenta: '#d699b6', brightCyan: '#83c092', brightWhite: '#d3c6aa'
    }
  },
  {
    id: 'github-dark',
    name: 'GitHub Dark',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#0d1117', foreground: '#e6edf3', cursor: '#2f81f7', cursorAccent: '#0d1117',
      selectionBackground: 'rgba(56, 139, 253, 0.3)',
      black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922',
      blue: '#58a6ff', magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
      brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364', brightYellow: '#e3b341',
      brightBlue: '#79c0ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#f0f6fc'
    }
  },
  {
    id: 'github-light',
    name: 'GitHub Light',
    appearance: 'light',
    builtIn: true,
    palette: {
      background: '#ffffff', foreground: '#1f2328', cursor: '#0969da', cursorAccent: '#ffffff',
      selectionBackground: 'rgba(9, 105, 218, 0.18)',
      black: '#24292f', red: '#cf222e', green: '#116329', yellow: '#4d2d00',
      blue: '#0969da', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
      brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#1a7f37', brightYellow: '#633c01',
      brightBlue: '#218bff', brightMagenta: '#a475f9', brightCyan: '#3192aa', brightWhite: '#8c959f'
    }
  },
  {
    id: 'campbell',
    name: 'Campbell (Windows)',
    appearance: 'dark',
    builtIn: true,
    palette: {
      background: '#0c0c0c', foreground: '#cccccc', cursor: '#ffffff', cursorAccent: '#0c0c0c',
      selectionBackground: 'rgba(255, 255, 255, 0.25)',
      black: '#0c0c0c', red: '#c50f1f', green: '#13a10e', yellow: '#c19c00',
      blue: '#0037da', magenta: '#881798', cyan: '#3a96dd', white: '#cccccc',
      brightBlack: '#767676', brightRed: '#e74856', brightGreen: '#16c60c', brightYellow: '#f9f1a5',
      brightBlue: '#3b78ff', brightMagenta: '#b4009e', brightCyan: '#61d6d6', brightWhite: '#f2f2f2'
    }
  }
]

export function allSchemes(custom?: Record<string, ColorScheme>): ColorScheme[] {
  const map = new Map<string, ColorScheme>()
  for (const s of BUILTIN_SCHEMES) map.set(s.id, s)
  if (custom) {
    for (const [id, s] of Object.entries(custom)) {
      if (s && s.palette) map.set(id, { ...s, id, builtIn: false })
    }
  }
  return [...map.values()]
}

export function resolveSchemePalette(
  schemeId: string,
  dark: boolean,
  customSchemes?: Record<string, ColorScheme>,
  overrides?: Partial<TerminalPalette>
): TerminalPalette {
  const list = allSchemes(customSchemes)
  const found = list.find((s) => s.id === schemeId)
    ?? list.find((s) => s.name.toLowerCase() === schemeId.toLowerCase())
    ?? BUILTIN_SCHEMES[0]
  const base = found.appearance === 'adaptive' && !dark && found.lightPalette
    ? found.lightPalette
    : found.palette
  if (!overrides || !Object.keys(overrides).length) return { ...base }
  const merged = { ...base }
  for (const k of PALETTE_KEYS) {
    const v = overrides[k]
    if (typeof v === 'string' && v.trim()) merged[k] = v.trim()
  }
  return merged
}

/** Parse #RGB / #RRGGBB into [r, g, b] 0..255. */
export function parseHexColor(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const s = m[1]
  if (s.length === 3) {
    return [parseInt(s[0] + s[0], 16), parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16)]
  }
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)]
}

export function relativeLuminance(hex: string): number | null {
  const rgb = parseHexColor(hex)
  if (!rgb) return null
  const toLin = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * toLin(rgb[0]) + 0.7152 * toLin(rgb[1]) + 0.0722 * toLin(rgb[2])
}

/** WCAG 2.1 contrast ratio between two hex colors (1..21). */
export function contrastRatio(fg: string, bg: string): number | null {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  if (l1 == null || l2 == null) return null
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

export function isLightHex(hex: string): boolean {
  const l = relativeLuminance(hex)
  return l != null && l > 0.35
}

export function slugifySchemeId(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'custom-scheme'
}

/** Import a Windows Terminal JSON scheme object (or array of schemes). */
export function importWindowsTerminalSchemes(raw: unknown): ColorScheme[] {
  const items = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).schemes) ? (raw as Record<string, unknown>).schemes as unknown[] : [raw])
  const out: ColorScheme[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const str = (k: string, fallback: string) => (typeof o[k] === 'string' && o[k] ? (o[k] as string) : fallback)
    const name = str('name', '')
    if (!name || typeof o.background !== 'string' || typeof o.foreground !== 'string') continue
    const bg = o.background
    const fg = o.foreground
    const palette: TerminalPalette = {
      background: bg,
      foreground: fg,
      cursor: str('cursorColor', fg),
      cursorAccent: bg,
      selectionBackground: str('selectionBackground', 'rgba(128, 160, 255, 0.3)'),
      black: str('black', '#000000'),
      red: str('red', '#cc0000'),
      green: str('green', '#00cc00'),
      yellow: str('yellow', '#cccc00'),
      blue: str('blue', '#0000cc'),
      magenta: str('purple', str('magenta', '#cc00cc')),
      cyan: str('cyan', '#00cccc'),
      white: str('white', '#cccccc'),
      brightBlack: str('brightBlack', '#555555'),
      brightRed: str('brightRed', '#ff5555'),
      brightGreen: str('brightGreen', '#55ff55'),
      brightYellow: str('brightYellow', '#ffff55'),
      brightBlue: str('brightBlue', '#5555ff'),
      brightMagenta: str('brightPurple', str('brightMagenta', '#ff55ff')),
      brightCyan: str('brightCyan', '#55ffff'),
      brightWhite: str('brightWhite', '#ffffff')
    }
    out.push({
      id: slugifySchemeId(name),
      name,
      appearance: isLightHex(bg) ? 'light' : 'dark',
      builtIn: false,
      palette
    })
  }
  return out
}

export function exportWindowsTerminalScheme(scheme: ColorScheme): Record<string, string> {
  const p = scheme.palette
  return {
    name: scheme.name,
    background: p.background,
    foreground: p.foreground,
    cursorColor: p.cursor,
    selectionBackground: p.selectionBackground,
    black: p.black,
    red: p.red,
    green: p.green,
    yellow: p.yellow,
    blue: p.blue,
    purple: p.magenta,
    cyan: p.cyan,
    white: p.white,
    brightBlack: p.brightBlack,
    brightRed: p.brightRed,
    brightGreen: p.brightGreen,
    brightYellow: p.brightYellow,
    brightBlue: p.brightBlue,
    brightPurple: p.brightMagenta,
    brightCyan: p.brightCyan,
    brightWhite: p.brightWhite
  }
}

/** Import Ghostty theme text (`palette = 0=#...`, `background = #...`, etc.). */
export function importGhosttyScheme(text: string, name: string): ColorScheme | null {
  const base: TerminalPalette = { ...BYNDERY_DARK }
  let hits = 0
  const ansiMap = ANSI_KEYS
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#[^0-9a-fA-F].*$/, '').trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (key === 'palette') {
      const m = /^(\d+)\s*=\s*(#[0-9a-fA-F]{6})/.exec(val)
      if (m) {
        const idx = Number(m[1])
        if (idx >= 0 && idx < 16) {
          base[ansiMap[idx]] = m[2]
          hits++
        }
      }
    } else if (key === 'background' && /^#[0-9a-fA-F]{6}$/.test(val)) { base.background = val; hits++ }
    else if (key === 'foreground' && /^#[0-9a-fA-F]{6}$/.test(val)) { base.foreground = val; hits++ }
    else if (key === 'cursor-color' && /^#[0-9a-fA-F]{6}$/.test(val)) { base.cursor = val; hits++ }
    else if (key === 'cursor-text' && /^#[0-9a-fA-F]{6}$/.test(val)) { base.cursorAccent = val; hits++ }
    else if (key === 'selection-background' && /^#[0-9a-fA-F]{6}$/.test(val)) { base.selectionBackground = val; hits++ }
  }
  if (hits < 3) return null
  return {
    id: slugifySchemeId(name),
    name,
    appearance: isLightHex(base.background) ? 'light' : 'dark',
    builtIn: false,
    palette: base
  }
}

/** Import an iTerm2 `.itermcolors` XML plist file. */
export function importItermColors(xml: string, name: string): ColorScheme | null {
  const base: TerminalPalette = { ...BYNDERY_DARK }
  const keyMap: Record<string, keyof TerminalPalette> = {
    'Background Color': 'background',
    'Foreground Color': 'foreground',
    'Cursor Color': 'cursor',
    'Cursor Text Color': 'cursorAccent',
    'Selection Color': 'selectionBackground',
    'Ansi 0 Color': 'black', 'Ansi 1 Color': 'red', 'Ansi 2 Color': 'green', 'Ansi 3 Color': 'yellow',
    'Ansi 4 Color': 'blue', 'Ansi 5 Color': 'magenta', 'Ansi 6 Color': 'cyan', 'Ansi 7 Color': 'white',
    'Ansi 8 Color': 'brightBlack', 'Ansi 9 Color': 'brightRed', 'Ansi 10 Color': 'brightGreen', 'Ansi 11 Color': 'brightYellow',
    'Ansi 12 Color': 'brightBlue', 'Ansi 13 Color': 'brightMagenta', 'Ansi 14 Color': 'brightCyan', 'Ansi 15 Color': 'brightWhite'
  }
  const blockRe = /<key>([^<]+)<\/key>\s*<dict>([\s\S]*?)<\/dict>/g
  let hits = 0
  let m: RegExpExecArray | null
  while ((m = blockRe.exec(xml))) {
    const target = keyMap[m[1].trim()]
    if (!target) continue
    const body = m[2]
    const comp = (c: string) => {
      const r = new RegExp(`<key>${c} Component</key>\\s*<real>([^<]+)</real>`).exec(body)
      return r ? Math.max(0, Math.min(255, Math.round(parseFloat(r[1]) * 255))) : null
    }
    const r = comp('Red')
    const g = comp('Green')
    const b = comp('Blue')
    if (r == null || g == null || b == null) continue
    const hex = `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`
    base[target] = hex
    hits++
  }
  if (hits < 3) return null
  return {
    id: slugifySchemeId(name),
    name,
    appearance: isLightHex(base.background) ? 'light' : 'dark',
    builtIn: false,
    palette: base
  }
}
