import { Channel, invoke } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { readImage, readText, writeText } from '@tauri-apps/plugin-clipboard-manager'
import { message, open, save } from '@tauri-apps/plugin-dialog'
import { openPath, openUrl, revealItemInDir } from '@tauri-apps/plugin-opener'
import type { Bridge, MenuAnchor, MenuItem, WindowBootInfo } from '../../shared/api'
import { capOutput, outputAllowed, redact, shouldRemember } from '../../shared/history'
import type { PackProgressEvent } from '../../shared/packs'

type CustomMenuRenderer = (items: MenuItem[], anchor?: MenuAnchor) => Promise<string | null>
type CustomConfirmRenderer = (message: string, detail: string, buttons: string[]) => Promise<number>

let customMenuRenderer: CustomMenuRenderer | null = null
let customConfirmRenderer: CustomConfirmRenderer | null = null

export function setCustomMenuRenderer(fn: CustomMenuRenderer | null): void {
  customMenuRenderer = fn
}

export function setCustomConfirmRenderer(fn: CustomConfirmRenderer | null): void {
  customConfirmRenderer = fn
}

declare global {
  interface Window {
    __BYNDERY__?: { platform: NodeJS.Platform; sys: WindowBootInfo }
    __TAURI_INTERNALS__?: unknown
  }
}

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
const boot = (typeof window !== 'undefined' && window.__BYNDERY__) || {
  platform: 'linux' as NodeJS.Platform,
  sys: { home: '/home/user', handoff: false } as WindowBootInfo
}
const native = (p: string): string => (boot.platform === 'win32' ? p.replace(/\//g, '\\') : p)

function toUint8(payload: unknown): Uint8Array {
  if (payload instanceof Uint8Array) return payload
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload)
  if (Array.isArray(payload)) return new Uint8Array(payload)
  if (typeof payload === 'string') return new TextEncoder().encode(payload)
  return new Uint8Array(0)
}

function createTauriBridge(): Bridge {
  const me = getCurrentWebviewWindow()
  const listen = <T>(event: string, cb: (payload: T) => void): (() => void) => {
    let cancelled = false
    let unlisten: (() => void) | null = null
    void me.listen<T>(event, (e) => {
      if (!cancelled) cb(e.payload)
    }).then((u) => {
      if (cancelled) u()
      else unlisten = u
    })
    return () => {
      cancelled = true
      unlisten?.()
      unlisten = null
    }
  }
  const on = <T>(event: string, cb: (payload: T) => void): (() => void) => listen<T>(event, cb)

  let handoffListenReady: Promise<void> = Promise.resolve()

  // Links open in the user's browser or mail client, never inside the app.
  window.open = ((url?: string | URL) => {
    const u = String(url ?? '')
    if (/^(?:https?|mailto):/i.test(u)) void openUrl(u)
    return null
  }) as typeof window.open

  const sys: WindowBootInfo = { ...boot.sys, windowsBuild: boot.sys.windowsBuild ?? undefined }
  on<string>('win:profile-changed', (profileId) => {
    if (profileId) sys.profileId = profileId
  })

  return {
    platform: boot.platform,
    sys,
    win: {
      minimize: () => void invoke('win_minimize'),
      toggleMaximize: () => void invoke('win_toggle_maximize'),
      close: () => void invoke('win_close'),
      forceClose: () => void invoke('win_force_close'),
      newWindow: (spec) => invoke('win_new', { spec: spec ?? {} }),
      openSettings: (page, activeProfileId) =>
        invoke('win_open_settings', { page: page ?? null, activeProfileId: activeProfileId ?? null }),
      onSettingsNavigate: (cb) => listen<string | null>('settings:navigate', cb),
      openFileInMain: (path) => invoke('win_open_file_in_main', { path }),
      openTabInMain: (profileId, opts) =>
        invoke('win_open_tab_in_main', { profileId, elevated: opts?.elevated ?? false }),
      onOpenTab: (cb) => listen<{ profileId: string; elevated?: boolean }>('win:open-tab', cb),
      setTitleBarColors: (bg, fg) =>
        void invoke('win_background', { color: bg, fg, translucent: bg === 'transparent' }),
      setTheme: (theme) => void invoke('win_set_theme', { theme }),
      setEffects: (material, dark) => invoke('win_set_effects', { material, dark }),
      setAlwaysOnTop: (onTop) => invoke('win_set_always_on_top', { on: onTop }),
      setProgressBar: (status, progress) => void invoke('win_set_progress_bar', { status, progress: progress ?? null }),
      requestAttention: (critical) => void invoke('win_request_attention', { critical: !!critical }),
      onMaximized: (cb) => on<boolean>('win:maximized', cb),
      onFocusChange: (cb) => on<boolean>('win:focus', cb),
      onCloseRequested: (cb) => listen<void>('win:close-requested', () => cb()),
      onMouseNav: (cb) => listen<'back' | 'forward'>('win:mouse-nav', cb),
      onDragDrop: (cb) => {
        void me.onDragDropEvent((ev) => {
          const p = ev.payload
          const dpr = window.devicePixelRatio || 1
          if (p.type === 'enter') cb({ type: 'enter', paths: p.paths, x: p.position.x / dpr, y: p.position.y / dpr })
          else if (p.type === 'over') cb({ type: 'over', paths: [], x: p.position.x / dpr, y: p.position.y / dpr })
          else if (p.type === 'drop') cb({ type: 'drop', paths: p.paths, x: p.position.x / dpr, y: p.position.y / dpr })
          else cb({ type: 'leave', paths: [], x: 0, y: 0 })
        })
      },
      ready: () => void invoke('win_ready')
    },
    workspace: {
      initial: () => invoke('ws_initial'),
      pick: async () => {
        const dir = await open({ directory: true })
        if (typeof dir !== 'string') return null
        const ws = dir.replace(/\\/g, '/')
        void invoke('ws_save', { dir: ws })
        return ws
      },
      pickFile: async (filters) => {
        const p = await open({ multiple: false, filters })
        return typeof p === 'string' ? p.replace(/\\/g, '/') : null
      },
      saveAs: async (defaultPath, filters) => {
        const p = await save({ defaultPath: native(defaultPath), filters })
        return p ? p.replace(/\\/g, '/') : null
      }
    },
    term: {
      create: (cwd, cols, rows, profile, onData, opts) => {
        const ch = new Channel<ArrayBuffer | Uint8Array | number[]>()
        ch.onmessage = (chunk) => onData(toUint8(chunk))
        return invoke('term_create', {
          args: { cwd, cols, rows, profile, elevated: opts?.elevated ?? false },
          onData: ch
        })
      },
      write: (id, data) => void invoke('term_write', { id, data }),
      silentCd: (id, dir) => invoke('term_silent_cd', { id, dir }),
      ack: (id, n) => void invoke('term_ack', { id, n }),
      resize: (id, cols, rows, pixelWidth, pixelHeight) =>
        void invoke('term_resize', { id, cols, rows, pixelWidth: pixelWidth ?? 0, pixelHeight: pixelHeight ?? 0 }),
      kill: (id) => void invoke('term_kill', { id }),
      onExit: (cb) => listen<[number, number]>('term:exit', ([id, code]) => cb(id, code)),
      attach: (id, cols, rows, onData) => {
        const ch = new Channel<ArrayBuffer | Uint8Array | number[]>()
        ch.onmessage = (chunk) => onData(toUint8(chunk))
        return invoke('term_attach', { id, cols, rows, onData: ch })
      },
      handoffs: async () => {
        await handoffListenReady
        return invoke('term_handoffs')
      },
      onHandoff: (cb) => {
        handoffListenReady = me
          .listen<number>('term:handoff', (e) => cb(e.payload))
          .then(
            () => undefined,
            () => undefined
          )
      }
    },
    fs: {
      list: (dir) => invoke('fs_list', { dir }),
      read: (path, opts) =>
        invoke('fs_read', {
          path,
          encoding: opts?.encoding ?? null,
          allowLarge: opts?.allowLarge ?? null
        }),
      probe: (path) => invoke('fs_probe', { path }),
      readHex: (path, offset, length, includeMeta) =>
        invoke('fs_read_hex', { path, offset, length, includeMeta: !!includeMeta }),
      inspectArchive: (path) => invoke('fs_inspect_archive', { path }),
      readArchiveEntry: (path, entryPath) => invoke('fs_read_archive_entry', { path, entryPath }),
      readArchiveEntryBytes: async (path, entryPath) =>
        toUint8(await invoke('fs_read_archive_entry_bytes', { path, entryPath })),
      inspectSqlite: (path) => invoke('fs_inspect_sqlite', { path }),
      querySqlite: (path, sql, limit, offset) =>
        invoke('fs_query_sqlite', { path, sql, limit: limit ?? 200, offset: offset ?? 0 }),
      inspectFont: (path) => invoke('fs_inspect_font', { path }),
      write: (path, text, opts) =>
        invoke('fs_write', {
          path,
          text,
          bom: opts?.bom ?? null,
          eol: opts?.eol ?? null,
          encoding: opts?.encoding ?? null
        }),
      inspectBinary: (path) => invoke('fs_inspect_binary', { path }),
      readBytes: async (path) => toUint8(await invoke('fs_read_bytes', { path })),
      writeBytes: (path, bytes, opts) =>
        invoke('fs_write_bytes', bytes, {
          headers: {
            'x-byndery-path': encodeURIComponent(path),
            'x-create-parents': opts?.createParents ? '1' : '0'
          }
        }),
      exportBytes: async (defaultPath, bytes, filters) => {
        const p = await save({ defaultPath: native(defaultPath), filters })
        if (!p) return null
        const norm = p.replace(/\\/g, '/')
        await invoke('fs_write_bytes', bytes, {
          headers: {
            'x-byndery-path': encodeURIComponent(norm),
            'x-create-parents': '1'
          }
        })
        return norm
      },
      saveAsset: (docPath, bytes, suggestedName, assetDirPattern) =>
        invoke('fs_save_asset', { docPath, bytes: Array.from(bytes), suggestedName, assetDirPattern }),
      exportFile: async (defaultPath, content) => {
        const p = await save({ defaultPath: native(defaultPath) })
        if (!p) return null
        const norm = p.replace(/\\/g, '/')
        await invoke('fs_export_file', { path: norm, content })
        return norm
      },
      stat: (path) => invoke('fs_stat', { path }),
      watch: (root) => invoke('fs_watch', { root }),
      unwatch: () => invoke('fs_unwatch'),
      watchFile: (path) => invoke('fs_watch_file', { path }),
      unwatchFile: (path) => invoke('fs_unwatch_file', { path }),
      onChange: (cb) => on('fs:change', cb),
      reveal: (p) => void revealItemInDir(native(p)),
      openExternal: (p) => {
        if (/^(?:https?|mailto):/i.test(p)) void openUrl(p)
        else void openPath(native(p))
      },
      drives: () => invoke('fs_drives'),
      find: (root) => invoke('fs_find', { root }),
      rename: (from, to) => invoke('fs_rename', { from, to }),
      copy: (src, dst, opts) =>
        invoke('fs_copy', { src, dst, autoRename: opts?.autoRename ?? null }),
      trash: (path) => invoke('fs_trash', { path }),
      deletePermanent: (path) => invoke('fs_delete_permanent', { path }),
      startDrag: (paths, mode) => invoke('fs_start_drag', { paths, mode: mode ?? null }),
      create: (path, dir) => invoke('fs_create', { path, dir }),
      captureBaseline: (path, text) => invoke('fs_capture_baseline', { path, text }),
      getBaseline: (path) => invoke('fs_get_baseline', { path }),
      listSessionChanges: (root) => invoke('fs_list_session_changes', { root }),
      resetBaselines: (root) => invoke('fs_reset_baselines', { root })
    },
    office: {
      parseSpreadsheet: (path) => invoke('office_parse_spreadsheet', { path }),
      parseLegacyDoc: (path) => invoke('office_parse_legacy_doc', { path }),
      parseLegacyPpt: (path) => invoke('office_parse_legacy_ppt', { path }),
      packEntryUrl: (packId) => invoke('office_pack_entry_url', { packId }),
      registerFileBlob: (path, opts) =>
        invoke('office_register_file_blob', { path, stripWatermarks: opts?.stripWatermarks ?? false }),
      releaseFileBlob: (blobId) => invoke('office_release_file_blob', { blobId }),
      readCleanBytes: async (path, stripWatermarks) => {
        const res = await invoke<{ bytes: unknown; watermarksStripped: number }>('office_read_clean_bytes', {
          path,
          stripWatermarks
        })
        return { bytes: toUint8(res.bytes), watermarksStripped: res.watermarksStripped ?? 0 }
      },
      loadUniver: (path) => invoke('office_load_univer', { path }),
      saveUniver: (path, originalPath, snapshotJson) =>
        invoke('office_save_univer', { path, originalPath, snapshotJson }),
      inspectFidelity: (path) => invoke('office_inspect_fidelity', { path }),
      previewFile: (path) => invoke('office_preview_file', { path })
    },
    git: {
      status: (root) => invoke('git_status', { root }),
      show: (path) => invoke('git_show', { path }),
      showRef: (root, spec) => invoke('git_show_ref', { root, spec }),
      stageFile: (path) => invoke('git_stage_file', { path }),
      unstageFile: (path) => invoke('git_unstage_file', { path }),
      stageFiles: (root, paths) => invoke('git_stage_files', { root, paths }),
      unstageFiles: (root, paths) => invoke('git_unstage_files', { root, paths }),
      stageAll: (root) => invoke('git_stage_all', { root }),
      unstageAll: (root) => invoke('git_unstage_all', { root }),
      revertFile: (path) => invoke('git_revert_file', { path }),
      discardAll: (root, includeUntracked) =>
        invoke('git_discard_all', { root, includeUntracked: !!includeUntracked }),
      applyPatch: (root, patch, opts) =>
        invoke('git_apply_patch', { root, patch, cached: !!opts?.cached, reverse: !!opts?.reverse }),
      commit: (root, message, opts) =>
        invoke('git_commit', {
          root,
          message,
          amend: !!opts?.amend,
          noVerify: !!opts?.noVerify,
          signOff: !!opts?.signOff
        }),
      lastCommitMessage: (root) => invoke('git_last_commit_message', { root }),
      undoLastCommit: (root) => invoke('git_undo_last_commit', { root }),
      branches: (root) => invoke('git_branches', { root }),
      checkout: (root, target, createNew) => invoke('git_checkout', { root, target, createNew: !!createNew }),
      createBranch: (root, name, startPoint) =>
        invoke('git_create_branch', { root, name, startPoint: startPoint ?? null }),
      deleteBranch: (root, name, force) => invoke('git_delete_branch', { root, name, force: !!force }),
      mergeBranch: (root, name) => invoke('git_merge_branch', { root, name }),
      fetch: (root) => invoke('git_fetch', { root }),
      pull: (root, rebase) => invoke('git_pull', { root, rebase: !!rebase }),
      push: (root, setUpstream) => invoke('git_push', { root, setUpstream: !!setUpstream }),
      init: (root) => invoke('git_init', { root }),
      log: (root, opts) =>
        invoke('git_log', {
          root,
          limit: opts?.limit ?? 80,
          skip: opts?.skip ?? 0,
          branch: opts?.branch ?? null,
          path: opts?.path ?? null,
          query: opts?.query ?? null
        }),
      commitFiles: (root, oid) => invoke('git_commit_files', { root, oid }),
      stashes: (root) => invoke('git_stashes', { root }),
      stashPush: (root, message, includeUntracked) =>
        invoke('git_stash_push', { root, message: message ?? null, includeUntracked: !!includeUntracked }),
      stashPop: (root, refName) => invoke('git_stash_pop', { root, refName }),
      stashApply: (root, refName) => invoke('git_stash_apply', { root, refName }),
      stashDrop: (root, refName) => invoke('git_stash_drop', { root, refName }),
      operationAction: (root, action) => invoke('git_operation_action', { root, action }),
      resolveConflict: (path, side) => invoke('git_resolve_conflict', { path, side }),
      gutterDiff: (path) => invoke('git_gutter_diff', { path }),
      blame: (path) => invoke('git_blame', { path })
    },
    lsp: {
      statuses: (root) => invoke('lsp_statuses', { root: root ?? null }),
      openDocument: (root, path, languageId, text) =>
        invoke('lsp_open_document', { root, path, languageId, text }),
      changeDocument: (path, version, text) => invoke('lsp_change_document', { path, version, text }),
      saveDocument: (path, text) => invoke('lsp_save_document', { path, text }),
      closeDocument: (path) => invoke('lsp_close_document', { path }),
      hover: (path, line, col) => invoke('lsp_hover', { path, line, col }),
      completion: (path, line, col) => invoke('lsp_completion', { path, line, col }),
      definition: (path, line, col) => invoke('lsp_definition', { path, line, col }),
      references: (path, line, col) => invoke('lsp_references', { path, line, col }),
      signatureHelp: (path, line, col) => invoke('lsp_signature_help', { path, line, col }),
      rename: (path, line, col, newName) => invoke('lsp_rename', { path, line, col, newName }),
      documentSymbols: (path) => invoke('lsp_document_symbols', { path }),
      onDiagnostics: (cb) => listen('lsp:diagnostics', cb)
    },
    symbols: {
      lookupDefinitions: (root, symbol, fromPath, limit) =>
        invoke('symbols_lookup_definitions', {
          root,
          symbol,
          fromPath: fromPath ?? null,
          limit: limit ?? 24
        }),
      findReferences: (root, symbol, limit) =>
        invoke('symbols_find_references', { root, symbol, limit: limit ?? 200 }),
      resolveImport: (root, fromPath, specifier) =>
        invoke('symbols_resolve_import', { root, fromPath, specifier }),
      lookupExternal: (root, languageId, module, symbol, fromPath) =>
        invoke('symbols_lookup_external', {
          root,
          languageId,
          module,
          symbol: symbol ?? null,
          fromPath: fromPath ?? null
        }),
      searchText: (root, query, opts) =>
        invoke('workspace_search_text', {
          root,
          query,
          caseSensitive: !!opts?.caseSensitive,
          wholeWord: !!opts?.wholeWord,
          regex: !!opts?.regex,
          includeGlob: opts?.includeGlob ?? null,
          excludeGlob: opts?.excludeGlob ?? null,
          limit: opts?.limit ?? 1000
        }),
      replaceInFiles: (root, query, replacement, opts) =>
        invoke('workspace_replace_in_files', {
          root,
          query,
          replacement,
          caseSensitive: !!opts?.caseSensitive,
          wholeWord: !!opts?.wholeWord,
          regex: !!opts?.regex,
          includeGlob: opts?.includeGlob ?? null,
          excludeGlob: opts?.excludeGlob ?? null,
          paths: opts?.paths ?? null
        })
    },
    fonts: {
      list: () => invoke('fonts_list')
    },
    packs: {
      list: () => invoke('packs_list'),
      readGrammars: () => invoke('packs_read_grammars'),
      install: (id, onProgress) => {
        const ch = new Channel<PackProgressEvent>()
        ch.onmessage = onProgress
        return invoke('packs_install', { id, onProgress: ch })
      },
      repair: (id, onProgress) => {
        const ch = new Channel<PackProgressEvent>()
        ch.onmessage = onProgress
        return invoke('packs_repair', { id, onProgress: ch })
      },
      uninstall: (id) => invoke('packs_uninstall', { id }),
      cancel: (id) => invoke('packs_cancel', { id }),
      addCustom: (source) => invoke('packs_add_custom', { source }),
      removeCustom: (id) => invoke('packs_remove_custom', { id }),
      probeMirrors: () => invoke('packs_probe_mirrors'),
      onChanged: (cb) => listen<void>('packs:changed', () => cb())
    },
    editors: {
      detect: () => invoke('editors_detect'),
      openIn: (ideId, workspace, file, line, col) =>
        invoke('editors_open_in', { ideId, workspace, file, line: line ?? null, col: col ?? null })
    },
    integrations: {
      status: () => invoke('integrations_status'),
      snippets: () => invoke('integrations_snippets'),
      updateWorkspace: (root) => invoke('integrations_update_workspace', { root }),
      reportSelection: (sel) => void invoke('integrations_report_selection', { selection: sel }),
      reportEditors: (tabs) => void invoke('integrations_report_editors', { tabs }),
      sendAtMention: (filePath, lineStart, lineEnd) =>
        invoke('integrations_send_at_mention', { filePath, lineStart: lineStart ?? null, lineEnd: lineEnd ?? null }),
      resolveDiff: (tabName, decision, finalContents) =>
        invoke('integrations_resolve_diff', { tabName, decision, finalContents: finalContents ?? null }),
      completeWait: (waitId) => void invoke('integrations_complete_wait', { waitId }),
      onOpenFile: (cb) => on('integration:open-file', cb),
      onOpenDiff: (cb) => on('integration:open-diff', cb),
      onCloseDiff: (cb) => on('integration:close-diff', cb),
      onSetLayout: (cb) => on('integration:set-layout', cb),
      onNotify: (cb) => on('integration:notify', cb),
      onStatusChange: (cb) => on('integration:status', cb)
    },
    clipboard: {
      write: (t) => void writeText(t),
      read: async () => (await readText().catch(() => '')) ?? '',
      readImagePng: async () => {
        let img: Awaited<ReturnType<typeof readImage>> | null = null
        try {
          img = await readImage()
          const rgba = await img.rgba()
          const size = await img.size()
          if (!rgba.length || !size.width || !size.height) return null
          const canvas = document.createElement('canvas')
          canvas.width = size.width
          canvas.height = size.height
          const ctx = canvas.getContext('2d')
          if (!ctx) return null
          const imageData = new ImageData(new Uint8ClampedArray(rgba), size.width, size.height)
          ctx.putImageData(imageData, 0, 0)
          const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'))
          if (!blob) return null
          return new Uint8Array(await blob.arrayBuffer())
        } catch {
          return null
        } finally {
          if (img) await img.close().catch(() => {})
        }
      }
    },
    history: {
      record: (r) => {
        if (!shouldRemember(r.command)) return Promise.resolve()
        const out = outputAllowed(r.command) ? capOutput(redact(r.output)) : { text: '', capped: false }
        return invoke('history_record', {
          record: { ...r, command: redact(r.command), output: out.text, truncated: r.truncated || out.capped }
        }).then(
          () => undefined,
          () => undefined
        )
      },
      get: (id) => invoke('history_get', { id }),
      search: (query) => invoke('history_search', { query }),
      output: (id) => invoke('history_output', { id }),
      remove: (id) => invoke('history_remove', { id }),
      clear: () => invoke('history_clear')
    },
    settings: {
      get: () => invoke('settings_get'),
      set: (path, value) => invoke('settings_set', { path, value }),
      reset: (path) => invoke('settings_reset', { path }),
      importWindowsTerminal: () => invoke('settings_import_wt'),
      onChange: (cb) => on('settings:changed', cb)
    },
    updates: {
      get: () => invoke('updates_get'),
      check: () => invoke('updates_check'),
      setEnabled: (enabled) => invoke('updates_set_enabled', { enabled }),
      install: () => invoke('updates_install'),
      onChange: (cb) => on('updates:changed', cb)
    },
    defaultTerminal: {
      get: () => invoke('defterm_get'),
      set: (enabled) => invoke('defterm_set', { enabled })
    },
    fileUrl: (abs) => {
      const path = encodeURI(abs.replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F')
      const rooted = path.startsWith('/') ? path : '/' + path
      return boot.platform === 'win32' ? `http://byndery-file.localhost${rooted}` : `byndery-file://localhost${rooted}`
    },
    menu: (items, anchor) => {
      if (customMenuRenderer) return customMenuRenderer(items, anchor)
      return invoke('menu_popup', { items })
    },
    confirm: async (text, detail, buttons) => {
      if (customConfirmRenderer) return customConfirmRenderer(text, detail, buttons)
      const [first, second = 'Cancel', third] = buttons
      const choice = await message(detail ? `${text}\n\n${detail}` : text, {
        title: 'Byndery',
        kind: 'warning',
        buttons: third ? { yes: first, no: second, cancel: third } : { ok: first, cancel: second }
      })
      const i = buttons.indexOf(choice)
      if (i >= 0) return i
      if (choice === 'Ok' || choice === 'Yes') return 0
      if (choice === 'No' && third) return 1
      return buttons.length - 1
    },
    devtools: () => void invoke('win_devtools')
  }
}

// Browser preview fallback (active only when running Vite directly outside Tauri).
import { createBrowserPreviewBridge } from './preview-bridge'

const rawApi: Bridge = isTauri ? createTauriBridge() : createBrowserPreviewBridge()
if (!isTauri) {
  const fallbackMenu = rawApi.menu.bind(rawApi)
  rawApi.menu = (items, anchor) => {
    if (customMenuRenderer) return customMenuRenderer(items, anchor)
    return fallbackMenu(items, anchor)
  }
  const fallbackConfirm = rawApi.confirm.bind(rawApi)
  rawApi.confirm = (text, detail, buttons) => {
    if (customConfirmRenderer) return customConfirmRenderer(text, detail, buttons)
    return fallbackConfirm(text, detail, buttons)
  }
}

export const api: Bridge = rawApi

/** Picks a folder via native dialog without overwriting the persisted workspace state. */
export async function pickFolder(): Promise<string | null> {
  if (!isTauri) return api.workspace.pick()
  const dir = await open({ directory: true })
  return typeof dir === 'string' ? dir.replace(/\\/g, '/') : null
}

export const isMac = api.platform === 'darwin'

export class Emitter<T> {
  private fns = new Set<(v: T) => void>()
  on(fn: (v: T) => void): () => void {
    this.fns.add(fn)
    return () => this.fns.delete(fn)
  }
  emit(v: T): void {
    for (const fn of this.fns) fn(v)
  }
}

export const h = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string
): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag)
  if (cls) el.className = cls
  if (text != null) el.textContent = text
  return el
}

export const icon = (paths: string, viewBox = '0 0 16 16'): SVGSVGElement => {
  const t = document.createElement('template')
  t.innerHTML = `<svg viewBox="${viewBox}" aria-hidden="true">${paths}</svg>`
  return t.content.firstElementChild as SVGSVGElement
}

export const ICON = {
  close: '<path d="m4.5 4.5 7 7m0-7-7 7" />',
  chevron: '<path d="m6 4 4 4-4 4" />'
}
