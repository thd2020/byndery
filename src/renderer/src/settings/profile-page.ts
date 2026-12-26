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
      name: 'Font Family',
      description: 'Primary monospace typeface for terminal cells.',
      fontPicker: 'mono',
      keywords: ['terminal font', 'nerd font', 'meslo', 'cascadia', 'jetbrains']
    }),
    createNumberSetting(ctx, {
      sectionId,
      path: p('fontSize'),
      category: catLabel,
      name: 'Font Size',
      description: 'Font size in pixels.',
      min: 9,
      max: 28,
      step: 1,
      unit: 'px'
    }),
    createRangeSetting(ctx, {
      sectionId,
      path: p('lineHeight'),
      category: catLabel,
      name: 'Line Height',
      description: 'Line height multiplier relative to font size.',
      min: 1.0,
      max: 1.8,
      step: 0.05,
      formatValue: (n) => `${n.toFixed(2)}×`
    }),
    createNumberSetting(ctx, {
      sectionId,
      path: p('letterSpacing'),
      category: catLabel,
      name: 'Letter Spacing',
      description: 'Horizontal character spacing in pixels.',
      min: -1,
      max: 4,
      step: 0.5,
      unit: 'px'
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('fontWeight'),
      category: catLabel,
      name: 'Font Weight',
      description: 'Font weight for normal terminal text.',
      options: [
        [300, '300 (Light)'],
        [400, '400 (Regular)'],
        [500, '500 (Medium)'],
        [600, '600 (Semibold)']
      ],
      parse: Number
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('fontWeightBold'),
      category: catLabel,
      name: 'Bold Font Weight',
      description: 'Font weight for bold ANSI sequences.',
      options: [
        [600, '600 (Semibold)'],
        [700, '700 (Bold)'],
        [800, '800 (Extra Bold)']
      ],
      parse: Number
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('ligatures'),
      category: catLabel,
      name: 'Font Ligatures',
      description: 'Enable programming ligatures such as -> and !==.'
    }),
    createStringListSetting(ctx, {
      sectionId,
      path: p('fallbackFonts'),
      category: catLabel,
      name: 'Fallback Fonts',
      description: 'Fallback families searched in order for Nerd Font symbols and CJK glyphs.',
      placeholder: 'Add font family…',
      addLabel: 'Add Font',
      keywords: ['symbols', 'cjk', 'fallback']
    })
  ]

  const colorsAndCursor: SettingItemHandle[] = [
    createSelectSetting(ctx, {
      sectionId,
      path: p('colorScheme'),
      category: catLabel,
      name: 'Color Scheme',
      description: 'Terminal ANSI color palette.',
      options: (st) => allSchemes(st.effective.schemes).map((s) => [s.id, s.name]),
      keywords: ['palette', 'theme', 'colors']
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('lightColorScheme'),
      category: catLabel,
      name: 'Light Mode Scheme',
      description: 'Optional color scheme override when the workbench is in Light mode.',
      options: (st) => [
        ['', 'Use Color Scheme Above'],
        ...allSchemes(st.effective.schemes).map((s): [string, string] => [s.id, s.name])
      ]
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('darkColorScheme'),
      category: catLabel,
      name: 'Dark Mode Scheme',
      description: 'Optional color scheme override when the workbench is in Dark mode.',
      options: (st) => [
        ['', 'Use Color Scheme Above'],
        ...allSchemes(st.effective.schemes).map((s): [string, string] => [s.id, s.name])
      ]
    }),
    createSegmentedSetting(ctx, {
      sectionId,
      path: p('cursorStyle'),
      category: catLabel,
      name: 'Cursor Style',
      description: 'Shape of the terminal cursor.',
      options: [
        { value: 'bar' satisfies CursorStyle, label: 'Bar', prefix: '│' },
        { value: 'block' satisfies CursorStyle, label: 'Block', prefix: '█' },
        { value: 'underline' satisfies CursorStyle, label: 'Line', prefix: '_' }
      ]
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('cursorBlink'),
      category: catLabel,
      name: 'Cursor Blinking',
      description: 'Control whether the terminal cursor blinks.'
    }),
    createColorSetting(ctx, {
      sectionId,
      path: p('cursorColor'),
      category: catLabel,
      name: 'Cursor Color',
      description: 'Optional custom cursor color (leave blank to follow the active color scheme).',
      allowEmpty: true
    })
  ]

  const promptAndLayout: SettingItemHandle[] = [
    createSelectSetting(ctx, {
      sectionId,
      path: p('promptStyle'),
      category: catLabel,
      name: 'Prompt Engine',
      description: 'Prompt integration applied to new sessions when prompt extensions are installed.',
      options: [
        ['auto', 'Auto'],
        ['rainbow', 'Powerlevel10k Rainbow'],
        ['lean', 'Powerlevel10k Lean'],
        ['starship', 'Starship'],
        ['none', 'Disabled']
      ] as [PromptStyle, string][]
    }),
    createNumberSetting(ctx, {
      sectionId,
      path: p('scrollback'),
      category: catLabel,
      name: 'Scrollback',
      description: 'Maximum number of lines retained in the scrollback buffer.',
      min: 1000,
      max: 200000,
      step: 1000,
      unit: 'lines'
    }),
    createNumberSetting(ctx, {
      sectionId,
      path: p('padding'),
      category: catLabel,
      name: 'Viewport Padding',
      description: 'Inner padding around terminal text cells.',
      min: 0,
      max: 28,
      step: 2,
      unit: 'px'
    }),
    createRangeSetting(ctx, {
      sectionId,
      path: p('unfocusedPaneDim'),
      category: catLabel,
      name: 'Inactive Split Dimming',
      description: 'Subtle dimming applied to unfocused split terminal panes.',
      min: 0,
      max: 0.35,
      step: 0.05,
      formatValue: (n) => `${Math.round(n * 100)}%`
    }),
    createSegmentedSetting(ctx, {
      sectionId,
      path: p('bellStyle'),
      category: catLabel,
      name: 'Bell Notification',
      description: 'How terminal bell characters (BEL) are surfaced.',
      options: [
        { value: 'none' satisfies BellStyle, label: 'None' },
        { value: 'visual' satisfies BellStyle, label: 'Visual' },
        { value: 'badge' satisfies BellStyle, label: 'Badge' },
        { value: 'sound' satisfies BellStyle, label: 'Sound' }
      ]
    })
  ]

  const clipboardAndInput: SettingItemHandle[] = [
    createToggleSetting(ctx, {
      sectionId,
      path: p('scrollOnInput'),
      category: catLabel,
      name: 'Scroll On Input',
      description: 'Jump to the bottom of the terminal automatically on key input.'
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('trimTrailingNewlineOnPaste'),
      category: catLabel,
      name: 'Strip Trailing Newline On Paste',
      description: 'Remove trailing newlines when pasting so commands do not execute immediately.'
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('confirmMultilinePaste'),
      category: catLabel,
      name: 'Confirm Multi-Line Paste',
      description: 'Ask before pasting text containing multiple lines into a running shell.'
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('copyOnSelect'),
      category: catLabel,
      name: 'Copy On Selection',
      description: 'Copy text to the clipboard automatically whenever a terminal selection is made.'
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('rightClickPastes'),
      category: catLabel,
      name: 'Right Click Pastes',
      description: 'Paste clipboard on right-click (hold Shift + right-click for the context menu).'
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: p('trimTrailingWhitespace'),
      category: catLabel,
      name: 'Trim Trailing Whitespace On Copy',
      description: 'Strip trailing spaces from each line copied out of the terminal.'
    }),
    createSegmentedSetting(ctx, {
      sectionId,
      path: p('osc52Clipboard'),
      category: catLabel,
      name: 'OSC 52 Clipboard Access',
      description: 'Clipboard policy for remote SSH and tmux applications using OSC 52.',
      options: [
        { value: 'write' satisfies Osc52Policy, label: 'Write' },
        { value: 'both' satisfies Osc52Policy, label: 'Read & Write' },
        { value: 'off' satisfies Osc52Policy, label: 'Off' }
      ]
    })
  ]

  const background: SettingItemHandle[] = [
    createSegmentedSetting(ctx, {
      sectionId,
      path: p('background', 'mode'),
      category: catLabel,
      name: 'Background Mode',
      description: 'Optional gradient or image backdrop behind terminal text.',
      options: [
        { value: 'none' satisfies BackgroundMode, label: 'None' },
        { value: 'gradient' satisfies BackgroundMode, label: 'Gradient' },
        { value: 'image' satisfies BackgroundMode, label: 'Image' }
      ]
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('background', 'gradient'),
      category: catLabel,
      name: 'Gradient Preset',
      description: 'Built-in backdrop gradient when Background Mode is Gradient.',
      options: [
        ['', 'Custom Two-Stop Gradient'],
        ...BACKGROUND_GRADIENTS.map((g): [string, string] => [g.id, g.name])
      ]
    }),
    createTextSetting(ctx, {
      sectionId,
      path: p('background', 'image'),
      category: catLabel,
      name: 'Background Image',
      description: 'Local image file or HTTPS URL when Background Mode is Image.',
      placeholder: 'None',
      browseFile: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'svg'] }]
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('background', 'stretch'),
      category: catLabel,
      name: 'Image Fit',
      description: 'Scaling mode for the terminal background image.',
      options: [
        ['cover', 'Cover'],
        ['contain', 'Contain'],
        ['fill', 'Fill'],
        ['tile', 'Tile'],
        ['center', 'Center'],
        ['none', 'None']
      ] as [BackgroundStretch, string][]
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: p('background', 'align'),
      category: catLabel,
      name: 'Image Alignment',
      description: 'Anchor alignment for the terminal background image.',
      options: [
        ['center', 'Center'],
        ['top-left', 'Top Left'],
        ['top', 'Top'],
        ['top-right', 'Top Right'],
        ['left', 'Left'],
        ['right', 'Right'],
        ['bottom-left', 'Bottom Left'],
        ['bottom', 'Bottom'],
        ['bottom-right', 'Bottom Right']
      ] as [BackgroundAlign, string][]
    }),
    createRangeSetting(ctx, {
      sectionId,
      path: p('background', 'opacity'),
      category: catLabel,
      name: 'Background Opacity',
      description: 'Opacity of the background image over the terminal surface.',
      min: 0,
      max: 1,
      step: 0.05,
      formatValue: (n) => `${Math.round(n * 100)}%`
    })
  ]

  const groups = [
    { label: 'Typography', items: typography },
    { label: 'Colors & Cursor', items: colorsAndCursor },
    { label: 'Prompt & Viewport', items: promptAndLayout },
    { label: 'Clipboard & Interaction', items: clipboardAndInput },
    { label: 'Background Backdrop', items: background }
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
  const eyebrow = h('div', 'by-section-eyebrow', 'TERMINAL PROFILE')
  const titleEl = h('h2', 'by-section-title', profile.name)
  const subEl = h('code', 'vs-profile-prog', profile.program || profile.command || 'Custom shell')
  titleMeta.append(eyebrow, titleEl, subEl)
  titleWrap.append(iconBadge, titleMeta)

  const btns = h('div', 'vs-profile-banner-actions')
  const openTabBtn = h('button', 'vs-btn vs-btn-primary', 'New Tab')
  openTabBtn.type = 'button'
  openTabBtn.addEventListener('click', () => actions.onOpenTab(profile.id))

  const openWinBtn = h('button', 'vs-btn', 'New Window')
  openWinBtn.type = 'button'
  openWinBtn.addEventListener('click', () => actions.onOpenWindow(profile.id))

  const dupBtn = h('button', 'vs-btn', 'Duplicate')
  dupBtn.type = 'button'
  dupBtn.addEventListener('click', () => actions.onDuplicate(profile))

  btns.append(openTabBtn, openWinBtn, dupBtn)

  if (!profile.detected) {
    const delBtn = h('button', 'vs-btn vs-btn-danger', 'Delete')
    delBtn.type = 'button'
    delBtn.addEventListener('click', async () => {
      const res = await api.confirm(
        `Delete profile "${profile.name}"?`,
        'Saved overrides for this profile will be removed.',
        ['Delete', 'Cancel']
      )
      if (res === 0) {
        actions.onDelete(profile)
        showToast(`Deleted "${profile.name}".`, 'info')
      }
    })
    btns.append(delBtn)
  }

  head.append(titleWrap, btns)
  container.append(head)

  const sectionId = `profile:${profile.id}`
  const base = (k: string): SettingPath => ['profiles', profile.id, k]
  const cat = `Profile (${profile.name})`

  const identityItems: SettingItemHandle[] = [
    createTextSetting(ctx, {
      sectionId,
      path: base('name'),
      category: cat,
      name: 'Name',
      description: 'Display name shown in the shell selector and terminal tabs.'
    }),
    createSelectSetting(ctx, {
      sectionId,
      path: base('icon'),
      category: cat,
      name: 'Icon',
      description: 'Icon displayed on tabs running this profile.',
      options: [
        ['terminal', 'Terminal / Bash'],
        ['zsh', 'Zsh'],
        ['pwsh', 'PowerShell'],
        ['cmd', 'Command Prompt'],
        ['wsl', 'WSL / Linux'],
        ['code', 'Code']
      ]
    }),
    createColorSetting(ctx, {
      sectionId,
      path: base('accent'),
      category: cat,
      name: 'Tab Accent Color',
      description: 'Optional per-profile tab indicator color.'
    }),
    createToggleSetting(ctx, {
      sectionId,
      path: base('hidden'),
      category: cat,
      name: 'Hide From Profile Menu',
      description: 'Hide this profile from the new-terminal profile menu.'
    })
  ]

  const launchItems: SettingItemHandle[] = [
    createTextSetting(ctx, {
      sectionId,
      path: base('command'),
      category: cat,
      name: 'Command',
      description: profile.detected
        ? 'Executable path override (leave empty to use the detected shell binary).'
        : 'Shell executable path or command.',
      placeholder: profile.program || 'pwsh.exe',
      stacked: true
    }),
    createTextSetting(ctx, {
      sectionId,
      path: base('args'),
      category: cat,
      name: 'Arguments',
      description: 'Command-line arguments passed when starting the shell (quote arguments with spaces).',
      placeholder: '-l',
      stacked: true,
      format: (v) => (Array.isArray(v) ? formatQuotedArgs(v.map(String)) : ''),
      parse: (s) => parseQuotedArgs(s)
    }),
    createTextSetting(ctx, {
      sectionId,
      path: base('startIn'),
      category: cat,
      name: 'Starting Directory',
      description: 'Initial working directory (empty uses workspace root; ~ uses home directory).',
      placeholder: 'Workspace directory',
      browseFolder: true
    }),
    createKeyValueSetting(ctx, {
      sectionId,
      path: base('env'),
      category: cat,
      name: 'Environment Variables',
      description: 'Environment variables passed exclusively to this profile.',
      keyPlaceholder: 'NAME',
      valuePlaceholder: 'Value',
      validateKey: (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
      keyError: 'Environment variable names must start with a letter or underscore.'
    })
  ]

  const shared = buildGroupedTerminalItems(ctx, ['profiles', profile.id], sectionId, cat)
  const groupHandles: SettingGroupHandle[] = [
    createSettingGroup('Identity', identityItems),
    createSettingGroup('Launch & Environment', launchItems),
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
        subEl.textContent = cur.program || cur.command || 'Custom shell'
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
