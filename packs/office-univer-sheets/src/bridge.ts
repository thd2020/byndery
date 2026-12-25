import {
  BRIDGED_HOST_CHORDS,
  OFFICE_BRIDGE_PROTOCOL,
  OFFICE_BRIDGE_VERSION,
  isBridgeEnvelope,
  type BridgedHostChord,
  type OfficeDocumentMeta,
  type OfficeEngineCapabilities,
  type OfficeGuestMessage,
  type OfficeHostMessage,
  type OfficeSavePayload,
  type OfficeSelectionInfo,
  type OfficeThemePayload
} from './protocol'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type OfficeGuestBody = DistributiveOmit<OfficeGuestMessage, 'protocol' | 'v' | 'sessionId'>

const isMac =
  typeof navigator !== 'undefined' &&
  (/Mac|iPhone|iPad|iPod/i.test(navigator.platform) || /Mac OS/i.test(navigator.userAgent))

function parseHashBootstrap(): { hostOrigin: string; sessionId: string; embedded: boolean } {
  const raw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash
  const params = new URLSearchParams(raw)
  const hostOrigin = params.get('hostOrigin') ?? ''
  const sessionId = params.get('sessionId') ?? ''
  const embedded = window.parent !== window && sessionId.length > 0
  return { hostOrigin, sessionId, embedded }
}

function keyName(e: KeyboardEvent): string | null {
  const c = e.code
  if (/^Key[A-Z]$/.test(c)) return c.slice(3)
  if (/^Digit\d$/.test(c)) return c.slice(5)
  if (/^Numpad\d$/.test(c)) return c.slice(6)
  if (/^F\d{1,2}$/.test(c)) return c
  if (c === 'Tab') return 'Tab'
  return null
}

function detectBridgedChord(e: KeyboardEvent): BridgedHostChord | null {
  // Never intercept active CJK / dead-key IME composition
  if (e.isComposing || e.key === 'Process' || e.keyCode === 229) return null

  // Explicit Ctrl+Tab / Ctrl+Shift+Tab across all OSes (matches Byndery tab cycling)
  if (e.code === 'Tab' && e.ctrlKey && !e.altKey && !e.metaKey) {
    return e.shiftKey ? 'Ctrl+Shift+Tab' : 'Ctrl+Tab'
  }

  // Ignore Windows/Super key combos on Windows/Linux
  if (!isMac && e.metaKey) return null

  const key = keyName(e)
  if (!key) return null

  const parts: string[] = []
  if (isMac ? e.metaKey : e.ctrlKey) parts.push('Mod')
  if (isMac && e.ctrlKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  parts.push(key)

  const chord = parts.join('+') as BridgedHostChord
  return BRIDGED_HOST_CHORDS.has(chord) ? chord : null
}

export class UniverGuestBridge {
  readonly sessionId: string
  readonly embedded: boolean

  private targetOrigin: string
  private lockedOrigin: string | null
  private handler: ((msg: OfficeHostMessage) => void) | null = null
  private disposed = false

  private readonly onMessageBound: (e: MessageEvent) => void
  private readonly onKeyDownBound: (e: KeyboardEvent) => void
  private readonly onFocusBound: () => void

  constructor() {
    const boot = parseHashBootstrap()
    this.sessionId = boot.sessionId
    this.embedded = boot.embedded
    const validInitialOrigin = boot.hostOrigin && boot.hostOrigin !== 'null'
    this.targetOrigin = validInitialOrigin ? boot.hostOrigin : '*'
    this.lockedOrigin = validInitialOrigin ? boot.hostOrigin : null

    this.onMessageBound = (e: MessageEvent) => this.handleMessage(e)
    this.onKeyDownBound = (e: KeyboardEvent) => this.handleKeyDown(e)
    this.onFocusBound = () => this.sendFocus()

    window.addEventListener('message', this.onMessageBound)
    window.addEventListener('keydown', this.onKeyDownBound, true)
    window.addEventListener('focus', this.onFocusBound)
    window.addEventListener('pointerdown', this.onFocusBound, true)
  }

  onHostMessage(cb: (msg: OfficeHostMessage) => void): void {
    this.handler = cb
  }

  private handleMessage(e: MessageEvent): void {
    if (this.disposed || !this.embedded) return
    if (e.source !== window.parent) return
    if (this.lockedOrigin !== null && e.origin !== this.lockedOrigin) return
    if (!isBridgeEnvelope(e.data)) return
    if (e.data.sessionId !== this.sessionId) return

    const msg = e.data as OfficeHostMessage
    // Pin host origin on first valid init when initial hash origin was opaque ("null")
    if (this.lockedOrigin === null && msg.type === 'init' && e.origin && e.origin !== 'null') {
      this.lockedOrigin = e.origin
      this.targetOrigin = e.origin
    }

    this.handler?.(msg)
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (this.disposed || !this.embedded) return
    const chord = detectBridgedChord(e)
    if (!chord) return
    e.preventDefault()
    e.stopImmediatePropagation()
    this.post({ type: 'shortcut', chord })
  }

  private post(body: OfficeGuestBody, transfer?: Transferable[]): void {
    if (this.disposed || !this.embedded) return
    // Never transmit document payloads to wildcard origin
    if (body.type === 'save-result' && this.targetOrigin === '*') return
    const envelope = {
      protocol: OFFICE_BRIDGE_PROTOCOL,
      v: OFFICE_BRIDGE_VERSION,
      sessionId: this.sessionId,
      ...body
    } as OfficeGuestMessage
    if (transfer && transfer.length > 0) {
      window.parent.postMessage(envelope, this.targetOrigin, transfer)
    } else {
      window.parent.postMessage(envelope, this.targetOrigin)
    }
  }

  sendReady(engineVersion: string, capabilities: OfficeEngineCapabilities): void {
    this.post({
      type: 'ready',
      engineId: 'univer-sheets',
      engineVersion,
      capabilities
    })
  }

  sendLoadedOk(reqId: string, meta?: OfficeDocumentMeta): void {
    this.post({ type: 'loaded', reqId, ok: true, meta })
  }

  sendLoadedError(reqId: string, error: string): void {
    this.post({ type: 'loaded', reqId, ok: false, error })
  }

  sendDirty(dirty: boolean): void {
    this.post({ type: 'dirty', dirty })
  }

  sendSaveOk(reqId: string, payload: OfficeSavePayload): void {
    const transfer: Transferable[] = payload.format === 'bytes' ? [payload.buffer] : []
    this.post({ type: 'save-result', reqId, ok: true, payload }, transfer)
  }

  sendSaveError(reqId: string, error: string): void {
    this.post({ type: 'save-result', reqId, ok: false, error })
  }

  sendSelection(selection: OfficeSelectionInfo | null): void {
    this.post({ type: 'selection', selection })
  }

  sendViewState(state: unknown): void {
    this.post({ type: 'view-state', state })
  }

  sendFocus(): void {
    this.post({ type: 'focus' })
  }

  sendNotify(level: 'info' | 'success' | 'warn' | 'error', message: string): void {
    this.post({ type: 'notify', level, message })
  }

  openExternal(url: string): void {
    if (!url) return
    this.post({ type: 'open-external', url })
  }

  sendDisposed(reqId: string): void {
    this.post({ type: 'disposed', reqId })
  }

  destroy(): void {
    if (this.disposed) return
    this.disposed = true
    window.removeEventListener('message', this.onMessageBound)
    window.removeEventListener('keydown', this.onKeyDownBound, true)
    window.removeEventListener('focus', this.onFocusBound)
    window.removeEventListener('pointerdown', this.onFocusBound, true)
  }
}

export function applyHostThemeTokens(theme: OfficeThemePayload): void {
  const root = document.documentElement
  root.dataset.bynderyTheme = theme.dark ? 'dark' : 'light'
  const t = theme.tokens
  if (!t) return
  root.style.setProperty('--byndery-bg', t.bg)
  root.style.setProperty('--byndery-surface', t.surface)
  root.style.setProperty('--byndery-surface-2', t.surface2)
  root.style.setProperty('--byndery-border', t.border)
  root.style.setProperty('--byndery-text', t.text)
  root.style.setProperty('--byndery-muted', t.muted)
  root.style.setProperty('--byndery-accent', t.accent)
}
