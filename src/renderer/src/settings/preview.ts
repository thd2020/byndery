import { allSchemes, contrastRatio, resolveSchemePalette, type ColorScheme, type TerminalPalette } from '../../../shared/schemes'
import type {
  MarkdownViewMode,
  Profile,
  Settings,
  SettingsState,
  TerminalSettings
} from '../../../shared/settings'
import { api, h } from '../bridge'
import { shellIconFor, svgIcon, type IconName } from '../icons'
import {
  computeSurfaceAlpha,
  escapeCssUrl,
  hexWithAlpha,
  isDark,
  resolveBackgroundGradientCss,
  resolveBackgroundImageUrl,
  resolveEffectiveMaterial
} from '../theme'

export type PreviewMode = 'terminal' | 'markdown'

export interface PreviewContext {
  state: SettingsState
  profile: Profile | null
  /** Optional temporary scheme override while browsing/editing in Color Schemes. */
  previewScheme?: ColorScheme | null
  /** Optional temporary palette override while dragging color pickers. */
  previewPalette?: TerminalPalette | null
}

const GENERIC_FONTS = new Set(['monospace', 'ui-monospace', 'sans-serif', 'serif', 'system-ui', 'cursive', 'fantasy'])

const MARKDOWN_VIEW_LABELS: Record<MarkdownViewMode, string> = {
  visual: 'Visual',
  split: 'Split',
  source: 'Source'
}

const MIN_CURSOR_CONTRAST = 4.5
const MAX_UNFOCUSED_DIM = 0.35
const DEFAULT_DARK_ACCENT = '#2bb68b'
const DEFAULT_LIGHT_ACCENT = '#1d9470'

/** Formats a single font name or comma-separated CSS font stack safely. */
export function formatFontStackCss(raw: string, fallbacks: string[] = []): string {
  const parts = [
    ...raw
      .split(',')
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean),
    ...fallbacks
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean)
  ]
  const seen = new Set<string>()
  const out: string[] = []
  for (const f of parts) {
    const low = f.toLowerCase()
    if (seen.has(low)) continue
    seen.add(low)
    if (GENERIC_FONTS.has(low) || low.startsWith('var(')) {
      out.push(f)
    } else if (f.includes(' ') || !/^[a-z-]+$/i.test(f)) {
      out.push(`"${f.replace(/"/g, '\\"')}"`)
    } else {
      out.push(f)
    }
  }
  return out.join(', ')
}

/** Resolves profile icons including custom non-shell icons (`code`, `sparkle`, `package`). */
export function profileIconName(icon?: string, shellKind?: string): IconName {
  const k = (icon || '').trim()
  if (k === 'code' || k === 'sparkle' || k === 'package') return k
  if (k === 'bash' || k === 'terminal') return 'terminal'
  return shellIconFor(k || shellKind || 'terminal')
}

function resolvePreviewAccent(raw: string | undefined, dark: boolean): string {
  const trimmed = (raw || '').trim()
  if (!trimmed || trimmed.toLowerCase() === DEFAULT_DARK_ACCENT) {
    return dark ? DEFAULT_DARK_ACCENT : DEFAULT_LIGHT_ACCENT
  }
  return trimmed
}

/**
 * Sticky right-hand Live Terminal & Markdown Specimen preview panel.
 * Updates DOM properties and CSS custom properties inside a single
 * requestAnimationFrame so dragging sliders and color pickers stays smooth.
 */
export class SettingsPreview {
  readonly el = h('aside', 'st-preview')
  private mode: PreviewMode = 'terminal'
  private userPinnedMode = false
  private raf = 0
  private pending: PreviewContext | null = null

  private tabTerm: HTMLButtonElement
  private tabMd: HTMLButtonElement
  private contextPill = h('div', 'st-prev-context')

  // Terminal specimen elements
  private termStage = h('div', 'st-prev-stage')
  private termWindow = h('div', 'st-prev-win')
  private termTabBar = h('div', 'st-prev-tabbar')
  private termTabDot = h('span', 'st-prev-tabdot')
  private termTabIconSlot = h('span', 'st-prev-tabicon')
  private termTabTitle = h('span', 'st-prev-tabtitle')
  private termViewport = h('div', 'st-prev-term-vp')
  private termBgGradient = h('div', 'st-prev-bg-gradient')
  private termBgImg = h('img', 'st-prev-bgimg')
  private termBgTile = h('div', 'st-prev-bgtile')
  private termBgScrim = h('div', 'st-prev-bg-scrim')
  private termSurface = h('div', 'st-prev-surface')
  private termPrompt = h('div', 'st-prev-line st-prev-prompt')
  private termOut1 = h('div', 'st-prev-line')
  private termOut2 = h('div', 'st-prev-line')
  private termOut3 = h('div', 'st-prev-line')
  private termSelectLine = h('div', 'st-prev-line')
  private termCursorLine = h('div', 'st-prev-line st-prev-cursor-line')
  private termCursorEl = h('span', 'st-prev-cursor')
  private termSplitDim = h('div', 'st-prev-split-dim')
  private termAnsiBar = h('div', 'st-prev-ansi-bar')
  private termAnsiChips: HTMLElement[] = []
  private termMeta = h('div', 'st-prev-meta')

  // Markdown specimen elements (Visual, Split, and Source views)
  private mdStage = h('div', 'st-prev-stage')
  private mdCard = h('div', 'st-prev-md-card')
  private mdModeBadge = h('span', 'st-prev-md-badge')
  private mdMeasureBadge = h('span', 'st-prev-md-badge')
  private mdBody = h('div', 'st-prev-md-body')
  private mdSourcePane = h('div', 'st-prev-md-source')
  private mdSourceNums = h('div', 'st-prev-md-linenums')
  private mdSourceCode = h('div', 'st-prev-md-srctext')
  private mdVisualPane = h('div', 'st-prev-md-visual')
  private mdArticle = h('div', 'st-prev-md-article')
  private mdLeadPara!: HTMLElement
  private mdCodeBlock = h('pre', 'st-prev-md-code')
  private mdCodeNums = h('div', 'st-prev-md-linenums')
  private mdCodeText = h('code', 'st-prev-md-codetext')
  private mdMeta = h('div', 'st-prev-meta')

  constructor() {
    this.el.setAttribute('aria-label', 'Live preview')

    const header = h('div', 'st-prev-head')
    const seg = h('div', 'st-prev-tabs')
    seg.setAttribute('role', 'tablist')

    this.tabTerm = h('button', 'st-prev-tab active', 'Terminal')
    this.tabTerm.type = 'button'
    this.tabTerm.setAttribute('role', 'tab')
    this.tabTerm.setAttribute('aria-selected', 'true')
    this.tabTerm.addEventListener('click', () => {
      this.userPinnedMode = true
      this.setMode('terminal')
    })

    this.tabMd = h('button', 'st-prev-tab', 'Markdown')
    this.tabMd.type = 'button'
    this.tabMd.setAttribute('role', 'tab')
    this.tabMd.setAttribute('aria-selected', 'false')
    this.tabMd.addEventListener('click', () => {
      this.userPinnedMode = true
      this.setMode('markdown')
    })

    seg.append(this.tabTerm, this.tabMd)
    header.append(seg, this.contextPill)

    this.buildTerminalSpecimen()
    this.buildMarkdownSpecimen()
    this.mdStage.hidden = true

    this.el.append(header, this.termStage, this.mdStage)
  }

  private buildTerminalSpecimen(): void {
    const dots = h('div', 'st-prev-dots')
    dots.append(h('span'), h('span'), h('span'))

    const activeTab = h('div', 'st-prev-tabpill')
    activeTab.append(this.termTabDot, this.termTabIconSlot, this.termTabTitle)
    this.termTabBar.append(dots, activeTab)

    this.termBgGradient.hidden = true
    this.termBgImg.alt = ''
    this.termBgImg.hidden = true
    this.termBgImg.addEventListener('error', () => {
      this.termBgImg.hidden = true
    })
    this.termBgTile.hidden = true
    this.termBgScrim.hidden = true

    this.termViewport.append(
      this.termBgGradient,
      this.termBgImg,
      this.termBgTile,
      this.termBgScrim,
      this.termSurface
    )
    this.termSurface.append(
      this.termPrompt,
      this.termOut1,
      this.termOut2,
      this.termOut3,
      this.termSelectLine,
      this.termCursorLine,
      this.termSplitDim
    )

    for (let i = 0; i < 16; i++) {
      const chip = h('span', 'st-prev-ansi-chip')
      this.termAnsiChips.push(chip)
      this.termAnsiBar.append(chip)
    }

    this.termWindow.append(this.termTabBar, this.termViewport, this.termAnsiBar)
    this.termStage.append(this.termWindow, this.termMeta)
  }

  private buildMarkdownSpecimen(): void {
    const mentionShortcut = api.platform === 'darwin' ? '⌘L' : 'Ctrl+L'
    const bar = h('div', 'st-prev-md-bar')
    bar.append(h('span', 'st-prev-md-file', 'README.md'), this.mdModeBadge, this.mdMeasureBadge)

    // Raw Markdown Source pane (used in both 'source' and 'split' views)
    const srcLines: HTMLElement[] = [
      this.makeSourceLine([h('span', 'st-md-tok-h', '# Workspace Notes')]),
      this.makeSourceLine([]),
      this.makeSourceLine([
        document.createTextNode('Keep '),
        h('span', 'st-md-tok-b', '**prompts**'),
        document.createTextNode(', notes, and '),
        h('span', 'st-md-tok-c', '`PATH`'),
        document.createTextNode(' tidy.')
      ]),
      this.makeSourceLine([]),
      this.makeSourceLine([h('span', 'st-md-tok-q', '> [!TIP]')]),
      this.makeSourceLine([h('span', 'st-md-tok-q', `> Press ${mentionShortcut} to mention lines.`)]),
      this.makeSourceLine([]),
      this.makeSourceLine([h('span', 'st-md-tok-f', '```ts')]),
      this.makeSourceLine([document.createTextNode('const fn = (a, b) => a !== b')]),
      this.makeSourceLine([document.createTextNode('export const ready = true')]),
      this.makeSourceLine([h('span', 'st-md-tok-f', '```')])
    ]
    this.mdSourceNums.textContent = srcLines.map((_, idx) => String(idx + 1)).join('\n')
    this.mdSourceCode.append(...srcLines)
    this.mdSourcePane.append(this.mdSourceNums, this.mdSourceCode)

    // Rendered visual pane (used in both 'visual' and 'split' views)
    const h1 = h('div', 'st-prev-md-h1', 'Workspace Notes')
    this.mdLeadPara = h('p', 'st-prev-md-p')
    this.mdLeadPara.append(
      document.createTextNode('Keep '),
      h('strong', '', 'prompts'),
      document.createTextNode(', notes, and '),
      h('code', 'st-prev-md-inline', 'PATH'),
      document.createTextNode(' tidy.')
    )

    const callout = h('div', 'st-prev-md-callout')
    callout.append(
      h('div', 'st-prev-md-callout-title', 'TIP'),
      h('div', 'st-prev-md-callout-body', `Press ${mentionShortcut} to mention lines.`)
    )

    this.mdCodeNums.textContent = '1\n2'
    this.mdCodeText.textContent = 'const fn = (a, b) => a !== b\nexport const ready = true'
    this.mdCodeBlock.append(this.mdCodeNums, this.mdCodeText)

    this.mdArticle.append(h1, this.mdLeadPara, callout, this.mdCodeBlock)
    this.mdVisualPane.append(this.mdArticle)

    this.mdBody.append(this.mdSourcePane, this.mdVisualPane)
    this.mdCard.append(bar, this.mdBody)
    this.mdStage.append(this.mdCard, this.mdMeta)
  }

  private makeSourceLine(nodes: (Node | string)[]): HTMLElement {
    const line = h('div', 'st-prev-md-srcline')
    if (nodes.length === 0) {
      line.textContent = '\u00a0'
    } else {
      for (const n of nodes) {
        line.append(typeof n === 'string' ? document.createTextNode(n) : n)
      }
    }
    return line
  }

  setVisible(visible: boolean): void {
    this.el.hidden = !visible
  }

  suggestMode(mode: PreviewMode): void {
    if (!this.userPinnedMode) this.setMode(mode)
  }

  resetUserPin(): void {
    this.userPinnedMode = false
  }

  setMode(mode: PreviewMode): void {
    this.mode = mode
    this.tabTerm.classList.toggle('active', mode === 'terminal')
    this.tabTerm.setAttribute('aria-selected', String(mode === 'terminal'))
    this.tabMd.classList.toggle('active', mode === 'markdown')
    this.tabMd.setAttribute('aria-selected', String(mode === 'markdown'))
    this.termStage.hidden = mode !== 'terminal'
    this.mdStage.hidden = mode !== 'markdown'
    if (this.pending) this.scheduleRender()
  }

  update(ctx: PreviewContext): void {
    this.pending = ctx
    this.scheduleRender()
  }

  private scheduleRender(): void {
    if (this.raf) return
    this.raf = requestAnimationFrame(() => {
      this.raf = 0
      if (this.pending) this.renderNow(this.pending)
    })
  }

  private renderNow(ctx: PreviewContext): void {
    const { state, profile, previewScheme, previewPalette } = ctx
    const eff = state.effective
    const termCfg: TerminalSettings = profile ?? eff.profileDefaults

    const dark = eff.general.theme === 'dark' ? true : eff.general.theme === 'light' ? false : isDark()
    const effectiveSchemeId =
      (dark ? termCfg.darkColorScheme : termCfg.lightColorScheme)?.trim() ||
      termCfg.colorScheme ||
      'byndery'

    let palette: TerminalPalette
    if (previewPalette) {
      palette = previewPalette
    } else if (previewScheme) {
      palette =
        previewScheme.appearance === 'adaptive' && !dark && previewScheme.lightPalette
          ? previewScheme.lightPalette
          : previewScheme.palette
    } else {
      palette = resolveSchemePalette(effectiveSchemeId, dark, eff.schemes, termCfg.customColors)
      if (termCfg.cursorColor?.trim()) palette.cursor = termCfg.cursorColor.trim()
    }

    const schemeObj = previewScheme ?? allSchemes(eff.schemes).find((s) => s.id === effectiveSchemeId)
    const schemeLabel = schemeObj?.name || effectiveSchemeId
    const profLabel = profile ? profile.name : 'Profile Defaults'
    const viewLabel = MARKDOWN_VIEW_LABELS[eff.editor.defaultMarkdownView] ?? eff.editor.defaultMarkdownView
    this.contextPill.textContent =
      this.mode === 'terminal' ? `${profLabel} · ${schemeLabel}` : `Markdown · ${viewLabel}`

    this.renderTerminal(eff, profile, termCfg, palette, dark)
    this.renderMarkdown(eff, dark)
  }

  private renderTerminal(
    eff: Settings,
    profile: Profile | null,
    cfg: TerminalSettings,
    p: TerminalPalette,
    dark: boolean
  ): void {
    const win = eff.window
    const effMat = resolveEffectiveMaterial(win.material)
    const supportsTranslucency = api.platform === 'win32' || api.platform === 'darwin'
    const bgAlpha = supportsTranslucency ? computeSurfaceAlpha(win.material, win.opacity, 'terminal') : 1
    const tabAlpha = supportsTranslucency ? computeSurfaceAlpha(win.material, win.opacity, 'titlebar') : 1
    const translucent = supportsTranslucency && (effMat !== 'solid' || bgAlpha < 0.99)
    const showSheen = translucent && effMat !== 'solid' && win.glassSheen !== false

    this.termWindow.classList.toggle('translucent', translucent)
    this.termWindow.dataset.material = effMat
    this.termWindow.dataset.sheen = showSheen ? '1' : '0'
    this.termWindow.dataset.density = win.tabBarDensity

    const accent = resolvePreviewAccent(profile?.accent || eff.general.accentColor, dark)
    this.termWindow.style.setProperty('--accent', accent)
    this.termTabDot.style.background = accent
    this.termTabIconSlot.replaceChildren(svgIcon(profileIconName(profile?.icon, profile?.shellKind ?? 'zsh'), 'st-ic-xs'))
    this.termTabTitle.textContent = profile?.name ?? 'Terminal'

    // Translucent tab bar matching runtime chrome surface alpha
    if (translucent) {
      const chromeBase = dark ? '#17171a' : '#f3f1ed'
      this.termTabBar.style.background = hexWithAlpha(chromeBase, tabAlpha)
    } else {
      this.termTabBar.style.background = ''
    }

    // Background transparency + material hint (surface only, text stays 100% opaque)
    this.termViewport.style.background = translucent ? hexWithAlpha(p.background, bgAlpha) : p.background
    this.termViewport.style.color = p.foreground

    // Background source (None | Gradient | Image)
    const bg = cfg.background
    const bgMode = bg.mode || (bg.image?.trim() ? 'image' : 'none')
    const resolvedImgUrl = bgMode === 'image' ? resolveBackgroundImageUrl(bg.image) : null
    if (bgMode === 'gradient') {
      this.termBgGradient.hidden = false
      this.termBgGradient.style.backgroundImage = resolveBackgroundGradientCss(bg)
      const gradAlpha = Number.isFinite(bg.gradientOpacity) ? Math.max(0, Math.min(1, bg.gradientOpacity)) : 0.45
      this.termBgGradient.style.opacity = String(gradAlpha)
      this.termBgImg.hidden = true
      this.termBgImg.dataset.src = ''
      this.termBgTile.hidden = true
      this.termBgScrim.hidden = true
    } else if (resolvedImgUrl) {
      this.termBgGradient.hidden = true
      const url = resolvedImgUrl
      const opacity = String(Math.max(0, Math.min(1, Number.isFinite(bg.opacity) ? bg.opacity : 0.25)))
      const blur = Math.max(0, Math.min(32, Number.isFinite(bg.blur) ? bg.blur : 0))
      const overscan = blur > 0 ? Math.ceil(blur * 2.2) : 0
      const brightness = Math.max(0.2, Math.min(1.5, Number.isFinite(bg.brightness) ? bg.brightness : 1))
      const saturation = Math.max(0, Math.min(2, Number.isFinite(bg.saturation) ? bg.saturation : 1))

      const filterParts: string[] = []
      if (blur > 0) filterParts.push(`blur(${blur}px)`)
      if (Math.abs(brightness - 1) > 0.005) filterParts.push(`brightness(${brightness.toFixed(2)})`)
      if (Math.abs(saturation - 1) > 0.005) filterParts.push(`saturate(${saturation.toFixed(2)})`)
      const filterCss = filterParts.join(' ')
      const insetCss = `${-overscan}px`
      const sizeCss = overscan > 0 ? `calc(100% + ${overscan * 2}px)` : '100%'

      if (bg.stretch === 'tile') {
        this.termBgImg.hidden = true
        this.termBgTile.hidden = false
        this.termBgTile.style.backgroundImage = `url("${escapeCssUrl(url)}")`
        this.termBgTile.style.backgroundRepeat = 'repeat'
        this.termBgTile.style.backgroundPosition = alignToCss(bg.align)
        this.termBgTile.style.opacity = opacity
        this.termBgTile.style.filter = filterCss
        this.termBgTile.style.inset = insetCss
        this.termBgTile.style.width = sizeCss
        this.termBgTile.style.height = sizeCss
      } else {
        this.termBgTile.hidden = true
        if (this.termBgImg.dataset.src !== url) {
          this.termBgImg.dataset.src = url
          this.termBgImg.hidden = false
          this.termBgImg.src = url
        }
        this.termBgImg.style.opacity = opacity
        this.termBgImg.style.filter = filterCss
        this.termBgImg.style.inset = insetCss
        this.termBgImg.style.width = sizeCss
        this.termBgImg.style.height = sizeCss
        this.termBgImg.style.objectFit = bg.stretch === 'center' ? 'none' : bg.stretch
        this.termBgImg.style.objectPosition = bg.stretch === 'center' ? '50% 50%' : alignToCss(bg.align)
      }

      const scrim = Math.max(0, Math.min(0.85, Number.isFinite(bg.scrim) ? bg.scrim : 0))
      if (scrim > 0.005) {
        this.termBgScrim.hidden = false
        this.termBgScrim.style.background = hexWithAlpha(p.background, scrim)
      } else {
        this.termBgScrim.hidden = true
      }
    } else {
      this.termBgGradient.hidden = true
      this.termBgImg.dataset.src = ''
      this.termBgImg.hidden = true
      this.termBgTile.hidden = true
      this.termBgScrim.hidden = true
    }

    // Typography CSS variables
    const fontStack = formatFontStackCss(cfg.fontFamily, cfg.fallbackFonts ?? [])
    const previewSize = Math.max(10.5, Math.min(18, cfg.fontSize * 0.94))
    const pad = Math.max(8, Math.min(20, Math.round(cfg.padding * 0.85)))
    this.termSurface.style.fontFamily = fontStack || 'var(--font-mono)'
    this.termSurface.style.fontSize = `${previewSize.toFixed(1)}px`
    this.termSurface.style.lineHeight = String(cfg.lineHeight)
    this.termSurface.style.letterSpacing = `${cfg.letterSpacing}px`
    this.termSurface.style.fontWeight = String(cfg.fontWeight)
    this.termSurface.style.padding = `${pad}px`
    this.termSurface.style.fontVariantLigatures = cfg.ligatures ? 'normal' : 'none'
    this.termSurface.style.setProperty('--bold-weight', String(cfg.fontWeightBold))

    // Prompt line sample
    this.termPrompt.replaceChildren()
    if (cfg.promptStyle === 'rainbow') {
      const seg1 = h('span', 'st-prev-pill', ' ~/byndery ')
      seg1.style.background = p.blue
      seg1.style.color = p.background
      const seg2 = h('span', 'st-prev-pill', ' main ')
      seg2.style.background = p.green
      seg2.style.color = p.background
      const cmd = h('span', '', ' rg "=> !== ==="')
      cmd.style.color = p.foreground
      this.termPrompt.append(seg1, seg2, cmd)
    } else if (cfg.promptStyle === 'lean') {
      const dir = h('span', 'st-prev-bold', '~/byndery')
      dir.style.color = p.blue
      const br = h('span', '', ' main')
      br.style.color = p.brightBlack
      const sym = h('span', '', ' ❯ ')
      sym.style.color = p.green
      const cmd = h('span', '', 'rg "=> !== ==="')
      cmd.style.color = p.foreground
      this.termPrompt.append(dir, br, sym, cmd)
    } else if (cfg.promptStyle === 'starship') {
      const dir = h('span', 'st-prev-bold', 'byndery')
      dir.style.color = p.cyan
      const on = h('span', '', ' on ')
      on.style.color = p.brightBlack
      const br = h('span', 'st-prev-bold', 'main')
      br.style.color = p.magenta
      const sym = h('span', '', ' ❯ ')
      sym.style.color = p.green
      const cmd = h('span', '', 'rg "=> !== ==="')
      cmd.style.color = p.foreground
      this.termPrompt.append(dir, on, br, sym, cmd)
    } else if (cfg.promptStyle === 'none') {
      const sym = h('span', '', '$ ')
      sym.style.color = p.brightBlack
      const cmd = h('span', '', 'rg "=> !== ===" src/')
      cmd.style.color = p.foreground
      this.termPrompt.append(sym, cmd)
    } else {
      const arrow = h('span', '', '➜ ')
      arrow.style.color = p.green
      const dir = h('span', 'st-prev-bold', 'byndery')
      dir.style.color = p.blue
      const git = h('span', '', ' (main) ')
      git.style.color = p.yellow
      const cmd = h('span', '', 'rg "=> !== ==="')
      cmd.style.color = p.foreground
      this.termPrompt.append(arrow, dir, git, cmd)
    }

    // ANSI output lines
    this.termOut1.replaceChildren()
    const ok = h('span', 'st-prev-bold', '✓ ')
    ok.style.color = p.brightGreen
    const pathSpan = h('span', 'st-prev-underline', 'src/terminal.ts:42')
    pathSpan.style.color = p.cyan
    const matchSpan = h('span', '', '  a !== b && c >= 0')
    matchSpan.style.color = p.foreground
    this.termOut1.append(ok, pathSpan, matchSpan)

    this.termOut2.replaceChildren()
    const warn = h('span', '', '▲ ')
    warn.style.color = p.yellow
    const italic = h('span', 'st-prev-italic', '2 warnings')
    italic.style.color = p.brightYellow
    const err = h('span', '', ' · 0 errors')
    err.style.color = p.red
    this.termOut2.append(warn, italic, err)

    this.termOut3.replaceChildren()
    const dimLabel = h('span', '', '  ligatures: ')
    dimLabel.style.color = p.brightBlack
    const lig = h('span', '', '-> => !== === <= >=')
    lig.style.color = p.magenta
    this.termOut3.append(dimLabel, lig)

    this.termSelectLine.replaceChildren()
    const pre = h('span', '', '  selected: ')
    pre.style.color = p.brightBlack
    const sel = h('span', 'st-prev-sel', 'highlight token')
    sel.style.background = p.selectionBackground
    sel.style.color = p.foreground
    this.termSelectLine.append(pre, sel)

    // Cursor line with 4.5:1 contrast guard matching runtime pane.ts
    this.termCursorLine.replaceChildren()
    const p2 = h('span', '', '➜ ')
    p2.style.color = p.green
    const typed = h('span', '', 'git status ')
    typed.style.color = p.foreground
    let effectiveCursor = cfg.cursorColor?.trim() || p.cursor
    const curRatio = contrastRatio(effectiveCursor, p.background) ?? 0
    if (curRatio < MIN_CURSOR_CONTRAST) {
      effectiveCursor = p.foreground
    }
    this.termCursorEl.className = `st-prev-cursor style-${cfg.cursorStyle}${cfg.cursorBlink ? ' blink' : ''}`
    this.termCursorEl.style.setProperty('--cur', effectiveCursor)
    this.termCursorEl.style.setProperty('--cur-fg', p.background)
    this.termCursorEl.textContent = cfg.cursorStyle === 'block' ? ' ' : ''
    this.termCursorLine.append(p2, typed, this.termCursorEl)

    // Unfocused split pane dim preview strip (capped at 35% to match runtime)
    const splitDim = Math.max(0, Math.min(MAX_UNFOCUSED_DIM, Number.isFinite(cfg.unfocusedPaneDim) ? cfg.unfocusedPaneDim : 0))
    if (splitDim > 0.005) {
      this.termSplitDim.hidden = false
      this.termSplitDim.style.opacity = String(1 - splitDim)
      this.termSplitDim.style.borderTopColor = hexWithAlpha(p.foreground, 0.16)
      this.termSplitDim.textContent = `Inactive split (${Math.round(splitDim * 100)}% dimmed)`
    } else {
      this.termSplitDim.hidden = true
    }

    // 16 ANSI color chips
    const ansiVals = [
      p.black, p.red, p.green, p.yellow, p.blue, p.magenta, p.cyan, p.white,
      p.brightBlack, p.brightRed, p.brightGreen, p.brightYellow, p.brightBlue, p.brightMagenta, p.brightCyan, p.brightWhite
    ]
    for (let i = 0; i < 16; i++) {
      this.termAnsiChips[i].style.background = ansiVals[i]
    }
    this.termAnsiBar.style.background = translucent ? hexWithAlpha(p.background, Math.min(0.96, bgAlpha + 0.06)) : p.background

    // Metadata & contrast ratio pill
    const ratio = contrastRatio(p.foreground, p.background)
    const grade = ratio == null ? '' : ratio >= 7 ? 'AAA' : ratio >= 4.5 ? 'AA' : 'Low'
    const gradeCls = ratio == null ? '' : ratio >= 4.5 ? 'ok' : 'warn'
    this.termMeta.replaceChildren()
    this.termMeta.append(
      h('span', 'st-prev-stat', `${cfg.fontFamily} · ${cfg.fontSize}px`),
      h('span', 'st-prev-stat', `LH ${cfg.lineHeight.toFixed(2)}`)
    )
    if (ratio != null) {
      const badge = h('span', `st-prev-wcag ${gradeCls}`, `${ratio.toFixed(1)}:1 ${grade}`)
      badge.title = 'Contrast ratio between text foreground and background'
      this.termMeta.append(badge)
    }
  }

  private renderMarkdown(eff: Settings, dark: boolean): void {
    const ed = eff.editor
    const view: MarkdownViewMode =
      ed.defaultMarkdownView === 'split' || ed.defaultMarkdownView === 'source' ? ed.defaultMarkdownView : 'visual'
    const accent = resolvePreviewAccent(eff.general.accentColor, dark)
    this.mdCard.style.setProperty('--accent', accent)
    this.mdCard.style.setProperty('--accent-soft', hexWithAlpha(accent, dark ? 0.16 : 0.12))
    this.mdModeBadge.textContent = MARKDOWN_VIEW_LABELS[view].toUpperCase()
    this.mdMeasureBadge.textContent = ed.proseMaxWidth > 0 ? `${ed.proseMaxWidth}px` : 'Full'
    this.mdMeasureBadge.hidden = view === 'source'

    // Switch live preview layout between Visual, Split (2-column), and Source
    this.mdBody.dataset.view = view
    this.mdSourcePane.hidden = view === 'visual'
    this.mdVisualPane.hidden = view === 'source'

    // Source pane typography & editor options
    const codeStack = formatFontStackCss(ed.fontFamily) || 'var(--font-mono)'
    const srcScale = view === 'split' ? 0.72 : 0.84
    const srcSize = Math.max(9.5, Math.min(13.5, ed.fontSize * srcScale))
    this.mdSourcePane.style.fontFamily = codeStack
    this.mdSourcePane.style.fontSize = `${srcSize.toFixed(1)}px`
    this.mdSourceCode.style.whiteSpace = ed.wordWrap ? 'pre-wrap' : 'pre'
    this.mdSourceNums.hidden = !ed.lineNumbers

    // Visual document typography & reading options
    let proseFallback = "'Source Serif 4 Variable', 'Source Serif 4', Georgia, serif"
    if (ed.proseFont === 'sans') proseFallback = 'var(--font-ui)'
    else if (ed.proseFont === 'mono') proseFallback = 'var(--font-mono)'
    const proseStack = ed.proseFontFamily.trim()
      ? `${formatFontStackCss(ed.proseFontFamily)}, ${proseFallback}`
      : proseFallback

    const proseScale = view === 'split' ? 0.68 : 0.84
    const scaledSize = Math.max(10, Math.min(17, ed.proseFontSize * proseScale))
    this.mdArticle.style.fontFamily = proseStack
    this.mdArticle.style.fontSize = `${scaledSize.toFixed(1)}px`
    this.mdArticle.style.lineHeight = String(ed.proseLineHeight)

    const measurePct =
      view === 'split' || ed.proseMaxWidth === 0
        ? 100
        : Math.max(72, Math.min(100, Math.round((ed.proseMaxWidth / 1040) * 100)))
    this.mdArticle.style.maxWidth = `${measurePct}%`
    this.mdLeadPara.style.opacity = ed.markdownFocus ? '0.45' : '1'

    this.mdCodeBlock.classList.toggle('force-dark', ed.markdownAlwaysDarkCode && !dark)
    this.mdCodeBlock.style.fontFamily = codeStack
    this.mdCodeBlock.style.fontSize = `${Math.max(9.5, Math.min(13.5, ed.fontSize * (view === 'split' ? 0.7 : 0.84))).toFixed(1)}px`
    this.mdCodeText.style.whiteSpace = ed.wordWrap ? 'pre-wrap' : 'pre'
    this.mdCodeNums.hidden = !ed.lineNumbers

    this.mdMeta.replaceChildren(
      h('span', 'st-prev-stat', `${MARKDOWN_VIEW_LABELS[view]} view`),
      h('span', 'st-prev-stat', `Document ${ed.proseFontSize}px`),
      h('span', 'st-prev-stat', `Editor ${ed.fontSize}px · Tab ${ed.tabSize}`)
    )
  }

  dispose(): void {
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
  }
}

function alignToCss(align: string): string {
  const map: Record<string, string> = {
    'top-left': '0% 0%',
    top: '50% 0%',
    'top-right': '100% 0%',
    left: '0% 50%',
    center: '50% 50%',
    right: '100% 50%',
    'bottom-left': '0% 100%',
    bottom: '50% 100%',
    'bottom-right': '100% 100%'
  }
  return map[align] ?? '50% 50%'
}
