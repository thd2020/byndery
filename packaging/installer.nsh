; Byndery's NSIS hooks (bundle.windows.nsis.installerHooks).
;
; Works together with packaging/installer.nsi (perMachine, RequestExecutionLevel admin,
; default C:\Program Files\Byndery):
; - Pre-install: migrates legacy Electron 0.0.1 (%LOCALAPPDATA%\Programs\byndery) and
;   legacy per-user Tauri 0.0.2/0.1.0 (%LOCALAPPDATA%\byndery) while preserving
;   %APPDATA%\byndery settings, history, and optional packs.
; - Post-install: registers HKLM App Paths, byndery:// protocol, Explorer folder/file
;   context menus & "Open with" SupportedTypes (when checked), safely updates Machine
;   PATH (preserving REG_EXPAND_SZ and arbitrarily long PATH values), and refreshes or
;   enables byndery-handoff.exe via nsis_tauri_utils::RunAsUser so HKCU writes target
;   the real interactive desktop user even under Over-the-Shoulder UAC.
; - Pre/Post-uninstall (when $UpdateMode <> 1): restores user HKCU defaults via
;   RunAsUser (--disable / --unintegrate), waits cleanly for locks to release, removes
;   all HKLM Explorer menus, Applications, App Paths, byndery:// protocol, and removes
;   $INSTDIR from Machine PATH.

!define BYNDERY_SHELL_DIR "Software\Classes\Directory\shell\byndery"
!define BYNDERY_SHELL_BG "Software\Classes\Directory\Background\shell\byndery"
!define BYNDERY_SHELL_DRIVE "Software\Classes\Drive\shell\byndery"
!define BYNDERY_SHELL_FILE "Software\Classes\*\shell\byndery"
!define BYNDERY_APPS_KEY "Software\Classes\Applications\byndery.exe"
!define BYNDERY_APP_PATHS "Software\Microsoft\Windows\CurrentVersion\App Paths\byndery.exe"
!define BYNDERY_PROTO_KEY "Software\Classes\byndery"

; Broadcast WM_SETTINGCHANGE ("Environment") so new shells pick up PATH changes immediately.
!macro BynderyBroadcastEnvChange
  System::Call 'user32::SendMessageTimeoutW(p 0xFFFF, i 0x001A, p 0, w "Environment", i 0x0002, i 2000, *p .r0)'
!macroend

; Notify Explorer that shell associations / context menus changed (SHCNE_ASSOCCHANGED).
!macro BynderyNotifyShell
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

; Safely add or remove a directory from Machine or User PATH via .NET Registry APIs:
; - Never suffers from NSIS's 1024-char ReadRegStr truncation on long PATH strings.
; - Preserves REG_EXPAND_SZ and unexpanded %SystemRoot% / %VAR% tokens.
; - Case-insensitive, trailing-backslash-normalized deduplication.
!macro BynderyModifyPath rootKey subKey action targetDir
  Push $0
  Push $1
  ${If} "${targetDir}" != ""
    System::Call 'kernel32::SetEnvironmentVariableW(w "BYNDERY_PATH_TARGET", w "${targetDir}")'
    StrCpy $1 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    ${If} ${RunningX64}
      ${If} ${FileExists} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
        StrCpy $1 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
      ${EndIf}
    ${EndIf}
    !if "${action}" == "add"
      nsExec::ExecToLog `"$1" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = ($$env:BYNDERY_PATH_TARGET).Trim().TrimEnd([char]92); if (-not $$d) { exit 0 }; $$k = [Microsoft.Win32.Registry]::${rootKey}.OpenSubKey('${subKey}', $$true); if ($$null -eq $$k) { exit 1 }; try { $$cur = [string]$$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$parts = @($$cur -split ';' | Where-Object { $$_ -and $$_.Trim() }); $$has = $$parts | Where-Object { $$_.Trim().TrimEnd([char]92).ToLowerInvariant() -eq $$d.ToLowerInvariant() }; if (-not $$has) { $$k.SetValue('Path', (($$parts + $$d) -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString) } } finally { $$k.Close() }"`
    !else
      nsExec::ExecToLog `"$1" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = ($$env:BYNDERY_PATH_TARGET).Trim().TrimEnd([char]92); if (-not $$d) { exit 0 }; $$k = [Microsoft.Win32.Registry]::${rootKey}.OpenSubKey('${subKey}', $$true); if ($$null -eq $$k) { exit 0 }; try { $$cur = [string]$$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$parts = @($$cur -split ';' | Where-Object { $$_ -and $$_.Trim() }); $$kept = @($$parts | Where-Object { $$_.Trim().TrimEnd([char]92).ToLowerInvariant() -ne $$d.ToLowerInvariant() }); if ($$kept.Count -ne $$parts.Count) { $$k.SetValue('Path', ($$kept -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString) } } finally { $$k.Close() }"`
    !endif
    Pop $0
    System::Call 'kernel32::SetEnvironmentVariableW(w "BYNDERY_PATH_TARGET", p 0)'
    !insertmacro BynderyBroadcastEnvChange
  ${EndIf}
  Pop $1
  Pop $0
!macroend

; Wait briefly (up to ~2s) for an async RunAsUser child to release its image lock on filePath.
!macro BynderyWaitUnlocked filePath
  !define _BWU_ID ${__LINE__}
  ${If} ${FileExists} "${filePath}"
    Push $0
    Push $1
    StrCpy $1 0
    _bwu_loop_${_BWU_ID}:
      ; Request DELETE access (0x00010000) with no sharing (0) on OPEN_EXISTING (3).
      ; Succeeds only when no running process maps the executable image.
      System::Call 'kernel32::CreateFileW(w "${filePath}", i 0x00010000, i 0, p 0, i 3, i 0, p 0) p .r0'
      ${If} $0 P<> -1
        System::Call 'kernel32::CloseHandle(p r0)'
        Goto _bwu_done_${_BWU_ID}
      ${EndIf}
      IntOp $1 $1 + 1
      IntCmp $1 20 _bwu_done_${_BWU_ID} 0 _bwu_done_${_BWU_ID}
      Sleep 100
      Goto _bwu_loop_${_BWU_ID}
    _bwu_done_${_BWU_ID}:
    Pop $1
    Pop $0
  ${EndIf}
  !undef _BWU_ID
!macroend

; Register SupportedTypes under HKLM\Software\Classes\Applications\byndery.exe
; so byndery appears cleanly in Windows "Open with" without hijacking defaults.
!macro BynderyWriteSupportedTypes
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".md" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".markdown" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".mdx" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".txt" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".log" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".json" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".jsonc" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".toml" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".yaml" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".yml" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".ini" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".cfg" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".conf" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".env" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".xml" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".csv" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".tsv" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".psv" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".tab" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".xlsx" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".xlsm" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".xlsb" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".xls" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".ods" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".docx" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".docm" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".dotx" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".dotm" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".doc" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".odt" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".rtf" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".pptx" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".pptm" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".ppsx" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".potx" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".ppt" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".odp" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".pdf" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".ts" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".tsx" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".js" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".jsx" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".mjs" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".cjs" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".rs" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".py" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".go" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".c" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".cpp" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".h" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".hpp" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".cs" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".java" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".rb" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".php" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".sh" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".bash" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".zsh" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".ps1" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".bat" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".cmd" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".css" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".scss" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".html" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".htm" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".sql" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".diff" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".patch" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".dockerfile" ""
  WriteRegStr HKLM "${BYNDERY_APPS_KEY}\SupportedTypes" ".gitignore" ""
!macroend

; Delete a stale HKCU Explorer menu key if its command points into a removed legacy dir.
!macro BynderyCleanStaleHkcuMenuKey subKey legacyDir
  Push $0
  Push $1
  ReadRegStr $0 HKCU "${subKey}\command" ""
  ${If} $0 != ""
    ${StrLoc} $1 $0 "${legacyDir}" ">"
    ${If} $1 != ""
      DeleteRegKey HKCU "${subKey}"
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Under perMachine (SetShellVarContext all), $LOCALAPPDATA resolves to C:\ProgramData.
  ; Temporarily switch to current-user shell context to detect and cleanly migrate
  ; legacy per-user installations without touching %APPDATA%\byndery settings or history.
  SetShellVarContext current

  ; 1. Legacy Electron 0.0.1 (%LOCALAPPDATA%\Programs\byndery)
  StrCpy $R0 "$LOCALAPPDATA\Programs\byndery"
  ${If} ${FileExists} "$R0\Uninstall byndery.exe"
    DetailPrint "Removing legacy Byndery 0.0.1 installation..."
    ExecWait '"$R0\Uninstall byndery.exe" /S --updated _?=$R0'
    Delete "$R0\Uninstall byndery.exe"
    RMDir /r "$R0"
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$R0\byndery.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$R0\byndery.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}

  ; 2. Legacy per-user Tauri 0.0.2 / 0.1.0 (HKCU\...\Uninstall\byndery or %LOCALAPPDATA%\byndery)
  StrCpy $R1 ""
  ReadRegStr $R2 HKCU "${UNINSTKEY}" "UninstallString"
  ${If} $R2 != ""
    ; Strip optional surrounding quotes around UninstallString.
    StrCpy $R3 $R2 1
    ${If} $R3 == '"'
      StrCpy $R2 $R2 -1 1
    ${EndIf}
    ${GetParent} $R2 $R1
  ${EndIf}
  ${If} $R1 == ""
    ${If} ${FileExists} "$LOCALAPPDATA\${PRODUCTNAME}\uninstall.exe"
      StrCpy $R1 "$LOCALAPPDATA\${PRODUCTNAME}"
    ${EndIf}
  ${EndIf}

  ; Strip any trailing backslash from $R1 before comparing against $INSTDIR.
  ${If} $R1 != ""
    StrCpy $R3 $R1 1 -1
    ${If} $R3 == "\"
      StrCpy $R1 $R1 -1
    ${EndIf}
  ${EndIf}

  ${If} $R1 != ""
  ${AndIf} $R1 != $INSTDIR
  ${AndIf} ${FileExists} "$R1\uninstall.exe"
    DetailPrint "Migrating previous per-user Byndery installation..."
    !insertmacro CheckIfAppIsRunning "$R1\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    ; /S /UPDATE removes old binaries & HKCU uninstall key while preserving %APPDATA%\byndery.
    ExecWait '"$R1\uninstall.exe" /S /UPDATE _?=$R1'
    Delete "$R1\uninstall.exe"
    RMDir "$R1"

    ; Remove stale per-user shortcuts pointing at the migrated per-user folder.
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$R1\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$R1\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Clean leftover HKCU uninstall & install-dir registry keys.
    DeleteRegKey HKCU "${UNINSTKEY}"
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" ""
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    ; Clean stale HKCU Explorer menu entries pointing at the removed per-user copy
    ; so they do not shadow the new HKLM machine-wide Explorer menus.
    !insertmacro BynderyCleanStaleHkcuMenuKey "${BYNDERY_SHELL_DIR}" "$R1"
    !insertmacro BynderyCleanStaleHkcuMenuKey "${BYNDERY_SHELL_BG}" "$R1"
    !insertmacro BynderyCleanStaleHkcuMenuKey "${BYNDERY_SHELL_DRIVE}" "$R1"
    !insertmacro BynderyCleanStaleHkcuMenuKey "${BYNDERY_SHELL_FILE}" "$R1"

    ; Remove migrated legacy dir from per-user PATH if /ADDCLI had added it.
    !insertmacro BynderyModifyPath "CurrentUser" "Environment" "remove" "$R1"
  ${EndIf}

  ; Restore perMachine shell/registry context (SetShellVarContext all + SetRegView 64).
  !insertmacro SetContext
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 0. Ensure existing lowercase shortcuts from pre-Byndery installs update their NTFS filename casing.
  ${If} $OptShortcuts = 1
  ${AndIf} $NoShortcutMode <> 1
    ${If} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
      System::Call 'kernel32::MoveFileExW(w "$DESKTOP\byndery.lnk", w "$DESKTOP\${PRODUCTNAME}.lnk", i 1)'
    ${EndIf}
    ${If} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      System::Call 'kernel32::MoveFileExW(w "$SMPROGRAMS\byndery.lnk", w "$SMPROGRAMS\${PRODUCTNAME}.lnk", i 1)'
    ${EndIf}
  ${EndIf}

  ; 1. Always register HKLM App Paths (enables Win+R "byndery" and shell lookup).
  WriteRegStr HKLM "${BYNDERY_APP_PATHS}" "" "$INSTDIR\${MAINBINARYNAME}.exe"
  WriteRegStr HKLM "${BYNDERY_APP_PATHS}" "Path" "$INSTDIR"

  ; 2. Always register byndery:// URL protocol in HKLM.
  WriteRegStr HKLM "${BYNDERY_PROTO_KEY}" "" "URL:${PRODUCTNAME} Protocol"
  WriteRegStr HKLM "${BYNDERY_PROTO_KEY}" "URL Protocol" ""
  WriteRegStr HKLM "${BYNDERY_PROTO_KEY}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
  WriteRegStr HKLM "${BYNDERY_PROTO_KEY}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""

  ; 3. Explorer folder & background context menus ("Open in Byndery").
  ${If} $OptExplorerFolder = 1
    WriteRegStr HKLM "${BYNDERY_SHELL_DIR}" "" "Open in ${PRODUCTNAME}"
    WriteRegStr HKLM "${BYNDERY_SHELL_DIR}" "Icon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr HKLM "${BYNDERY_SHELL_DIR}\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%V$\""

    WriteRegStr HKLM "${BYNDERY_SHELL_BG}" "" "Open in ${PRODUCTNAME}"
    WriteRegStr HKLM "${BYNDERY_SHELL_BG}" "Icon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr HKLM "${BYNDERY_SHELL_BG}\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%V$\""

    ; Drive roots end in `\` (`C:\`); appending `.` prevents escaping the closing quote.
    WriteRegStr HKLM "${BYNDERY_SHELL_DRIVE}" "" "Open in ${PRODUCTNAME}"
    WriteRegStr HKLM "${BYNDERY_SHELL_DRIVE}" "Icon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr HKLM "${BYNDERY_SHELL_DRIVE}\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%V.$\""
  ${ElseIf} $UpdateMode <> 1
    DeleteRegKey HKLM "${BYNDERY_SHELL_DIR}"
    DeleteRegKey HKLM "${BYNDERY_SHELL_BG}"
    DeleteRegKey HKLM "${BYNDERY_SHELL_DRIVE}"
  ${EndIf}

  ; 4. Explorer file context menu ("Open with Byndery") & Windows "Open with" list.
  ${If} $OptExplorerFile = 1
    WriteRegStr HKLM "${BYNDERY_SHELL_FILE}" "" "Open with ${PRODUCTNAME}"
    WriteRegStr HKLM "${BYNDERY_SHELL_FILE}" "Icon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr HKLM "${BYNDERY_SHELL_FILE}\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""

    WriteRegStr HKLM "${BYNDERY_APPS_KEY}" "FriendlyAppName" "${PRODUCTNAME}"
    WriteRegStr HKLM "${BYNDERY_APPS_KEY}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr HKLM "${BYNDERY_APPS_KEY}\shell\open" "" "Open with ${PRODUCTNAME}"
    WriteRegStr HKLM "${BYNDERY_APPS_KEY}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
    !insertmacro BynderyWriteSupportedTypes
  ${ElseIf} $UpdateMode <> 1
    DeleteRegKey HKLM "${BYNDERY_SHELL_FILE}"
    DeleteRegKey HKLM "${BYNDERY_APPS_KEY}"
  ${EndIf}

  !insertmacro BynderyNotifyShell

  ; 5. System (Machine) PATH registration for byndery-cli.exe.
  ${If} ${FileExists} "$INSTDIR\byndery-cli.exe"
    ${If} $OptAddCliPath = 1
      DetailPrint "Adding byndery-cli to system PATH..."
      !insertmacro BynderyModifyPath "LocalMachine" "SYSTEM\CurrentControlSet\Control\Session Manager\Environment" "add" "$INSTDIR"
    ${ElseIf} $UpdateMode <> 1
      ${IfNot} ${Silent}
        !insertmacro BynderyModifyPath "LocalMachine" "SYSTEM\CurrentControlSet\Control\Session Manager\Environment" "remove" "$INSTDIR"
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; 6. Default Windows terminal registration via RunAsUser so HKCU writes target
  ;    the real interactive desktop user even under Over-the-Shoulder UAC.
  ${If} ${FileExists} "$INSTDIR\handoff\byndery-handoff.exe"
    ${If} $OptDefaultTerm = 1
      DetailPrint "Setting Byndery as the default Windows terminal..."
      nsis_tauri_utils::RunAsUser "$INSTDIR\handoff\byndery-handoff.exe" "--enable"
    ${ElseIf} $DefaultTermWasEnabled = 1
    ${AndIf} $UpdateMode <> 1
    ${AndIf} $PassiveMode <> 1
      ${IfNot} ${Silent}
        DetailPrint "Restoring previous default Windows terminal..."
        nsis_tauri_utils::RunAsUser "$INSTDIR\handoff\byndery-handoff.exe" "--disable"
      ${Else}
        nsis_tauri_utils::RunAsUser "$INSTDIR\handoff\byndery-handoff.exe" "--refresh"
      ${EndIf}
    ${Else}
      nsis_tauri_utils::RunAsUser "$INSTDIR\handoff\byndery-handoff.exe" "--refresh"
    ${EndIf}
  ${EndIf}

  ; 7. Compatibility with legacy 0.0.1 updater (`/S --force-run`).
  ${GetParameters} $InstallerArgs
  ClearErrors
  ${GetOptions} $InstallerArgs "--force-run" $0
  ${IfNot} ${Errors}
    nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; Updates keep integrations intact; a real uninstall restores user HKCU defaults
  ; via RunAsUser (real desktop user) before binaries are deleted.
  ${If} $UpdateMode <> 1
    ${If} ${FileExists} "$INSTDIR\handoff\byndery-handoff.exe"
      DetailPrint "Restoring previous default Windows terminal..."
      nsis_tauri_utils::RunAsUser "$INSTDIR\handoff\byndery-handoff.exe" "--disable"
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      DetailPrint "Removing per-user integrations..."
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "--unintegrate"
    ${EndIf}
    ; Allow RunAsUser helpers to finish and release executable locks before Delete.
    Sleep 450
    !insertmacro BynderyWaitUnlocked "$INSTDIR\handoff\byndery-handoff.exe"
    !insertmacro BynderyWaitUnlocked "$INSTDIR\${MAINBINARYNAME}.exe"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    ; Remove all machine-wide Explorer context menus, Open With, App Paths, and protocol.
    DeleteRegKey HKLM "${BYNDERY_SHELL_DIR}"
    DeleteRegKey HKLM "${BYNDERY_SHELL_BG}"
    DeleteRegKey HKLM "${BYNDERY_SHELL_DRIVE}"
    DeleteRegKey HKLM "${BYNDERY_SHELL_FILE}"
    DeleteRegKey HKLM "${BYNDERY_APPS_KEY}"
    DeleteRegKey HKLM "${BYNDERY_APP_PATHS}"
    DeleteRegKey HKLM "${BYNDERY_PROTO_KEY}"

    ; Remove $INSTDIR from Machine PATH (and current-user PATH if previously added).
    DetailPrint "Removing Byndery from system PATH..."
    !insertmacro BynderyModifyPath "LocalMachine" "SYSTEM\CurrentControlSet\Control\Session Manager\Environment" "remove" "$INSTDIR"
    !insertmacro BynderyModifyPath "CurrentUser" "Environment" "remove" "$INSTDIR"

    !insertmacro BynderyNotifyShell
  ${EndIf}
!macroend
