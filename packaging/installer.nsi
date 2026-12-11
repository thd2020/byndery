Target {{installer_target}}
Unicode {{unicode}}
ManifestDPIAware true
ManifestDPIAwareness PerMonitorV2

!if "{{compression}}" == "none"
  SetCompress off
!else
  ; Set the compression algorithm. We default to LZMA.
  SetCompressor /SOLID "{{compression}}"
!endif

; Keep above !include to stay ahead of any plugin command
; see https://github.com/tauri-apps/tauri/pull/15422#discussion_r3289239624
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{else}}
{{#each additional_plugins_paths}}
!addplugindir "{{this}}"
{{/each}}
{{/if}}

!include MUI2.nsh
!include nsDialogs.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include "FileAssociation.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"
!include "StrFunc.nsh"
${StrCase}
${StrLoc}
${StrRep}

; The tauri directory holding `tauri.conf.json`, defined before hooks.
{{#if tauri_dir}}
!define TAURIDIR "{{tauri_dir}}"
{{/if}}

{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define LICENSE "{{license}}"
!define INSTALLERICON "{{installer_icon}}"
!define SIDEBARIMAGE "{{sidebar_image}}"
!define HEADERIMAGE "{{header_image}}"
!define UNINSTALLERICON "{{uninstaller_icon}}"
!define UNINSTALLERHEADERIMAGE "{{uninstaller_header_image}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define DISPLAYLANGUAGESELECTOR "{{display_language_selector}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
!define WINDOWSUNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall"
!define UNINSTKEY "${WINDOWSUNINSTKEY}\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"
!define STARTMENUFOLDER "{{start_menu_folder}}"

; Detect bundled byndery-handoff.exe at compile time so the Options page can
; probe `--can-enable` before extraction on fresh Windows 11 22H2+ installs.
{{#each resources}}
  !if "{{this.[1]}}" == "handoff\byndery-handoff.exe"
    !define BYNDERY_HANDOFF_SRC "{{no-escape @key}}"
  !else if "{{this.[1]}}" == "handoff/byndery-handoff.exe"
    !define BYNDERY_HANDOFF_SRC "{{no-escape @key}}"
  !endif
{{/each}}

; Keep above the includes below, they use plugin commands
!addplugindir "${ADDITIONALPLUGINSPATH}"

; Command line flags, set to 1 when the flag was passed to the installer
Var PassiveMode    ; /P
Var UpdateMode     ; /UPDATE
Var NoShortcutMode ; /NS
Var InstallerArgs  ; Command-line arguments with argv[0] stripped via GetParameters

; Start menu folder picked in the start menu page,
; also used by the uninstaller to find the shortcut to delete
Var AppStartMenuFolder

; Uninstall registry key of a previous WiX installation,
; empty when we are not migrating away from WiX
Var WixUninstallKey

; Install directory of a previous installation, read from the registry
Var PreviousInstallDir

; Main binary name of a previous installation, read from the registry.
Var OldMainBinaryName

; Install directory passed with `/D=`, empty if there is none.
Var CmdLineInstallDir

; Version of a previous installation, empty if there is none
Var ExistingVersion

; How ${VERSION} compares to the version of a previous installation
Var VersionCompareResult

; Install options selected on the modern Install Location & Options page
; (defaults initialized in .onInit, persisted in HKLM for seamless updates)
Var OptExplorerFolder
Var OptExplorerFile
Var OptAddCliPath
Var OptShortcuts
Var OptDefaultTerm
Var DefaultTermSupported
Var DefaultTermWasEnabled
Var DefaultTermProbed

; Custom nsDialogs controls & typography for PageInstallOptions
Var OptionsDialog
Var OptionsFontBold
Var OptionsFontBody
Var OptionsFontHint
Var DirSectionLabel
Var DirEdit
Var DirBrowseBtn
Var SpaceLabel
Var OptionsDivider
Var IntSectionLabel
Var OptExplorerFolderCheck
Var OptExplorerFileCheck
Var OptAddCliPathCheck
Var OptShortcutsCheck
Var OptDefaultTermCheck
Var OptDefaultTermHint
Var OptionsPathValid

; Macros and variables only, with no instructions and no dependency on installer state
!include "console.nsh"
!include "context.nsh"
!include "dpi.nsh"
!include "process.nsh"
!include "shell.nsh"

; Functions built on top of the macros above
!include "shortcuts.nsh"

Name "${PRODUCTNAME}"
!if "${COPYRIGHT}" != ""
  BrandingText "${COPYRIGHT}"
!else
  BrandingText "${PRODUCTNAME} ${VERSION}"
!endif
OutFile "${OUTFILE}"

; Sentinel value used solely in .onInit to detect whether `/D=<path>` was passed.
; Our custom nsDialogs page replaces MUI_PAGE_DIRECTORY, so NSIS never appends
; or auto-completes this sentinel against the edit control.
!define PLACEHOLDER_INSTALL_DIR "placeholder\${PRODUCTNAME}"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME} Setup"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

; Uninstaller signing command
!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

; Handle install mode: `perMachine` (default for byndery), `currentUser`, or `both`
!if "${INSTALLMODE}" == "perMachine"
  RequestExecutionLevel admin
!endif

!if "${INSTALLMODE}" == "currentUser"
  RequestExecutionLevel user
!endif

!if "${INSTALLMODE}" == "both"
  !define MULTIUSER_MUI
  !define MULTIUSER_INSTALLMODE_INSTDIR "${PRODUCTNAME}"
  !define MULTIUSER_INSTALLMODE_COMMANDLINE
  !if "${ARCH}" == "x64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !else if "${ARCH}" == "arm64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !endif
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_KEY "${UNINSTKEY}"
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_VALUENAME "CurrentUser"
  !define MULTIUSER_INSTALLMODEPAGE_SHOWUSERNAME
  !define MULTIUSER_INSTALLMODE_FUNCTION SetMultiUserInstallLocation
  !define MULTIUSER_EXECUTIONLEVEL Highest
  !include MultiUser.nsh
!endif

; Modern visual theme & branded art
!define MUI_ABORTWARNING
!define MUI_BGCOLOR "FFFFFF"
!define MUI_HEADER_TRANSPARENT_TEXT

; Installer icon, unless an installer hook already defined one
!if "${INSTALLERICON}" != ""
  !ifndef MUI_ICON
    !define MUI_ICON "${INSTALLERICON}"
  !endif
!endif

; Installer sidebar image (164x314)
!if "${SIDEBARIMAGE}" != ""
  !define MUI_WELCOMEFINISHPAGE_BITMAP "${SIDEBARIMAGE}"
!endif

; Right-aligned header image (150x57) for installer & uninstaller inner pages
!if "${HEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
  !define MUI_HEADERIMAGE_RIGHT
  !define MUI_HEADERIMAGE_BITMAP "${HEADERIMAGE}"
!else if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE
  !define MUI_HEADERIMAGE_RIGHT
!endif

!if "${UNINSTALLERHEADERIMAGE}" != ""
  !define MUI_HEADERIMAGE_UNBITMAP "${UNINSTALLERHEADERIMAGE}"
!endif

; Uninstaller icon, unless an installer hook already defined one
!if "${UNINSTALLERICON}" != ""
  !ifndef MUI_UNICON
    !define MUI_UNICON "${UNINSTALLERICON}"
  !endif
!endif

; Registry key for installer language
!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "${MANUPRODUCTKEY}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"

; -----------------------------------------------------------------------------
; Installer Pages (ordered as displayed)
; -----------------------------------------------------------------------------

; 1. Welcome Page
!define MUI_WELCOMEPAGE_TITLE "Install ${PRODUCTNAME}"
!define MUI_WELCOMEPAGE_TITLE_3LINES
!define MUI_WELCOMEPAGE_TEXT "A fast native terminal, file tree, and Markdown workspace for Windows.$\r$\n$\r$\nSetup will install ${PRODUCTNAME} ${VERSION} for all users on this computer. Any previous installation will be upgraded cleanly while preserving your settings, history, and optional extensions.$\r$\n$\r$\nClick Next to choose your install location and Windows integrations."
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassiveOrUpdate
!insertmacro MUI_PAGE_WELCOME

; 2. License Page (if defined)
!if "${LICENSE}" != ""
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassiveOrUpdate
  !insertmacro MUI_PAGE_LICENSE "${LICENSE}"
!endif

; 3. Install mode (only when set to `both`)
!if "${INSTALLMODE}" == "both"
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassiveOrUpdate
  !insertmacro MULTIUSER_PAGE_INSTALLMODE
!endif

; 4. Reinstall / Upgrade choice page (shown only when a previous HKLM install exists)
!include "pages\reinstall.nsh"
Page custom PageReinstall PageLeaveReinstall

; 5. Modern Install Location & Options page (replaces legacy MUI_PAGE_DIRECTORY;
;    uses a plain Win32 Edit control without SHAutoComplete so CJK IMEs and partial
;    edits never corrupt the folder path, plus grouped Windows integration toggles)
Page custom PageInstallOptions PageLeaveInstallOptions

; 6. Start menu shortcut page (skipped unless STARTMENUFOLDER is configured;
;    kept declared so MUI_STARTMENU_WRITE_BEGIN / GETFOLDER macros remain available)
!if "${STARTMENUFOLDER}" != ""
  !define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassiveOrUpdate
  !define MUI_STARTMENUPAGE_DEFAULTFOLDER "${STARTMENUFOLDER}"
!else
  !define MUI_PAGE_CUSTOMFUNCTION_PRE Skip
!endif
!insertmacro MUI_PAGE_STARTMENU Application $AppStartMenuFolder

; 7. Installation progress page
!insertmacro MUI_PAGE_INSTFILES

; 8. Finish page
!define MUI_FINISHPAGE_NOAUTOCLOSE
!define MUI_FINISHPAGE_TITLE "${PRODUCTNAME} is ready"
!define MUI_FINISHPAGE_TITLE_3LINES
!define MUI_FINISHPAGE_TEXT "${PRODUCTNAME} ${VERSION} has been installed on your computer.$\r$\n$\r$\nOptional shell extensions (MSYS2 + zsh, Starship, Nerd Fonts, and CLI tools) can be installed anytime from Settings > Extensions."
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Launch ${PRODUCTNAME}"
!define MUI_FINISHPAGE_RUN_FUNCTION RunMainBinary
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassiveOrUpdate
!ifmacrodef NSIS_HOOK_PREFINISHPAGE
  !insertmacro NSIS_HOOK_PREFINISHPAGE
!endif
!insertmacro MUI_PAGE_FINISH

Function RunMainBinary
  nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
FunctionEnd

; -----------------------------------------------------------------------------
; Uninstaller Pages
; -----------------------------------------------------------------------------

; 1. Confirm uninstall page (with Delete app data checkbox)
!include "pages\uninstall-confirm.nsh"
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ConfirmShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.ConfirmLeave
!define MUI_PAGE_CUSTOMFUNCTION_PRE un.SkipIfPassive
!insertmacro MUI_UNPAGE_CONFIRM

; 2. Uninstalling progress page
!insertmacro MUI_UNPAGE_INSTFILES

; -----------------------------------------------------------------------------
; Languages
; -----------------------------------------------------------------------------
{{#each languages}}
!insertmacro MUI_LANGUAGE "{{this}}"
; Non-empty default satisfies NSIS warning 6040 for pages\reinstall.nsh's legacy fallback under /WX
LangString choowHowToInstall 0 "Choose how you want to install ${PRODUCTNAME}."
{{/each}}
!insertmacro MUI_RESERVEFILE_LANGDLL
{{#each language_files}}
  !include "{{this}}"
{{/each}}

; -----------------------------------------------------------------------------
; Initialization
; -----------------------------------------------------------------------------

Function .onInit
  StrCpy $PassiveMode 0
  StrCpy $UpdateMode 0
  StrCpy $NoShortcutMode 0
  StrCpy $DefaultTermSupported 0
  StrCpy $DefaultTermWasEnabled 0
  StrCpy $DefaultTermProbed 0
  StrCpy $OptionsPathValid 1

  ${GetParameters} $InstallerArgs

  ClearErrors
  ${GetOptions} $InstallerArgs "/P" $0
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ClearErrors
  ${GetOptions} $InstallerArgs "/NS" $0
  ${IfNot} ${Errors}
    StrCpy $NoShortcutMode 1
  ${EndIf}

  ClearErrors
  ${GetOptions} $InstallerArgs "/UPDATE" $0
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  !if "${DISPLAYLANGUAGESELECTOR}" == "true"
    !insertmacro MUI_LANGDLL_DISPLAY
  !endif

  !insertmacro SetContext

  ; Sensible defaults for fresh installs, overridden by saved prefs (if upgrading)
  ; and explicit command-line flags.
  StrCpy $OptExplorerFolder 1
  StrCpy $OptExplorerFile 1
  StrCpy $OptAddCliPath 1
  StrCpy $OptShortcuts 1
  StrCpy $OptDefaultTerm 0

  ClearErrors
  ReadRegDWORD $0 SHCTX "${MANUPRODUCTKEY}" "OptExplorerFolder"
  ${IfNot} ${Errors}
    StrCpy $OptExplorerFolder $0
  ${EndIf}

  ClearErrors
  ReadRegDWORD $0 SHCTX "${MANUPRODUCTKEY}" "OptExplorerFile"
  ${IfNot} ${Errors}
    StrCpy $OptExplorerFile $0
  ${EndIf}

  ClearErrors
  ReadRegDWORD $0 SHCTX "${MANUPRODUCTKEY}" "OptAddCliPath"
  ${IfNot} ${Errors}
    StrCpy $OptAddCliPath $0
  ${EndIf}

  ClearErrors
  ReadRegDWORD $0 SHCTX "${MANUPRODUCTKEY}" "OptShortcuts"
  ${IfNot} ${Errors}
    StrCpy $OptShortcuts $0
  ${EndIf}

  ; Explicit CLI overrides
  ${If} $NoShortcutMode = 1
    StrCpy $OptShortcuts 0
  ${EndIf}

  ClearErrors
  ${GetOptions} $InstallerArgs "/NOFOLDERMENU" $0
  ${IfNot} ${Errors}
    StrCpy $OptExplorerFolder 0
  ${EndIf}

  ClearErrors
  ${GetOptions} $InstallerArgs "/NOFILEMENU" $0
  ${IfNot} ${Errors}
    StrCpy $OptExplorerFile 0
  ${EndIf}

  ClearErrors
  ${GetOptions} $InstallerArgs "/NOCLIPATH" $0
  ${IfNot} ${Errors}
    StrCpy $OptAddCliPath 0
  ${EndIf}

  ClearErrors
  ${GetOptions} $InstallerArgs "/ADDCLI" $0
  ${IfNot} ${Errors}
    StrCpy $OptAddCliPath 1
  ${EndIf}

  ClearErrors
  ${GetOptions} $InstallerArgs "/DEFAULTTERM" $0
  ${IfNot} ${Errors}
    StrCpy $OptDefaultTerm 1
  ${EndIf}

  ; Resolve target install directory
  ${If} $INSTDIR != "${PLACEHOLDER_INSTALL_DIR}"
    StrCpy $CmdLineInstallDir $INSTDIR
  ${Else}
    !if "${INSTALLMODE}" == "perMachine"
      ${If} ${RunningX64}
        !if "${ARCH}" == "x64"
          StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
        !else if "${ARCH}" == "arm64"
          StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
        !else
          StrCpy $INSTDIR "$PROGRAMFILES32\${PRODUCTNAME}"
        !endif
      ${Else}
        StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
      ${EndIf}
    !else if "${INSTALLMODE}" == "currentUser"
      StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
    !endif

    Call RestorePreviousInstallLocation
  ${EndIf}

  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_INIT
  !endif

  ; Abort downgrades if they are disabled in non-interactive modes
  !if "${ALLOWDOWNGRADES}" == "false"
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    Call FindWixInstall
    ${If} $WixSearchResult != ""
      ReadRegStr $ExistingVersion HKLM "$WixSearchResult" "DisplayVersion"
    ${Else}
      ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${EndIf}
    nsis_tauri_utils::SemverCompare "${VERSION}" $ExistingVersion
    Pop $VersionCompareResult
    ${If} $VersionCompareResult = -1
      ${If} ${Silent}
        !insertmacro WriteErrorToConsole "$(silentDowngrades)"
      ${Else}
        MessageBox MB_ICONSTOP "$(silentDowngrades)"
      ${EndIf}
      Abort
    ${EndIf}
  ${EndIf}
  !endif
FunctionEnd

; Sections run in declaration order; WebView2 stays above Install
!include "webview2.nsh"

Var InstalledSize
Var InstalledFileCount
Var InstalledDirCount

Section Install SEC_INSTALL
  SetOutPath $INSTDIR

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  ; Copy main executable
  File "${MAINBINARYSRCPATH}"

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}

  ; Copy external binaries
  {{#each binaries}}
    File /a "/oname={{this}}" "{{no-escape @key}}"
  {{/each}}

  ; Create file associations (if configured in tauri.conf.json)
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
       !insertmacro APP_ASSOCIATE "{{ext}}" "{{or association.name ext}}" "{{association-description association.description ext}}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0" "Open with ${PRODUCTNAME}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
    {{/each}}
  {{/each}}

  ; Register deep links (if configured in tauri.conf.json)
  {{#each deep_link_protocols as |protocol| ~}}
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "URL Protocol" ""
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "" "URL:${BUNDLEID} protocol"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  {{/each}}

  ; Create uninstaller
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; Persist $INSTDIR and chosen options for future upgrades & silent updates
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR
  WriteRegDWORD SHCTX "${MANUPRODUCTKEY}" "OptExplorerFolder" $OptExplorerFolder
  WriteRegDWORD SHCTX "${MANUPRODUCTKEY}" "OptExplorerFile" $OptExplorerFile
  WriteRegDWORD SHCTX "${MANUPRODUCTKEY}" "OptAddCliPath" $OptAddCliPath
  WriteRegDWORD SHCTX "${MANUPRODUCTKEY}" "OptShortcuts" $OptShortcuts

  !if "${INSTALLMODE}" == "both"
    WriteRegStr SHCTX "${UNINSTKEY}" $MultiUser.InstallMode 1
  !endif

  ; Remove old main binary if renamed between versions
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName != ""
  ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
    Delete "$INSTDIR\$OldMainBinaryName"
  ${EndIf}

  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"

  ; Registry information for Add/Remove Programs
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "QuietUninstallString" "$\"$INSTDIR\uninstall.exe$\" /S"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"

  ${GetSize} "$INSTDIR" "/M=uninstall.exe /S=0K /G=0" $InstalledSize $InstalledFileCount $InstalledDirCount
  IntOp $InstalledSize $InstalledSize + ${ESTIMATEDSIZE}
  IntFmt $InstalledSize "0x%08X" $InstalledSize
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$InstalledSize"

  !if "${HOMEPAGE}" != ""
    WriteRegStr SHCTX "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif

  ; Create or update Start Menu & Desktop shortcuts according to Options page / flags
  ${If} $OptShortcuts = 1
  ${AndIf} $NoShortcutMode <> 1
    !insertmacro MUI_STARTMENU_WRITE_BEGIN Application
      Call CreateOrUpdateStartMenuShortcut
    !insertmacro MUI_STARTMENU_WRITE_END
    Call CreateOrUpdateDesktopShortcut
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif

  ${If} $PassiveMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

; -----------------------------------------------------------------------------
; Modern Install Location & Options Page (nsDialogs - zero SHAutoComplete)
; -----------------------------------------------------------------------------

Function ProbeDefaultTerminal
  ${If} $DefaultTermProbed = 1
    Return
  ${EndIf}
  StrCpy $DefaultTermProbed 1
  StrCpy $DefaultTermSupported 0
  StrCpy $DefaultTermWasEnabled 0

  ; Probe Windows build number (Windows 11 22H2 = build 22621+)
  ReadRegStr $0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
  ${If} $0 == ""
    Return
  ${EndIf}
  IntCmp $0 22621 _pdt_win11 _pdt_unsupported _pdt_win11

  _pdt_unsupported:
    StrCpy $DefaultTermSupported 0
    StrCpy $OptDefaultTerm 0
    Return

  _pdt_win11:
    StrCpy $DefaultTermSupported 1

    ; Prefer running byndery-handoff.exe --can-enable directly for authoritative detection
    StrCpy $1 ""
    !ifdef BYNDERY_HANDOFF_SRC
      InitPluginsDir
      File "/oname=$PLUGINSDIR\byndery-handoff.exe" "${BYNDERY_HANDOFF_SRC}"
      StrCpy $1 "$PLUGINSDIR\byndery-handoff.exe"
    !else
      ${If} ${FileExists} "$INSTDIR\handoff\byndery-handoff.exe"
        StrCpy $1 "$INSTDIR\handoff\byndery-handoff.exe"
      ${EndIf}
    !endif

    ${If} $1 != ""
      nsExec::Exec '"$1" --can-enable'
      Pop $2
      ${If} $2 == "0"
        ; Supported and not yet enabled
        StrCpy $DefaultTermSupported 1
        StrCpy $DefaultTermWasEnabled 0
        Return
      ${EndIf}
    ${EndIf}

    ; Check if byndery is already configured as the user's default terminal
    ReadRegStr $3 HKCU "Console\%%Startup" "DelegationTerminal"
    StrCmp $3 "{F4426754-7044-4E2A-A169-EA8A4D3E9DE5}" 0 _pdt_not_enabled
      StrCpy $DefaultTermWasEnabled 1
      StrCpy $OptDefaultTerm 1
      Return
    _pdt_not_enabled:
      StrCpy $DefaultTermWasEnabled 0
FunctionEnd

; Normalizes a candidate Windows folder path on top of the stack:
; - Replaces `/` with `\`
; - Trims leading/trailing spaces & tabs
; - Rejects UNC paths, relative paths, invalid characters, and bare drive roots (`C:\`)
; - Collapses accidental duplicate backslashes and strips trailing backslashes
; - Upper-cases the drive letter
; Pushes the normalized path, or `""` if invalid.
Function NormalizeInstallPath
  Exch $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4

  ; Replace forward slashes with backslashes
  ${StrRep} $R0 $R0 "/" "\"

  ; Trim leading spaces and tabs
  _nip_ltrim:
    StrCpy $R1 $R0 1
    ${If} $R1 == " "
    ${OrIf} $R1 == "$\t"
      StrCpy $R0 $R0 "" 1
      Goto _nip_ltrim
    ${EndIf}

  ; Trim trailing spaces and tabs
  _nip_rtrim:
    StrCpy $R1 $R0 1 -1
    ${If} $R1 == " "
    ${OrIf} $R1 == "$\t"
      StrCpy $R0 $R0 -1
      Goto _nip_rtrim
    ${EndIf}

  ; Reject empty or UNC paths
  StrLen $R2 $R0
  IntCmp $R2 4 0 _nip_invalid 0
  StrCpy $R1 $R0 2
  ${If} $R1 == "\\"
    Goto _nip_invalid
  ${EndIf}

  ; Collapse repeated backslashes
  _nip_dedup:
    ${StrLoc} $R1 $R0 "\\" ">"
    ${If} $R1 != ""
      ${StrRep} $R0 $R0 "\\" "\"
      Goto _nip_dedup
    ${EndIf}

  ; Strip trailing backslashes
  _nip_strip_slash:
    StrCpy $R1 $R0 1 -1
    ${If} $R1 == "\"
      StrCpy $R0 $R0 -1
      Goto _nip_strip_slash
    ${EndIf}

  ; Must still be at least `X:\a` (length >= 4) so bare drive roots (`C:\`) are rejected
  StrLen $R2 $R0
  IntCmp $R2 4 0 _nip_invalid 0

  ; Validate `<ASCII letter>:\` prefix
  StrCpy $R1 $R0 1
  ${StrCase} $R1 $R1 "U"
  StrCpy $R3 $R0 2 1
  ${If} $R3 != ":\"
    Goto _nip_invalid
  ${EndIf}

  ; Verify $R1 is A..Z
  ${StrLoc} $R4 "ABCDEFGHIJKLMNOPQRSTUVWXYZ" $R1 ">"
  ${If} $R4 == ""
    Goto _nip_invalid
  ${EndIf}

  ; Rebuild with upper-cased drive letter
  StrCpy $R3 $R0 "" 1
  StrCpy $R0 "$R1$R3"

  ; Reject trailing dot (Windows strips trailing dots on folder creation)
  StrCpy $R1 $R0 1 -1
  ${If} $R1 == "."
    Goto _nip_invalid
  ${EndIf}

  ; Reject illegal Win32 path characters in the remainder after `X:\`
  StrCpy $R3 $R0 "" 3
  ${StrLoc} $R4 $R3 "*" ">"
  ${IfThen} $R4 != "" ${|} Goto _nip_invalid ${|}
  ${StrLoc} $R4 $R3 "?" ">"
  ${IfThen} $R4 != "" ${|} Goto _nip_invalid ${|}
  ${StrLoc} $R4 $R3 '"' ">"
  ${IfThen} $R4 != "" ${|} Goto _nip_invalid ${|}
  ${StrLoc} $R4 $R3 "<" ">"
  ${IfThen} $R4 != "" ${|} Goto _nip_invalid ${|}
  ${StrLoc} $R4 $R3 ">" ">"
  ${IfThen} $R4 != "" ${|} Goto _nip_invalid ${|}
  ${StrLoc} $R4 $R3 "|" ">"
  ${IfThen} $R4 != "" ${|} Goto _nip_invalid ${|}
  ${StrLoc} $R4 $R3 ":" ">"
  ${IfThen} $R4 != "" ${|} Goto _nip_invalid ${|}

  Goto _nip_done

  _nip_invalid:
    StrCpy $R0 ""

  _nip_done:
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
FunctionEnd

; Updates the live required vs available disk space readout and Next button enabled state.
Function UpdateInstallSpaceStatus
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6

  ${NSD_GetText} $DirEdit $R0
  Push $R0
  Call NormalizeInstallPath
  Pop $R0

  GetDlgItem $R6 $HWNDPARENT 1 ; Next / Install button

  ${If} $R0 == ""
    StrCpy $OptionsPathValid 0
    SetCtlColors $SpaceLabel "BF392F" "FFFFFF"
    ${NSD_SetText} $SpaceLabel "Enter a valid local folder path (e.g. C:\Program Files\${PRODUCTNAME})."
    EnableWindow $R6 0
    Goto _uiss_done
  ${EndIf}

  ; Required space in MB from SEC_INSTALL (SectionGetSize returns KB)
  SectionGetSize ${SEC_INSTALL} $R1
  IntOp $R1 $R1 + 1023
  IntOp $R1 $R1 / 1024
  ${If} $R1 < 1
    StrCpy $R1 1
  ${EndIf}

  ; Extract drive root `X:\` and query free space in MB
  StrCpy $R2 $R0 3
  ClearErrors
  ${DriveSpace} "$R2" "/D=F /S=M" $R3
  ${If} ${Errors}
  ${OrIf} $R3 == ""
    StrCpy $OptionsPathValid 0
    SetCtlColors $SpaceLabel "BF392F" "FFFFFF"
    ${NSD_SetText} $SpaceLabel "Drive $R2 is not available. Choose an existing local drive."
    EnableWindow $R6 0
    Goto _uiss_done
  ${EndIf}

  IntCmp $R3 $R1 _uiss_ok _uiss_low _uiss_ok

  _uiss_low:
    StrCpy $OptionsPathValid 0
    SetCtlColors $SpaceLabel "BF392F" "FFFFFF"
    ${NSD_SetText} $SpaceLabel "Space required: $R1 MB   |   Available on $R2: $R3 MB (not enough free space)"
    EnableWindow $R6 0
    Goto _uiss_done

  _uiss_ok:
    StrCpy $OptionsPathValid 1
    SetCtlColors $SpaceLabel "65615A" "FFFFFF"
    IntCmp $R3 1024 _uiss_gb _uiss_mb _uiss_gb

  _uiss_gb:
    IntOp $R4 $R3 / 1024
    IntOp $R5 $R3 % 1024
    IntOp $R5 $R5 * 10
    IntOp $R5 $R5 / 1024
    ${NSD_SetText} $SpaceLabel "Space required: ~$R1 MB   |   Available on $R2: $R4.$R5 GB"
    EnableWindow $R6 1
    Goto _uiss_done

  _uiss_mb:
    ${NSD_SetText} $SpaceLabel "Space required: ~$R1 MB   |   Available on $R2: $R3 MB"
    EnableWindow $R6 1

  _uiss_done:
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
FunctionEnd

Function PageOptionsDirChanged
  Pop $0 ; control HWND
  Call UpdateInstallSpaceStatus
FunctionEnd

Function PageOptionsBrowse
  Pop $0 ; control HWND
  Push $R0
  Push $R1
  Push $R2
  Push $R3

  ${NSD_GetText} $DirEdit $R0
  nsDialogs::SelectFolderDialog "Select the folder where ${PRODUCTNAME} will be installed" "$R0"
  Pop $R1
  ${If} $R1 != "error"
  ${AndIf} $R1 != ""
    ; Strip trailing slash cleanly before checking whether \byndery is already present
    StrCpy $R2 $R1 1 -1
    ${If} $R2 == "\"
      StrCpy $R1 $R1 -1
    ${EndIf}
    ${GetFileName} $R1 $R3
    StrCmp $R3 "${PRODUCTNAME}" _pob_apply 0
      StrCpy $R1 "$R1\${PRODUCTNAME}"
    _pob_apply:
    ${NSD_SetText} $DirEdit $R1
    Call UpdateInstallSpaceStatus
  ${EndIf}

  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

Function PageInstallOptions
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
  ${OrIf} ${Silent}
    Abort
  ${EndIf}

  Call ProbeDefaultTerminal

  !insertmacro MUI_HEADER_TEXT "Install Location & Options" "Choose where to install ${PRODUCTNAME} and how it integrates with Windows."

  nsDialogs::Create 1018
  Pop $OptionsDialog
  ${If} $OptionsDialog == error
    Abort
  ${EndIf}
  ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}

  ; Clean modern white page surface + crisp Segoe UI typography
  SetCtlColors $OptionsDialog "" "FFFFFF"
  CreateFont $OptionsFontBold "Segoe UI" 9 600
  CreateFont $OptionsFontBody "Segoe UI" 9 400
  CreateFont $OptionsFontHint "Segoe UI" 8 400

  ; --- Section 1: Install location ---
  ${NSD_CreateLabel} 0 2u 100% 10u "Install location"
  Pop $DirSectionLabel
  SendMessage $DirSectionLabel ${WM_SETFONT} $OptionsFontBold 0
  SetCtlColors $DirSectionLabel "1C1B19" "FFFFFF"

  ; Plain Win32 EDIT control WITHOUT SHAutoComplete (eliminates CJK IME / `Filesl` corruption)
  nsDialogs::CreateControl EDIT ${WS_VISIBLE}|${WS_CHILD}|${WS_TABSTOP}|${ES_AUTOHSCROLL}|${ES_LEFT} ${WS_EX_CLIENTEDGE} 0 14u 240u 13u "$INSTDIR"
  Pop $DirEdit
  SendMessage $DirEdit ${WM_SETFONT} $OptionsFontBody 0
  ${NSD_OnChange} $DirEdit PageOptionsDirChanged

  ${NSD_CreateButton} 244u 13u 56u 15u "Browse..."
  Pop $DirBrowseBtn
  SendMessage $DirBrowseBtn ${WM_SETFONT} $OptionsFontBody 0
  ${NSD_OnClick} $DirBrowseBtn PageOptionsBrowse

  ${NSD_CreateLabel} 0 30u 100% 10u ""
  Pop $SpaceLabel
  SendMessage $SpaceLabel ${WM_SETFONT} $OptionsFontHint 0
  SetCtlColors $SpaceLabel "65615A" "FFFFFF"

  ; Subtle section divider
  ${NSD_CreateHLine} 0 43u 100% 1u ""
  Pop $OptionsDivider

  ; --- Section 2: Windows integration & shortcuts ---
  ${NSD_CreateLabel} 0 48u 100% 10u "Windows integration & shortcuts"
  Pop $IntSectionLabel
  SendMessage $IntSectionLabel ${WM_SETFONT} $OptionsFontBold 0
  SetCtlColors $IntSectionLabel "1C1B19" "FFFFFF"

  ${NSD_CreateCheckbox} 4u 61u 294u 11u 'Add "Open in ${PRODUCTNAME}" to Explorer folder && background menus'
  Pop $OptExplorerFolderCheck
  SendMessage $OptExplorerFolderCheck ${WM_SETFONT} $OptionsFontBody 0
  SetCtlColors $OptExplorerFolderCheck "1C1B19" "FFFFFF"
  ${If} $OptExplorerFolder = 1
    ${NSD_Check} $OptExplorerFolderCheck
  ${EndIf}

  ${NSD_CreateCheckbox} 4u 74u 294u 11u 'Add "Open with ${PRODUCTNAME}" to Explorer file menu && "Open with" list'
  Pop $OptExplorerFileCheck
  SendMessage $OptExplorerFileCheck ${WM_SETFONT} $OptionsFontBody 0
  SetCtlColors $OptExplorerFileCheck "1C1B19" "FFFFFF"
  ${If} $OptExplorerFile = 1
    ${NSD_Check} $OptExplorerFileCheck
  ${EndIf}

  ${NSD_CreateCheckbox} 4u 87u 294u 11u "Add byndery-cli to system PATH (for all users)"
  Pop $OptAddCliPathCheck
  SendMessage $OptAddCliPathCheck ${WM_SETFONT} $OptionsFontBody 0
  SetCtlColors $OptAddCliPathCheck "1C1B19" "FFFFFF"
  ${If} $OptAddCliPath = 1
    ${NSD_Check} $OptAddCliPathCheck
  ${EndIf}

  ${NSD_CreateCheckbox} 4u 100u 294u 11u "Create Desktop && Start Menu shortcuts"
  Pop $OptShortcutsCheck
  SendMessage $OptShortcutsCheck ${WM_SETFONT} $OptionsFontBody 0
  SetCtlColors $OptShortcutsCheck "1C1B19" "FFFFFF"
  ${If} $OptShortcuts = 1
    ${NSD_Check} $OptShortcutsCheck
  ${EndIf}

  ${NSD_CreateCheckbox} 4u 113u 294u 11u "Make ${PRODUCTNAME} the default Windows terminal"
  Pop $OptDefaultTermCheck
  SendMessage $OptDefaultTermCheck ${WM_SETFONT} $OptionsFontBody 0
  SetCtlColors $OptDefaultTermCheck "1C1B19" "FFFFFF"

  ${If} $DefaultTermSupported = 1
    ${If} $OptDefaultTerm = 1
      ${NSD_Check} $OptDefaultTermCheck
    ${EndIf}
    ${If} $DefaultTermWasEnabled = 1
      ${NSD_CreateLabel} 16u 125u 282u 10u "${PRODUCTNAME} is currently set as your default Windows terminal."
    ${Else}
      ${NSD_CreateLabel} 16u 125u 282u 10u "Opens PowerShell, cmd, and console apps as ${PRODUCTNAME} tabs (Win 11 22H2+)."
    ${EndIf}
  ${Else}
    ${NSD_Uncheck} $OptDefaultTermCheck
    EnableWindow $OptDefaultTermCheck 0
    ${NSD_CreateLabel} 16u 125u 282u 10u "Requires Windows 11 22H2 or later"
  ${EndIf}
  Pop $OptDefaultTermHint
  SendMessage $OptDefaultTermHint ${WM_SETFONT} $OptionsFontHint 0
  SetCtlColors $OptDefaultTermHint "65615A" "FFFFFF"

  Call UpdateInstallSpaceStatus
  nsDialogs::Show
FunctionEnd

Function PageLeaveInstallOptions
  Call UpdateInstallSpaceStatus
  ${If} $OptionsPathValid <> 1
    MessageBox MB_ICONEXCLAMATION "Please select a valid local folder with enough free disk space."
    Abort
  ${EndIf}

  ${NSD_GetText} $DirEdit $R0
  Push $R0
  Call NormalizeInstallPath
  Pop $R0
  ${If} $R0 == ""
    MessageBox MB_ICONEXCLAMATION "Please select a valid local install folder."
    Abort
  ${EndIf}
  StrCpy $INSTDIR $R0

  ${NSD_GetState} $OptExplorerFolderCheck $R0
  ${If} $R0 == ${BST_CHECKED}
    StrCpy $OptExplorerFolder 1
  ${Else}
    StrCpy $OptExplorerFolder 0
  ${EndIf}

  ${NSD_GetState} $OptExplorerFileCheck $R0
  ${If} $R0 == ${BST_CHECKED}
    StrCpy $OptExplorerFile 1
  ${Else}
    StrCpy $OptExplorerFile 0
  ${EndIf}

  ${NSD_GetState} $OptAddCliPathCheck $R0
  ${If} $R0 == ${BST_CHECKED}
    StrCpy $OptAddCliPath 1
  ${Else}
    StrCpy $OptAddCliPath 0
  ${EndIf}

  ${NSD_GetState} $OptShortcutsCheck $R0
  ${If} $R0 == ${BST_CHECKED}
    StrCpy $OptShortcuts 1
    StrCpy $NoShortcutMode 0
  ${Else}
    StrCpy $OptShortcuts 0
    StrCpy $NoShortcutMode 1
  ${EndIf}

  ${If} $DefaultTermSupported = 1
    ${NSD_GetState} $OptDefaultTermCheck $R0
    ${If} $R0 == ${BST_CHECKED}
      StrCpy $OptDefaultTerm 1
    ${Else}
      StrCpy $OptDefaultTerm 0
    ${EndIf}
  ${Else}
    StrCpy $OptDefaultTerm 0
  ${EndIf}
FunctionEnd

; -----------------------------------------------------------------------------
; Post-install auto-relaunch for silent / passive updates (`/R`)
; -----------------------------------------------------------------------------

Var LaunchArgs

Function .onInstSuccess
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    ${GetParameters} $InstallerArgs
    ClearErrors
    ${GetOptions} $InstallerArgs "/R" $LaunchArgs
    ${IfNot} ${Errors}
      StrCpy $LaunchArgs ""
      ClearErrors
      ${GetOptions} $InstallerArgs "/ARGS" $LaunchArgs
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$LaunchArgs"
    ${EndIf}
  ${EndIf}
FunctionEnd

; -----------------------------------------------------------------------------
; Uninstaller
; -----------------------------------------------------------------------------

Function un.onInit
  StrCpy $PassiveMode 0
  StrCpy $UpdateMode 0
  StrCpy $DeleteAppDataCheckboxState 0

  !insertmacro SetContext

  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_UNINIT
  !endif

  !insertmacro MUI_UNGETLANGUAGE

  ${un.GetParameters} $InstallerArgs

  ClearErrors
  ${GetOptions} $InstallerArgs "/P" $0
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ClearErrors
  ${GetOptions} $InstallerArgs "/UPDATE" $0
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  ClearErrors
  ${GetOptions} $InstallerArgs "/DELETEAPPDATA" $0
  ${IfNot} ${Errors}
    StrCpy $DeleteAppDataCheckboxState 1
  ${EndIf}
FunctionEnd

{{#if deep_link_protocols}}
Var DeepLinkCommand
{{/if}}

Section Uninstall
  ; Ensure running instances are closed before running --unintegrate / deleting files
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  ; Delete main executable
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete external binaries
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}

  ; Delete app associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      !insertmacro APP_UNASSOCIATE "{{ext}}" "{{or association.name ext}}"
    {{/each}}
  {{/each}}

  ; Delete deep links
  {{#each deep_link_protocols as |protocol| ~}}
    ReadRegStr $DeepLinkCommand SHCTX "Software\Classes\\{{protocol}}\shell\open\command" ""
    ${If} $DeepLinkCommand == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey SHCTX "Software\Classes\\{{protocol}}"
    ${EndIf}
  {{/each}}

  ; Delete uninstaller and empty install directories
  Delete "$INSTDIR\uninstall.exe"

  {{#each resources_ancestors}}
  RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"

  ; Remove shortcuts if not updating
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId

    ; Remove all-users Start Menu & Desktop shortcuts
    !insertmacro MUI_STARTMENU_GETFOLDER Application $AppStartMenuFolder
    !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      RMDir "$SMPROGRAMS\$AppStartMenuFolder"
    ${EndIf}
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Also remove any user-context shortcuts pointing to this installation
    SetShellVarContext current
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
    !insertmacro SetContext
  ${EndIf}

  ; Remove Add/Remove Programs entry
  !if "${INSTALLMODE}" == "both"
    DeleteRegKey SHCTX "${UNINSTKEY}"
  !else if "${INSTALLMODE}" == "perMachine"
    DeleteRegKey HKLM "${UNINSTKEY}"
  !else
    DeleteRegKey HKCU "${UNINSTKEY}"
  !endif

  ; Remove Autostart entry & persisted machine install prefs on real uninstall
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
  ${EndIf}

  ; Delete app data if checked (or `/DELETEAPPDATA`) and not updating:
  ; removes %APPDATA%\byndery (settings, history, state) as well as bundle-id folders.
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    SetShellVarContext current
    RMDir /r "$APPDATA\${PRODUCTNAME}"
    RMDir /r "$APPDATA\${BUNDLEID}"
    RMDir /r "$LOCALAPPDATA\${BUNDLEID}"
    !insertmacro SetContext
  ${EndIf}

  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    SetAutoClose true
  ${EndIf}
SectionEnd

; -----------------------------------------------------------------------------
; Shared Helper Functions
; -----------------------------------------------------------------------------

!if "${INSTALLMODE}" == "both"
Function SetMultiUserInstallLocation
  !if "${ARCH}" == "x86"
    ${If} $MultiUser.InstallMode == "AllUsers"
      StrCpy $INSTDIR "$PROGRAMFILES32\${PRODUCTNAME}"
    ${EndIf}
  !endif

  Call RestorePreviousInstallLocation
FunctionEnd
!endif

Function RestorePreviousInstallLocation
  ; Install dir passed with `/D=` takes precedence
  ${If} $CmdLineInstallDir != ""
    StrCpy $INSTDIR $CmdLineInstallDir
    Return
  ${EndIf}

  ; Prefer UninstallString parent dir (publisher-independent), fall back to MANUPRODUCTKEY
  ReadRegStr $PreviousInstallDir SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $PreviousInstallDir != ""
    StrCpy $0 $PreviousInstallDir 1
    ${If} $0 == '"'
      StrCpy $PreviousInstallDir $PreviousInstallDir -1 1
    ${EndIf}
    ${GetParent} $PreviousInstallDir $PreviousInstallDir
  ${EndIf}
  ${If} $PreviousInstallDir == ""
    ReadRegStr $PreviousInstallDir SHCTX "${MANUPRODUCTKEY}" ""
  ${EndIf}
  ${If} $PreviousInstallDir != ""
    StrCpy $INSTDIR $PreviousInstallDir
  ${EndIf}
FunctionEnd

Function Skip
  Abort
FunctionEnd

Function SkipIfPassiveOrUpdate
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    Abort
  ${EndIf}
FunctionEnd

Function un.SkipIfPassive
  ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
FunctionEnd
