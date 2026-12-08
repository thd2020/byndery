// Cohesive Lucide-style crisp inline SVG icon library for byndery.
// All icons draw on a 16x16 grid with 1.4px rounded strokes so chrome, tree,
// terminal, settings, and Markdown editor stay visually unified.

export const SVG_ICONS = {
  // Chrome & layout
  folder: '<path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h2.9l1.3 1.5h5.4A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8Z"/>',
  folderOpen: '<path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h2.9l1.3 1.5h5.1a1.2 1.2 0 0 1 1.1.8l-.9 6.3a1.2 1.2 0 0 1-1.2 1.1H3.2A1.2 1.2 0 0 1 2 11.5Z"/><path d="M2 6.8h12"/>',
  folderPlus: '<path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h2.9l1.3 1.5h5.4A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8Z"/><path d="M8 7v3.6M6.2 8.8h3.6"/>',
  folderUp: '<path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h2.9l1.3 1.5h5.4A1.2 1.2 0 0 1 14 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8Z"/><path d="M8 10.8V7m-1.8 1.7L8 7l1.8 1.7"/>',
  file: '<path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M9 2.5v3.5h3.5"/>',
  filePlus: '<path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M9 2.5v3.5h3.5M8 8.2v3.6M6.2 10h3.6"/>',
  fileCode: '<path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M6.4 8.5 5 10l1.4 1.5m3.2-3L11 10l-1.4 1.5"/>',
  fileMd: '<path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M5.2 11.2V8.2l1.6 1.8 1.6-1.8v3m2.2-1.2v-1.8m-1 1 1 1 1-1"/>',
  fileJson: '<path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M6.2 8.2c-.6 0-.8.3-.8.8v.6c0 .4-.4.6-.7.6.3 0 .7.2.7.6v.6c0 .5.2.8.8.8m3.6-4c.6 0 .8.3.8.8v.6c0 .4.4.6.7.6-.3 0-.7.2-.7.6v.6c0 .5-.2.8-.8.8"/>',
  fileImage: '<rect x="2.5" y="3" width="11" height="10" rx="1.4"/><circle cx="5.8" cy="6.2" r="1"/><path d="m13.5 10.2-3-3-4.8 4.8"/>',
  fileConfig: '<path d="M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><circle cx="8" cy="10" r="1.6"/>',

  // Shells & terminal
  terminal: '<rect x="2" y="3" width="12" height="10" rx="1.8"/><path d="m5 6.8 2.4 2L5 10.8m3.5 0h2.8"/>',
  shellZsh: '<rect x="2" y="3" width="12" height="10" rx="1.8"/><path d="m4.8 6.5 2.4 1.8-2.4 1.8m3.5-.3h3"/>',
  shellPwsh: '<rect x="2" y="3" width="12" height="10" rx="1.8"/><path d="m5.4 6.2 2.6 2-2.6 2m2.8 0h2.4"/>',
  shellCmd: '<rect x="2" y="3" width="12" height="10" rx="1.8"/><path d="M4.8 6.5v3m0-3h1.6m1.8 3h3"/>',
  shellWsl: '<circle cx="8" cy="8" r="5.5"/><path d="M2.8 8h10.4M8 2.5c1.8 1.6 2.5 3.6 2.5 5.5S9.8 11.9 8 13.5C6.2 11.9 5.5 9.9 5.5 8S6.2 4.1 8 2.5Z"/>',
  splitH: '<rect x="2" y="3" width="12" height="10" rx="1.6"/><path d="M8 3v10"/>',
  splitV: '<rect x="2" y="3" width="12" height="10" rx="1.6"/><path d="M2 8h12"/>',
  zoom: '<path d="M3 6V3h3m4 0h3v3m0 4v3h-3m-4 0H3v-3"/>',
  bell: '<path d="M8 2.2a3.5 3.5 0 0 0-3.5 3.5c0 3-1.2 4.1-1.5 4.5h10c-.3-.4-1.5-1.5-1.5-4.5A3.5 3.5 0 0 0 8 2.2Z"/><path d="M6.7 12.2a1.4 1.4 0 0 0 2.6 0"/>',

  // Actions & UI
  plus: '<path d="M8 3v10M3 8h10"/>',
  close: '<path d="m4.2 4.2 7.6 7.6m0-7.6-7.6 7.6"/>',
  chevronRight: '<path d="m6 4 4 4-4 4"/>',
  chevronDown: '<path d="m4 6 4 4 4-4"/>',
  chevronUp: '<path d="m4 10 4-4 4 4"/>',
  arrowUp: '<path d="M8 12.5V3.5M4.5 7 8 3.5 11.5 7"/>',
  arrowLeft: '<path d="M12.5 8H3.5M7 4.5 3.5 8 7 11.5"/>',
  arrowRight: '<path d="M3.5 8h9M9 4.5 12.5 8 9 11.5"/>',
  arrowUpRight: '<path d="M5 11 11 5M6 5h5v5"/>',
  search: '<circle cx="7" cy="7" r="4.3"/><path d="m10.4 10.4 3.1 3.1"/>',
  settings: '<circle cx="8" cy="8" r="2.2"/><path d="M8 2v1.6m0 8.8V14M2 8h1.6m8.8 0H14m-10.2-4.2 1.1 1.1m6.2 6.2 1.1 1.1m0-8.4-1.1 1.1m-6.2 6.2-1.1 1.1"/>',
  sync: '<path d="M12.5 6.5A4.7 4.7 0 0 0 4 5.2M3.5 9.5A4.7 4.7 0 0 0 12 10.8"/><path d="M12.8 3.8v2.9H10M3.2 12.2V9.3H6"/>',
  pin: '<path d="M9.6 2.6 13.4 6.4l-2 2-1.8-.4-2.4 2.4.6 2-1.2 1.2-2.2-2.2-2.2 2.2 2.2-2.2-2.2-2.2 1.2-1.2 2 .6 2.4-2.4-.4-1.8Z"/>',
  gitBranch: '<circle cx="5" cy="4" r="1.5"/><circle cx="5" cy="12" r="1.5"/><circle cx="11.5" cy="6" r="1.5"/><path d="M5 5.5v5m6.5-3a3 3 0 0 1-3 3H5"/>',
  diff: '<path d="M5 3.5v4M3 5.5h4M3 11.5h4M10 4.5h3M10 8h3M10 11.5h3"/>',
  check: '<path d="m3.5 8.3 3 3 6-6.6"/>',
  undo: '<path d="M4 6.5h5.5a3 3 0 1 1 0 6H7"/><path d="M6.2 4 3.5 6.5 6.2 9"/>',
  copy: '<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.2"/><path d="M3.5 10.5H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h6.5a1 1 0 0 1 1 1v.5"/>',
  trash: '<path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2"/>',
  download: '<path d="M8 2.5v7.8m-3-2.8 3 3 3-3M3 13h10"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.4-3.5L13 6m0-3v3h-3"/>',
  sparkle: '<path d="m8 2 1.4 4.1L13.5 7.5 9.4 8.9 8 13l-1.4-4.1L2.5 7.5l4.1-1.4Z"/>',
  plug: '<path d="M6 2.5v3m4-3v3M4.5 5.5h7v2.3a3.5 3.5 0 0 1-7 0V5.5ZM8 11.3V14"/>',
  package: '<path d="m8 2 5 2.6v6.8L8 14l-5-2.6V4.6L8 2Z"/><path d="M3 4.6 8 7.2l5-2.6M8 7.2V14"/>',
  palette: '<circle cx="8" cy="8" r="5.6"/><circle cx="6" cy="6.2" r=".7" fill="currentColor"/><circle cx="9.6" cy="5.8" r=".7" fill="currentColor"/><circle cx="5.6" cy="9.4" r=".7" fill="currentColor"/><circle cx="10.2" cy="9.2" r="1.1"/>',
  keyboard: '<rect x="2" y="4" width="12" height="8" rx="1.4"/><path d="M4.5 7h1m2 0h1m2 0h1M5 9.5h6"/>',
  clock: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2.2 1.4"/>',
  sliders: '<path d="M3 4.5h10M3 8h10M3 11.5h10"/><circle cx="6" cy="4.5" r="1.3" fill="var(--bg)"/><circle cx="10.5" cy="8" r="1.3" fill="var(--bg)"/><circle cx="5.5" cy="11.5" r="1.3" fill="var(--bg)"/>',
  font: '<path d="M3.5 12.5 7.6 3.5h.8l4.1 9M5 9.5h6"/>',
  image: '<rect x="2.2" y="3" width="11.6" height="10" rx="1.5"/><circle cx="5.7" cy="6.2" r="1"/><path d="m13.5 10.5-3.2-3.2-4.6 4.7"/>',
  // Layout mode icons
  layoutWorkspace: '<rect x="2" y="3" width="12" height="10" rx="1.4"/><path d="M5.5 3v10M10.5 3v10"/>',
  layoutTerminal: '<rect x="2" y="3" width="12" height="10" rx="1.4"/><path d="m5 6.8 2.2 1.8L5 10.4m3.2 0h2.5"/>',
  layoutReader: '<rect x="2" y="3" width="12" height="10" rx="1.4"/><path d="M5.5 3v10M7.6 6.2h4.2M7.6 8.5h4.2M7.6 10.8h2.8"/>',
  layoutCompanion: '<rect x="4" y="2.2" width="8" height="11.6" rx="1.4"/><path d="M4 6h8M6 8.6h4M6 10.8h3"/>',
  // Editor / Markdown toolbar
  eye: '<path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4Z"/><circle cx="8" cy="8" r="1.8"/>',
  code: '<path d="m5.5 5-3 3 3 3m5-6 3 3-3 3M9 3.5l-2 9"/>',
  columns: '<rect x="2" y="3" width="12" height="10" rx="1.4"/><path d="M8 3v10"/>',
  outline: '<path d="M3 4.5h10M5.5 8h7.5M5.5 11.5h7.5M3 8h.8M3 11.5h.8"/>',
  bold: '<path d="M4.5 3.5h4a2.2 2.2 0 0 1 0 4.4h-4Zm0 4.4h4.5a2.3 2.3 0 0 1 0 4.6H4.5Z"/>',
  italic: '<path d="M6.5 3.5h4.5M5 12.5h4.5M8.8 3.5 7.2 12.5"/>',
  strike: '<path d="M3 8h10M10.5 5.2c0-1.1-1-1.8-2.5-1.8s-2.5.7-2.5 1.8c0 2.5 5.2 1.5 5.2 4.6 0 1.3-1.1 2.2-2.7 2.2-1.7 0-2.8-.8-2.8-2"/>',
  link: '<path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l1.8-1.8a2.6 2.6 0 0 0-3.7-3.7l-1 1"/><path d="M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.7 8.6a2.6 2.6 0 0 0 3.7 3.7l1-1"/>',
  table: '<rect x="2" y="3" width="12" height="10" rx="1.3"/><path d="M2 6.5h12M2 9.8h12M6.2 3v10M10 3v10"/>',
  quote: '<path d="M3.5 6.5h3v3.2a2 2 0 0 1-2 2M9.5 6.5h3v3.2a2 2 0 0 1-2 2"/>',
  list: '<path d="M6 4.5h7M6 8h7M6 11.5h7M3 4.5h.6M3 8h.6M3 11.5h.6"/>',
  checklist: '<path d="m3 4.8 1 1 2-2M8 4.8h5M3 10.8l1 1 2-2M8 10.8h5"/>',
  math: '<path d="M12.5 3.5h-8l4 4.5-4 4.5h8"/>',
  diagram: '<rect x="2.2" y="2.5" width="4.4" height="3.2" rx=".8"/><rect x="9.4" y="10.3" width="4.4" height="3.2" rx=".8"/><path d="M6.6 4.1h2.2a1.5 1.5 0 0 1 1.5 1.5v4.7"/>',
  callout: '<circle cx="8" cy="8" r="5.5"/><path d="M8 7.5v3.2M8 5.2h.01"/>',
  grip: '<circle cx="6" cy="4.5" r=".9" fill="currentColor"/><circle cx="10" cy="4.5" r=".9" fill="currentColor"/><circle cx="6" cy="8" r=".9" fill="currentColor"/><circle cx="10" cy="8" r=".9" fill="currentColor"/><circle cx="6" cy="11.5" r=".9" fill="currentColor"/><circle cx="10" cy="11.5" r=".9" fill="currentColor"/>',
  external: '<path d="M9.5 3H13v3.5M13 3 7.5 8.5M11.5 9v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h3"/>',
  externalLink: '<path d="M9.5 3H13v3.5M13 3 7.5 8.5M11.5 9v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h3"/>',
  shield: '<path d="M8 1.8 13.2 4v3.8c0 3.2-2.2 5.3-5.2 6.4-3-1.1-5.2-3.2-5.2-6.4V4L8 1.8Z"/>',
  edit: '<path d="M11.2 2.8a1.5 1.5 0 0 1 2.1 2.1L6 12.2l-3.2.8.8-3.2 7.6-7Z"/><path d="m9.8 4.2 2 2"/>',
  info: '<circle cx="8" cy="8" r="5.5"/><path d="M8 7.5v3.2M8 5.2h.01"/>',
  scissors: '<circle cx="4.5" cy="4.8" r="1.7"/><circle cx="4.5" cy="11.2" r="1.7"/><path d="M13.5 3.5 6 10M6 6l7.5 6.5"/>',
  clipboard: '<rect x="3.5" y="3.5" width="9" height="10.5" rx="1.4"/><path d="M6 3.5V2.8A1.2 1.2 0 0 1 7.2 1.6h1.6A1.2 1.2 0 0 1 10 2.8v.7H6Z"/>',
  rotateCcw: '<path d="M3 8a5 5 0 1 0 1.4-3.5L3 6m0-3v3h3"/>',
  sidebar: '<rect x="2" y="3" width="12" height="10" rx="1.4"/><path d="M6 3v10"/>',
  warning: '<path d="M8 2.5 14 13H2L8 2.5Z"/><path d="M8 6.5v3M8 11.2h.01"/>',
  more: '<circle cx="4" cy="8" r="1" fill="currentColor"/><circle cx="8" cy="8" r="1" fill="currentColor"/><circle cx="12" cy="8" r="1" fill="currentColor"/>',
  export: '<path d="M8 10.5V2.8m-3 2.8 3-3 3 3M3 10.5v2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2"/>',
  minimize: '<path d="M3.5 8h9"/>',
  maximize: '<rect x="3.5" y="3.5" width="9" height="9" rx="1"/>',
  restore: '<path d="M5.5 5.5v-2h7v7h-2"/><rect x="3.5" y="5.5" width="7" height="7" rx="1"/>',
  windowNew: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 6h12M8 8v3.5M6.2 9.8h3.6"/>'
} as const

export type IconName = keyof typeof SVG_ICONS

export function svgIcon(name: IconName, cls = 'ic'): SVGSVGElement {
  const t = document.createElement('template')
  t.innerHTML = `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SVG_ICONS[name]}</svg>`
  return t.content.firstElementChild as SVGSVGElement
}

export function fileIconFor(name: string, isDir: boolean, isOpen = false): IconName {
  if (isDir) return isOpen ? 'folderOpen' : 'folder'
  const lower = name.toLowerCase()
  const ext = lower.includes('.') ? lower.split('.').pop() ?? '' : ''
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'fileMd'
  if (ext === 'json' || ext === 'jsonc' || ext === 'toml' || ext === 'yaml' || ext === 'yml') return 'fileJson'
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'avif', 'bmp'].includes(ext)) return 'fileImage'
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'rs', 'py', 'go', 'c', 'cpp', 'h', 'hpp', 'java', 'cs', 'rb', 'php', 'sh', 'zsh', 'bash', 'ps1', 'css', 'scss', 'html', 'sql'].includes(ext)) return 'fileCode'
  if (['env', 'ini', 'cfg', 'conf', 'lock'].includes(ext) || lower.startsWith('.')) return 'fileConfig'
  return 'file'
}

export function hasIcon(name: string): name is IconName {
  return Object.prototype.hasOwnProperty.call(SVG_ICONS, name)
}

export function shellIconFor(kind: string): IconName {
  const k = kind.trim()
  if (k === 'zsh') return 'shellZsh'
  if (k === 'pwsh' || k === 'powershell') return 'shellPwsh'
  if (k === 'cmd') return 'shellCmd'
  if (k === 'wsl') return 'shellWsl'
  if (k === 'bash' || k === 'sh' || k === 'fish' || k === 'nu') return 'terminal'
  if (k && hasIcon(k)) return k
  return 'terminal'
}

export function profileIconFor(profile: { icon?: string; shellKind?: string } | null | undefined): IconName {
  if (!profile) return 'terminal'
  const raw = profile.icon?.trim()
  if (raw) return shellIconFor(raw)
  return shellIconFor(profile.shellKind ?? '')
}
