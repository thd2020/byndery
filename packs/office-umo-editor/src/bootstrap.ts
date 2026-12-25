// Runs BEFORE `@umoteam/editor` executes any module or lifecycle code.
// 0. Ensure `global` alias exists on `globalThis` for browser bundles (e.g. @turbodocx/html-to-docx).
if (typeof (globalThis as Record<string, unknown>).global === 'undefined') {
  ;(globalThis as Record<string, unknown>).global = globalThis
}

// 1. Blocks Umo Editor's internal `beforeunload` handler so Byndery's host owns all
//    unsaved-tab close prompts without duplicate WebView "Leave site?" dialogs.
const nativeAddEventListener = window.addEventListener.bind(window)
window.addEventListener = function patchedAddEventListener(
  type: string,
  listener: EventListenerOrEventListenerObject,
  options?: boolean | AddEventListenerOptions
): void {
  if (type === 'beforeunload') return
  nativeAddEventListener(type, listener, options)
} as typeof window.addEventListener

// 2. Pre-seed default theme & locale before Umo Editor reads `localStorage` on mount.
try {
  if (!localStorage.getItem('umo-editor:locale')) {
    localStorage.setItem('umo-editor:locale', 'en-US')
  }
  if (!localStorage.getItem('umo-editor:theme')) {
    localStorage.setItem('umo-editor:theme', 'light')
  }
} catch {
  // ignore storage restriction
}
