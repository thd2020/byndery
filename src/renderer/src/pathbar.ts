import { onUiLocaleChange, t } from '../../shared/i18n/index.ts'
import { fromMsys, isWindowsPath, join, normalize } from '../../shared/paths'
import { api, Emitter, h } from './bridge'
import { popupMenu, type RichMenuItem } from './context-menu'
import { showToast } from './toast'

/** Formats a canonical path using OS-native separators (`\` on Windows, `/` elsewhere). */
export const toOsPath = (p: string): string =>
  api.platform === 'win32' ? normalize(p).replace(/\//g, '\\') : normalize(p)

/** Unified OS-appropriate label for revealing a file or folder in the system file manager. */
export function revealInOsLabel(): string {
  if (api.platform === 'darwin') return t('explorer.revealInFinder')
  if (api.platform === 'win32') return t('explorer.revealInFileExplorer')
  return t('explorer.showInFileManager')
}

function samePath(a: string, b: string): boolean {
  const na = normalize(a)
  const nb = normalize(b)
  return api.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

/**
 * The tree's folder as a breadcrumb, the way Explorer and Dolphin show it.
 * A segment goes to that folder; a click on the empty part of the bar turns
 * it into a text field that takes C:\x, \\server\share, /c/x, ~/x or a path
 * relative to the folder shown.
 */
export class PathBar {
  readonly navigate = new Emitter<string>()
  readonly cdToFolder = new Emitter<string>()
  readonly terminalHere = new Emitter<string>()

  private path = ''
  private editing = false
  private editSeq = 0
  private clickTimer = 0
  private resizeObserver: ResizeObserver
  private isTerminalAt: ((dir: string) => boolean) | null = null

  constructor(private el: HTMLElement) {
    el.addEventListener('click', (e) => {
      if (this.editing) return
      if (e.target === el) this.edit()
    })
    el.addEventListener('dblclick', (e) => {
      if (this.editing) return
      if ((e.target as HTMLElement).closest('.crumb')) {
        this.clearClickTimer()
        this.edit()
      }
    })
    el.addEventListener('contextmenu', (e) => {
      if (this.editing) return
      e.preventDefault()
      e.stopPropagation()
      const crumb = (e.target as HTMLElement).closest<HTMLElement>('.crumb')
      const target = crumb?.dataset.path || this.path
      void this.showMenu(target)
    })

    this.resizeObserver = new ResizeObserver(() => this.syncClipped())
    this.resizeObserver.observe(el)

    onUiLocaleChange(() => {
      const input = this.el.querySelector<HTMLInputElement>('.crumb-input')
      if (input) input.setAttribute('aria-label', t('explorer.pathbar.folderPath'))
    })
  }

  set(path: string): void {
    this.path = normalize(path)
    if (!this.editing) this.render()
  }

  setTerminalAtChecker(fn: ((dir: string) => boolean) | null): void {
    this.isTerminalAt = fn
  }

  private clearClickTimer(): void {
    if (this.clickTimer) {
      window.clearTimeout(this.clickTimer)
      this.clickTimer = 0
    }
  }

  private syncClipped(): void {
    if (this.editing) {
      this.el.classList.remove('clipped')
      return
    }
    this.el.classList.toggle('clipped', this.el.scrollWidth > this.el.clientWidth + 1)
  }

  private async showMenu(targetPath: string): Promise<void> {
    if (!targetPath) return
    const normTarget = normalize(targetPath)
    const isAncestor = !samePath(normTarget, this.path)
    const alreadyInTerm = this.isTerminalAt?.(normTarget) ?? false
    const items: RichMenuItem[] = [
      ...(isAncestor
        ? [{ id: 'enter', label: t('explorer.pathbar.goIntoFolder'), icon: 'folderOpen' } satisfies RichMenuItem]
        : []),
      {
        id: 'cd-here',
        label: t('explorer.menu.goToFolderInTerminal'),
        icon: 'terminal',
        enabled: !alreadyInTerm
      },
      { id: 'terminal', label: t('explorer.pathbar.openNewTerminalHere'), icon: 'terminal' },
      { separator: true },
      { id: 'copy', label: t('explorer.menu.copyPath'), icon: 'copy', accel: 'Mod+Shift+C' },
      { id: 'edit', label: t('explorer.pathbar.editPath'), icon: 'edit', accel: 'Mod+Shift+L' },
      { separator: true },
      { id: 'reveal', label: revealInOsLabel(), icon: 'folderOpen' }
    ]
    const id = await popupMenu(items)
    if (!id) return
    switch (id) {
      case 'enter':
        this.navigate.emit(normTarget)
        break
      case 'cd-here':
        this.cdToFolder.emit(normTarget)
        break
      case 'terminal':
        this.terminalHere.emit(normTarget)
        break
      case 'copy': {
        const osPath = toOsPath(normTarget)
        api.clipboard.write(osPath)
        showToast(t('explorer.toast.copiedPath', { path: osPath }), 'info', { durationMs: 2200 })
        break
      }
      case 'edit':
        this.edit()
        break
      case 'reveal':
        api.fs.reveal(normTarget)
        break
    }
  }

  private render(): void {
    this.clearClickTimer()
    const parts = segments(this.path)
    this.el.replaceChildren()
    parts.forEach((p, i) => {
      if (i > 0 && parts[i - 1].label !== '/') this.el.append(h('span', 'crumb-sep', '/'))
      const isCurrent = i === parts.length - 1
      const b = h('button', isCurrent ? 'crumb current' : 'crumb', p.label)
      b.type = 'button'
      b.dataset.path = p.path
      b.title = toOsPath(p.path)
      if (isCurrent) b.setAttribute('aria-current', 'location')
      b.addEventListener('click', (e) => {
        if (samePath(p.path, this.path)) return
        if (e.detail > 1) {
          this.clearClickTimer()
          return
        }
        this.clearClickTimer()
        this.clickTimer = window.setTimeout(() => {
          this.clickTimer = 0
          if (!this.editing && !samePath(p.path, this.path)) {
            this.navigate.emit(p.path)
          }
        }, 175)
      })
      this.el.append(b)
    })
    this.el.title = toOsPath(this.path)
    // Long paths keep their end in view.
    requestAnimationFrame(() => {
      if (this.editing) return
      this.el.scrollLeft = this.el.scrollWidth
      this.syncClipped()
    })
  }

  /** Swaps the breadcrumb for a text field holding the full path. */
  edit(): void {
    this.clearClickTimer()
    if (this.editing) {
      const existing = this.el.querySelector<HTMLInputElement>('.crumb-input')
      if (existing) {
        existing.focus()
        existing.select()
        return
      }
    }

    this.editing = true
    const sessionSeq = ++this.editSeq
    this.el.classList.remove('clipped')
    this.el.scrollLeft = 0

    const input = h('input', 'crumb-input')
    input.value = toOsPath(this.path)
    input.spellcheck = false
    input.setAttribute('aria-label', t('explorer.pathbar.folderPath'))
    input.dataset.ownKeys = ''
    this.el.replaceChildren(input)
    input.focus()
    input.select()

    let done = false
    let statSeq = 0

    const exitEdit = (): void => {
      if (done) return
      done = true
      statSeq++
      if (sessionSeq === this.editSeq) {
        this.editing = false
        this.render()
      }
    }

    const finish = async (go: boolean): Promise<void> => {
      if (done || sessionSeq !== this.editSeq) return
      if (!go) {
        exitEdit()
        return
      }
      const target = resolveTyped(input.value, this.path)
      if (!target || samePath(target, this.path)) {
        exitEdit()
        return
      }

      const myStat = ++statSeq
      try {
        const st = await api.fs.stat(target)
        if (done || sessionSeq !== this.editSeq || myStat !== statSeq || !this.editing) return
        if (!st?.dir) {
          input.classList.add('invalid')
          showToast(t('explorer.pathbar.folderNotFound'), 'warn', { detail: toOsPath(target), durationMs: 2600 })
          input.focus()
          return
        }
        done = true
        this.editing = false
        this.navigate.emit(target)
        this.render()
      } catch (err) {
        if (done || sessionSeq !== this.editSeq || myStat !== statSeq || !this.editing) return
        input.classList.add('invalid')
        showToast(t('explorer.pathbar.couldNotOpenFolder'), 'error', { detail: String(err) })
        input.focus()
      }
    }

    input.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.key === 'Enter') {
        e.preventDefault()
        void finish(true)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        void finish(false)
      } else {
        input.classList.remove('invalid')
      }
    })
    input.addEventListener('blur', () => void finish(false))
  }
}

function isHomeOrChild(path: string, home: string): boolean {
  if (api.platform === 'win32') {
    const pl = path.toLowerCase()
    const hl = home.toLowerCase()
    return pl === hl || pl.startsWith(hl + '/')
  }
  return path === home || path.startsWith(home + '/')
}

function segments(path: string): { label: string; path: string }[] {
  const home = normalize(api.sys.home)
  const out: { label: string; path: string }[] = []
  let rest = path
  let base = ''
  if (home && isHomeOrChild(path, home)) {
    out.push({ label: '~', path: home })
    base = home
    rest = path.slice(home.length + 1)
  } else if (/^[A-Za-z]:/.test(path)) {
    base = path.slice(0, 2) + '/'
    out.push({ label: path.slice(0, 2), path: base })
    rest = path.slice(3)
  } else if (path.startsWith('//')) {
    const uncParts = path.slice(2).split('/').filter(Boolean)
    if (uncParts.length >= 2) {
      base = `//${uncParts[0]}/${uncParts[1]}`
      out.push({ label: toOsPath(base), path: base })
      rest = uncParts.slice(2).join('/')
    } else {
      base = path
      out.push({ label: toOsPath(path), path })
      rest = ''
    }
  } else {
    base = '/'
    out.push({ label: '/', path: '/' })
    rest = path.slice(1)
  }
  for (const name of rest.split('/').filter(Boolean)) {
    base = join(base, name)
    out.push({ label: name, path: base })
  }
  return out
}

/** A typed or pasted folder: C:\x, \\server\share, /c/x, ~/x, or relative to `from`. */
export function resolveTyped(input: string, from: string): string | null {
  const s = input.trim().replace(/^["']|["']$/g, '')
  if (!s) return null
  if (s === '~') return normalize(api.sys.home)
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(api.sys.home, s.slice(2))
  // UNC paths: \\server\share\..., \\wsl.localhost\Ubuntu\..., //server/share/...
  if (/^(?:\\\\|\/\/)[^\\/]+(?:[\\/][^\\/]+)?/.test(s)) return normalize(s)
  if (/^[a-zA-Z]:$/.test(s)) return normalize(s + '/')
  if (isWindowsPath(s)) return normalize(s)
  if (/^\/[A-Za-z](\/|$)/.test(s) && api.platform === 'win32') return fromMsys(s)
  if (s.startsWith('/')) return normalize(s)
  return join(from, s)
}
