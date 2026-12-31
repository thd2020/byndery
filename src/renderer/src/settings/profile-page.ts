import { t } from '../../../shared/i18n/index.ts'
import { allSchemes } from '../../../shared/schemes'
import {
  BACKGROUND_GRADIENTS,
  type BackgroundAlign,
  type BackgroundMode,
  type BackgroundStretch,
  type BellStyle,
  type CursorStyle,
  type Osc52Policy,
  type Profile,
  type PromptStyle,
  type SettingsState
} from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon } from '../icons'
import { showToast } from '../toast'
import {
  createColorSetting,
  createKeyValueSetting,
  createNumberSetting,
  createRangeSetting,
  createSegmentedSetting,
  createSelectSetting,
  createSettingGroup,
  createStringListSetting,
  createTextSetting,
  createToggleSetting,
  syncGroupDividers,
  type SettingGroupHandle,
  type SettingItemHandle,
  type SettingPath,
  type SettingRowContext
} from './controls'
import { profileIconName } from './preview'

/** Quote-preserving argument parser: handles "..." and '...' cleanly. */
export function parseQuotedArgs(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let inToken = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        cur += text[++i]
      } else if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
      inToken = true
    } else if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
    } else if (/\s/.test(ch)) {
      if (inToken) {
        out.push(cur)
        cur = ''
        inToken = false
      }
    } else {
      cur += ch
      inToken = true
    }
  }
  if (inToken) out.push(cur)
  return out
}

export function formatQuotedArgs(args: string[]): string {
  return args
    .map((a) => {
      if (a === '' || /[\s"']/.test(a)) {
        return `"${a.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
      }
      return a
    })
    .join(' ')
}

export interface GroupedTerminalSettings {
  groups: { label: string; items: SettingItemHandle[] }[]
  allItems: SettingItemHandle[]
}

/**
 * Builds shared Terminal settings organized into calm logical groups
 * (used by both `Terminal › Profile Defaults` and per-profile override pages).
 */
export function buildGroupedTerminalItems(
  ctx: SettingRowContext,
  prefix: SettingPath,
  sectionId: string,
  catLabel: string
): GroupedTerminalSettings {
  const p = (...rest: string[]): SettingPath => [...prefix, ...rest]

  const typography: SettingItemHandle[] = [
    createTextSetting(ctx, {
      sectionId,
      path: p('fontFamily'),
      category: catLabel,
      name: t('settings.terminal.fontFamily'),
      description: t('settings.terminal.fontFamilyDesc'),
      fontPicker: 'mono',
      keywords: ['terminal font', 'nerd font', 'meslo', 'cascadia', 'jetbrains']
    }),
    createNumberSetting(ctx, {
      sectionId,
      path: p('fontSize'),
      category: catLabel,
      name: t('settings.terminal.fontSize'),
      description: t('settings.terminal.fontSizeDesc'),
      min: 9,
      max: 28,
      step: 1,
      unit: 'px'
    }),
    createRangeSetting(ctx, {
      sectionId,
      path: p('lineHeight'),
      category: catLabel,
      name: t('settings.terminal.lineHeight'),
      description: t('settings.terminal.lineHeightDesc'),
      min: 1.0,
      max: 1.8,
      step: 0.05,
      formatValue: (n) => `${n.toFixed(2)}×`
    }),
    createNumberSetting(ctx, {
      sectionId,
      path: p('letterSpacing'),
      category: catLabel,
      name: t('settings.terminal.letterSpacing'),
      description: t('settings.terminal.letterSpacingDesc'),
      min: -1,
      max: 4,
      step: 0.5,
      unit: 'px'
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('fontWeight'),
      category: catLabel,
      name: t('settings.terminal.fontWeight'),
      description: t('settings.terminal.fontWeightDesc'),
      options: [
        [300, t('settings.terminal.weightLight')],
        [400, t('settings.terminal.weightRegular')],
        [500, t('settings.terminal.weightMedium')],
        [600, t('settings.terminal.weightSemibold')]
      ],
      parse: Number
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('fontWeightBold'),
      category: catLabel,
      name: t('settings.terminal.fontWeightBold'),
      description: t('settings.terminal.fontWeightBoldDesc'),
      options: [
        [600, t('settings.terminal.weightSemibold')],
        [700, t('settings.terminal.weightBold')],
        [800, t('settings.terminal.weightExtraBold')]
      ],
      parse: Number
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('ligatures'),
      category: catLabel,
      name: t('settings.terminal.ligatures'),
      description: t('settings.terminal.ligaturesDesc')
    }),
    createStringListSetting(ctx, {
      sectionId,
      path: p('fallbackFonts'),
      category: catLabel,
      name: t('settings.terminal.fallbackFonts'),
      description: t('settings.terminal.fallbackFontsDesc'),
      placeholder: t('settings.terminal.fallbackFontsPlaceholder'),
      addLabel: t('settings.terminal.addFont'),
      keywords: ['symbols', 'cjk', 'fallback']
    })
  ]

  const colorsAndCursor: SettingItemHandle[] = [
    createSelectSetting(ctx, {
      sectionId,
      path: p('colorScheme'),
      category: catLabel,
      name: t('settings.terminal.colorScheme'),
      description: t('settings.terminal.colorSchemeDesc'),
      options: (st) => allSchemes(st.effective.schemes).map((s) => [s.id, s.name]),
      keywords: ['palette', 'theme', 'colors']
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('lightColorScheme'),
      category: catLabel,
      name: t('settings.terminal.lightColorScheme'),
      description: t('settings.terminal.lightColorSchemeDesc'),
      options: (st) => [
        ['', t('settings.terminal.useSchemeAbove')],
        ...allSchemes(st.effective.schemes).map((s): [string, string] => [s.id, s.name])
      ]
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('darkColorScheme'),
      category: catLabel,
      name: t('settings.terminal.darkColorScheme'),
      description: t('settings.terminal.darkColorSchemeDesc'),
      options: (st) => [
        ['', t('settings.terminal.useSchemeAbove')],
        ...allSchemes(st.effective.schemes).map((s): [string, string] => [s.id, s.name])
      ]
    }),
    createSegmentedSetting(ctx, {
      sectionId,
      path: p('cursorStyle'),
      category: catLabel,
      name: t('settings.terminal.cursorStyle'),
      description: t('settings.terminal.cursorStyleDesc'),
      options: [
        { value: 'bar' satisfies CursorStyle, label: t('settings.terminal.cursorBar'), prefix: '│' },
        { value: 'block' satisfies CursorStyle, label: t('settings.terminal.cursorBlock'), prefix: '█' },
        { value: 'underline' satisfies CursorStyle, label: t('settings.terminal.cursorLine'), prefix: '_' }
      ]
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('cursorBlink'),
      category: catLabel,
      name: t('settings.terminal.cursorBlink'),
      description: t('settings.terminal.cursorBlinkDesc')
    }),
    createColorSetting(ctx, {
      sectionId,
      path: p('cursorColor'),
      category: catLabel,
      name: t('settings.terminal.cursorColor'),
      description: t('settings.terminal.cursorColorDesc'),
      allowEmpty: true
    })
  ]

  const promptAndLayout: SettingItemHandle[] = [
    createSelectSetting(ctx, {
      sectionId,
      path: p('promptStyle'),
      category: catLabel,
      name: t('settings.terminal.promptStyle'),
      description: t('settings.terminal.promptStyleDesc'),
      options: [
        ['auto', t('settings.terminal.promptAuto')],
        ['rainbow', t('settings.terminal.promptP10kRainbow')],
        ['lean', t('settings.terminal.promptP10kLean')],
        ['starship', t('settings.terminal.promptStarship')],
        ['none', t('common.disabled')]
      ] as [PromptStyle, string][]
    }),
    createNumberSetting(ctx, {
      sectionId,
      path: p('scrollback'),
      category: catLabel,
      name: t('settings.terminal.scrollback'),
      description: t('settings.terminal.scrollbackDesc'),
      min: 1000,
      max: 200000,
      step: 1000,
      unit: t('settings.terminal.unitLines')
    }),
    createNumberSetting(ctx, {
      sectionId,
      path: p('padding'),
      category: catLabel,
      name: t('settings.terminal.padding'),
      description: t('settings.terminal.paddingDesc'),
      min: 0,
      max: 28,
      step: 2,
      unit: 'px'
    }),
    createRangeSetting(ctx, {
      sectionId,
      path: p('unfocusedPaneDim'),
      category: catLabel,
      name: t('settings.terminal.unfocusedPaneDim'),
      description: t('settings.terminal.unfocusedPaneDimDesc'),
      min: 0,
      max: 0.35,
      step: 0.05,
      formatValue: (n) => `${Math.round(n * 100)}%`
    }),
    createSegmentedSetting(ctx, {
      sectionId,
      path: p('bellStyle'),
      category: catLabel,
      name: t('settings.terminal.bellStyle'),
      description: t('settings.terminal.bellStyleDesc'),
      options: [
        { value: 'none' satisfies BellStyle, label: t('common.none') },
        { value: 'visual' satisfies BellStyle, label: t('settings.terminal.bellVisual') },
        { value: 'badge' satisfies BellStyle, label: t('settings.terminal.bellBadge') },
        { value: 'sound' satisfies BellStyle, label: t('settings.terminal.bellSound') }
      ]
    })
  ]

  const clipboardAndInput: SettingItemHandle[] = [
    createToggleSetting(ctx, {
      sectionId,
      path: p('scrollOnInput'),
      category: catLabel,
      name: t('settings.terminal.scrollOnInput'),
      description: t('settings.terminal.scrollOnInputDesc')
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('trimTrailingNewlineOnPaste'),
      category: catLabel,
      name: t('settings.terminal.stripTrailingNewline'),
      description: t('settings.terminal.stripTrailingNewlineDesc')
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('confirmMultilinePaste'),
      category: catLabel,
      name: t('settings.terminal.confirmMultilinePaste'),
      description: t('settings.terminal.confirmMultilinePasteDesc')
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('copyOnSelect'),
      category: catLabel,
      name: t('settings.terminal.copyOnSelect'),
      description: t('settings.terminal.copyOnSelectDesc')
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('rightClickPastes'),
      category: catLabel,
      name: t('settings.terminal.rightClickPastes'),
      description: t('settings.terminal.rightClickPastesDesc')
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('trimTrailingWhitespace'),
      category: catLabel,
      name: t('settings.terminal.trimTrailingWhitespace'),
      description: t('settings.terminal.trimTrailingWhitespaceDesc')
    }),
    createSegmentedSetting(ctx, {
      sectionId,
      path: p('osc52Clipboard'),
      category: catLabel,
      name: t('settings.terminal.osc52'),
      description: t('settings.terminal.osc52Desc'),
      options: [
        { value: 'write' satisfies Osc52Policy, label: t('settings.terminal.osc52Write') },
        { value: 'both' satisfies Osc52Policy, label: t('settings.terminal.osc52ReadWrite') },
        { value: 'off' satisfies Osc52Policy, label: t('settings.terminal.osc52Off') }
      ]
    })
  ]

  const background: SettingItemHandle[] = [
    createSegmentedSetting(ctx, {
      sectionId,
      path: p('background', 'mode'),
      category: catLabel,
      name: t('settings.terminal.backgroundMode'),
      description: t('settings.terminal.backgroundModeDesc'),
      options: [
        { value: 'none' satisfies BackgroundMode, label: t('common.none') },
        { value: 'gradient' satisfies BackgroundMode, label: t('settings.terminal.backgroundGradient') },
        { value: 'image' satisfies BackgroundMode, label: t('settings.terminal.backgroundImage') }
      ]
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('background', 'gradient'),
      category: catLabel,
      name: t('settings.terminal.gradientPreset'),
      description: t('settings.terminal.gradientPresetDesc'),
      options: [
        ['', t('settings.terminal.customTwoStopGradient')],
        ...BACKGROUND_GRADIENTS.map((g): [string, string] => [g.id, g.name])
      ]
    }),
    createTextSetting(ctx, {
      sectionId,
      path: p('background', 'image'),
      category: catLabel,
      name: t('settings.terminal.bgImage'),
      description: t('settings.terminal.bgImageDesc'),
      placeholder: t('common.none'),
      browseFile: [{ name: t('settings.terminal.imagesFilter'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'svg'] }]
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('background', 'stretch'),
      category: catLabel,
      name: t('settings.terminal.imageFit'),
      description: t('settings.terminal.imageFitDesc'),
      options: [
        ['cover', t('settings.terminal.fitCover')],
        ['contain', t('settings.terminal.fitContain')],
        ['fill', t('settings.terminal.fitFill')],
        ['tile', t('settings.terminal.fitTile')],
        ['center', t('settings.terminal.fitCenter')],
        ['none', t('common.none')]
      ] as [BackgroundStretch, string][]
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('background', 'align'),
      category: catLabel,
      name: t('settings.terminal.imageAlign'),
      description: t('settings.terminal.imageAlignDesc'),
      options: [
        ['center', t('settings.terminal.alignCenter')],
        ['top-left', t('settings.terminal.alignTopLeft')],
        ['top', t('settings.terminal.alignTop')],
        ['top-right', t('settings.terminal.alignTopRight')],
        ['left', t('settings.terminal.alignLeft')],
        ['right', t('settings.terminal.alignRight')],
        ['bottom-left', t('settings.terminal.alignBottomLeft')],
        ['bottom', t('settings.terminal.alignBottom')],
        ['bottom-right', t('settings.terminal.alignBottomRight')]
      ] as [BackgroundAlign, string][]
    }),
    createRangeSetting(ctx, {
      sectionId,
      path: p('background', 'opacity'),
      category: catLabel,
      name: t('settings.terminal.bgOpacity'),
      description: t('settings.terminal.bgOpacityDesc'),
      min: 0,
      max: 1,
      step: 0.05,
      formatValue: (n) => `${Math.round(n * 100)}%`
    })
  ]

  const groups = [
    { label: t('settings.terminal.group.typography'), items: typography },
    { label: t('settings.terminal.group.colorsCursor'), items: colorsAndCursor },
    { label: t('settings.terminal.group.promptViewport'), items: promptAndLayout },
    { label: t('settings.terminal.group.clipboardInteraction'), items: clipboardAndInput },
    { label: t('settings.terminal.group.backgroundBackdrop'), items: background }
  ]

  return {
    groups,
    allItems: groups.flatMap((g) => g.items)
  }
}

/** Legacy flat export kept for compatibility. */
export function buildSharedTerminalItems(
  ctx: SettingRowContext,
  prefix: SettingPath,
  sectionId: string,
  catLabel: string
): SettingItemHandle[] {
  return buildGroupedTerminalItems(ctx, prefix, sectionId, catLabel).allItems
}

/**
 * Renders the grouped per-profile settings stream when a profile is selected in the TOC.
 */
export function renderFlatProfilePane(
  container: HTMLElement,
  profile: Profile,
  ctx: SettingRowContext,
  actions: {
    onOpenTab: (profileId: string) => void
    onOpenWindow: (profileId: string) => void
    onDuplicate: (profile: Profile) => void
    onDelete: (profile: Profile) => void
  }
): { sync: (st: SettingsState, query: string, modifiedOnly: boolean) => number; items: SettingItemHandle[] } {
  container.replaceChildren()

  const head = h('div', 'vs-profile-banner')
  const titleWrap = h('div', 'vs-profile-banner-left')
  const iconBadge = h('div', 'by-profile-emblem')
  iconBadge.append(svgIcon(profileIconName(profile.icon, profile.shellKind), 'ic'))
  if (profile.accent) {
    iconBadge.style.setProperty('--prof-accent', profile.accent)
  }

  const titleMeta = h('div', 'by-profile-title-meta')
  const eyebrow = h('div', 'by-section-eyebrow', t('settings.profile.eyebrow'))
  const titleEl = h('h2', 'by-section-title', profile.name)
  const subEl = h('code', 'vs-profile-prog', profile.program || profile.command || t('settings.profile.customShell'))
  titleMeta.append(eyebrow, titleEl, subEl)
  titleWrap.append(iconBadge, titleMeta)

  const btns = h('div', 'vs-profile-banner-actions')
  const openTabBtn = h('button', 'vs-btn vs-btn-primary', t('settings.profile.newTab'))
  openTabBtn.type = 'button'
  openTabBtn.addEventListener('click', () => actions.onOpenTab(profile.id))

  const openWinBtn = h('button', 'vs-btn', t('settings.profile.newWindow'))
  openWinBtn.type = 'button'
  openWinBtn.addEventListener('click', () => actions.onOpenWindow(profile.id))

  const dupBtn = h('button', 'vs-btn', t('settings.profile.duplicate'))
  dupBtn.type = 'button'
  dupBtn.addEventListener('click', () => actions.onDuplicate(profile))

  btns.append(openTabBtn, openWinBtn, dupBtn)

  if (!profile.detected) {
    const delBtn = h('button', 'vs-btn vs-btn-danger', t('common.delete'))
    delBtn.type = 'button'
    delBtn.addEventListener('click', async () => {
      const res = await api.confirm(
        t('settings.profile.deleteConfirmTitle', { name: profile.name }),
        t('settings.profile.deleteConfirmDetail'),
        [t('common.delete'), t('common.cancel')]
      )
      if (res === 0) {
        actions.onDelete(profile)
        showToast(t('settings.profile.deletedToast', { name: profile.name }), 'info')
      }
    })
    btns.append(delBtn)
  }

  head.append(titleWrap, btns)
  container.append(head)

  const sectionId = `profile:${profile.id}`
  const base = (k: string): SettingPath => ['profiles', profile.id, k]
  const cat = t('settings.profile.category', { name: profile.name })

  const identityItems: SettingItemHandle[] = [
    createTextSetting(ctx, {
      sectionId,
      path: base('name'),
      category: cat,
      name: t('settings.profile.name'),
      description: t('settings.profile.nameDesc')
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: base('icon'),
      category: cat,
      name: t('settings.profile.icon'),
      description: t('settings.profile.iconDesc'),
      options: [
        ['terminal', t('settings.profile.iconTerminal')],
        ['zsh', t('settings.profile.iconZsh')],
        ['pwsh', t('settings.profile.iconPwsh')],
        ['cmd', t('settings.profile.iconCmd')],
        ['wsl', t('settings.profile.iconWsl')],
        ['code', t('settings.profile.iconCode')]
      ]
    }),
    createColorSetting(ctx, {
      sectionId,
      path: base('accent'),
      category: cat,
      name: t('settings.profile.accent'),
      description: t('settings.profile.accentDesc')
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: base('hidden'),
      category: cat,
      name: t('settings.profile.hidden'),
      description: t('settings.profile.hiddenDesc')
    })
  ]

  const launchItems: SettingItemHandle[] = [
    createTextSetting(ctx, {
      sectionId,
      path: base('command'),
      category: cat,
      name: t('settings.profile.command'),
      description: profile.detected
        ? t('settings.profile.commandDetectedDesc')
        : t('settings.profile.commandCustomDesc'),
      placeholder: profile.program || 'pwsh.exe',
      stacked: true
    }),
    createTextSetting(ctx, {
      sectionId,
      path: base('args'),
      category: cat,
      name: t('settings.profile.args'),
      description: t('settings.profile.argsDesc'),
      placeholder: '-l',
      stacked: true,
      format: (v) => (Array.isArray(v) ? formatQuotedArgs(v.map(String)) : ''),
      parse: (s) => parseQuotedArgs(s)
    }),
    createTextSetting(ctx, {
      sectionId,
      path: base('startIn'),
      category: cat,
      name: t('settings.profile.startIn'),
      description: t('settings.profile.startInDesc'),
      placeholder: t('settings.profile.startInPlaceholder'),
      browseFolder: true
    }),
    createKeyValueSetting(ctx, {
      sectionId,
      path: base('env'),
      category: cat,
      name: t('settings.profile.env'),
      description: t('settings.profile.envDesc'),
      keyPlaceholder: t('settings.profile.envKeyPlaceholder'),
      valuePlaceholder: t('settings.shell.envValPlaceholder'),
      validateKey: (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
      keyError: t('settings.profile.envKeyError')
    })
  ]

  const shared = buildGroupedTerminalItems(ctx, ['profiles', profile.id], sectionId, cat)
  const groupHandles: SettingGroupHandle[] = [
    createSettingGroup(t('settings.profile.groupIdentity'), identityItems),
    createSettingGroup(t('settings.profile.groupLaunchEnv'), launchItems),
    ...shared.groups.map((g) => createSettingGroup(g.label, g.items))
  ]

  for (const g of groupHandles) {
    container.append(g.el)
  }

  const allHandles = [...identityItems, ...launchItems, ...shared.allItems]

  return {
    items: allHandles,
    sync: (st: SettingsState, query: string, modifiedOnly: boolean): number => {
      const cur = st.profiles.find((p) => p.id === profile.id)
      if (cur) {
        titleEl.textContent = cur.name
        subEl.textContent = cur.program || cur.command || t('settings.profile.customShell')
        if (cur.accent) iconBadge.style.setProperty('--prof-accent', cur.accent)
      }
      const q = query.trim().toLowerCase()
      let visibleCount = 0
      for (const g of groupHandles) {
        for (const hnd of g.items) {
          hnd.sync(st)
          const mod = ctx.isModified(st, hnd.path)
          const matchText =
            !q ||
            `${hnd.category} ${hnd.name} ${hnd.description} ${hnd.id} ${hnd.keywords.join(' ')}`
              .toLowerCase()
              .includes(q)
          const show = (!modifiedOnly || mod) && matchText
          hnd.el.hidden = !show
          if (show) visibleCount++
        }
        const gVis = syncGroupDividers(g.bandEl)
        g.el.hidden = gVis === 0
      }
      return visibleCount
    }
  }
}
