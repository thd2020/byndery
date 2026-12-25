import {
  BRIDGED_HOST_CHORDS,
  OFFICE_BRIDGE_PROTOCOL,
  OFFICE_BRIDGE_VERSION,
  chordFromKeyboardEvent,
  isOfficeBridgeEnvelope,
  type OfficeEngineCapabilities,
  type OfficeGuestMessage,
  type OfficeGuestPayload,
  type OfficeHostMessage,
} from './protocol'

export interface BridgeHandlers {
  onInit: (msg: Extract<OfficeHostMessage, { type: 'init' }>) => void | Promise<void>
  onReload: (msg: Extract<OfficeHostMessage, { type: 'reload' }>) => void | Promise<void>
  onRequestSave: (
    msg: Extract<OfficeHostMessage, { type: 'request-save' }>
  ) => void | Promise<void>
  onMarkSaved: () => void
  onTheme: (msg: Extract<OfficeHostMessage, { type: 'theme' }>) => void
  onCommand: (msg: Extract<OfficeHostMessage, { type: 'command' }>) => void
  onFocus: () => void
  onDispose: (msg: Extract<OfficeHostMessage, { type: 'dispose' }>) => void | Promise<void>
}

export class UmoOfficeBridge {
  readonly sessionId: string
  private lockedOrigin: string | null
  private handlers: BridgeHandlers
  private messageListener: (e: MessageEvent) => void
  private keydownListener: (e: KeyboardEvent) => void
  private focusListener: () => void
  private disposed = false

  constructor(handlers: BridgeHandlers) {
    this.handlers = handlers

    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''))
    this.sessionId = params.get('sessionId') || ''
    const rawOrigin = params.get('hostOrigin')
    this.lockedOrigin = rawOrigin && rawOrigin !== 'null' ? rawOrigin : null

    this.messageListener = (e: MessageEvent) => {
      if (this.disposed) return
      if (e.source !== window.parent) return
      if (!isOfficeBridgeEnvelope(e.data)) return
      if (this.sessionId && e.data.sessionId !== this.sessionId) return

      if (this.lockedOrigin) {
        if (e.origin !== this.lockedOrigin) return
      } else if ((e.data as OfficeHostMessage).type === 'init') {
        if (e.origin && e.origin !== 'null') {
          this.lockedOrigin = e.origin
        }
      } else {
        return
      }

      const msg = e.data as OfficeHostMessage
      switch (msg.type) {
        case 'init':
          void this.handlers.onInit(msg)
          break
        case 'reload':
          void this.handlers.onReload(msg)
          break
        case 'request-save':
          void this.handlers.onRequestSave(msg)
          break
        case 'mark-saved':
          this.handlers.onMarkSaved()
          break
        case 'theme':
          this.handlers.onTheme(msg)
          break
        case 'command':
          this.handlers.onCommand(msg)
          break
        case 'focus':
          this.handlers.onFocus()
          break
        case 'dispose':
          void this.handlers.onDispose(msg)
          break
      }
    }

    // Capture-phase keyboard bridge: intercepts Byndery host chords before Umo / hotkeys-js
    this.keydownListener = (e: KeyboardEvent) => {
      if (this.disposed) return
      const chord = chordFromKeyboardEvent(e)
      if (!chord || !BRIDGED_HOST_CHORDS.has(chord)) return
      e.preventDefault()
      e.stopImmediatePropagation()
      this.send({ type: 'shortcut', chord })
    }

    this.focusListener = () => {
      if (this.disposed) return
      this.send({ type: 'focus' })
    }

    window.addEventListener('message', this.messageListener)
    window.addEventListener('keydown', this.keydownListener, true)
    window.addEventListener('focusin', this.focusListener)
  }

  sendReady(engineVersion: string, capabilities: OfficeEngineCapabilities): void {
    const target = this.lockedOrigin ?? '*'
    const envelope: OfficeGuestMessage = {
      protocol: OFFICE_BRIDGE_PROTOCOL,
      v: OFFICE_BRIDGE_VERSION,
      sessionId: this.sessionId,
      type: 'ready',
      engineId: 'umo-editor',
      engineVersion,
      capabilities,
    }
    window.parent.postMessage(envelope, target)
  }

  send(payload: OfficeGuestPayload, transfer?: Transferable[]): void {
    if (this.disposed) return
    const target = this.lockedOrigin
    if (!target) {
      // Never leak file bytes or selection data to wildcard origin
      if (
        payload.type === 'save-result' ||
        payload.type === 'request-export' ||
        payload.type === 'selection'
      ) {
        return
      }
      const fallback = {
        protocol: OFFICE_BRIDGE_PROTOCOL,
        v: OFFICE_BRIDGE_VERSION,
        sessionId: this.sessionId,
        ...payload,
      } as OfficeGuestMessage
      window.parent.postMessage(fallback, '*')
      return
    }

    const msg = {
      protocol: OFFICE_BRIDGE_PROTOCOL,
      v: OFFICE_BRIDGE_VERSION,
      sessionId: this.sessionId,
      ...payload,
    } as OfficeGuestMessage

    if (transfer && transfer.length > 0) {
      window.parent.postMessage(msg, target, transfer)
    } else {
      window.parent.postMessage(msg, target)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    window.removeEventListener('message', this.messageListener)
    window.removeEventListener('keydown', this.keydownListener, true)
    window.removeEventListener('focusin', this.focusListener)
  }
}
