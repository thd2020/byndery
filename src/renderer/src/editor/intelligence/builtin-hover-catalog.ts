// Universal Built-in Hover Documentation Catalog.
//
// Instant, zero-LSP hover documentation cards for:
//   - PowerShell cmdlets, aliases, automatic/preference vars, $env:*, dash operators, keywords
//   - Windows CMD / Batch commands, dynamic %~dp0 / %%~fni modifier decoder, %ERRORLEVEL% vars
//   - VBScript / WSF keywords, built-in functions, WScript.* / Err.* / vb* constants
//   - Bash / Shell special params, builtins, [ ... ] test flags, dynamic ${var:-default} decoder
//   - General language keywords (tailored per language!), built-in & utility types, core stdlib,
//     and decorators / attributes / Rust macros across TS/JS, Python, Rust, Go, C/C++, Java, C#, SQL, CSS.

export interface BuiltinHoverParam {
  name: string
  type?: string
  defaultValue?: string
  doc?: string
  mandatory?: boolean
  position?: number | 'named'
  pipelineInput?: boolean
  aliases?: string[]
  acceptedValues?: Record<string, string>
}

export interface BuiltinHoverExport {
  name: string
  /** Optional qualified key for clicking to drill in, e.g. `asyncio.run` */
  target?: string
  kind?: string
  signature?: string
  summary?: string
}

export interface BuiltinHoverInfo {
  name: string
  cardType: 'variable' | 'definition'
  kindChip: string
  symbolKind: string
  originLabel: string
  moduleName?: string
  signature: string
  typeBadge?: string
  containerName?: string
  docSummary: string
  exampleCode?: string
  parameters?: BuiltinHoverParam[]
  returnsDoc?: string
  throwsDoc?: string
  metadataLine?: string
  exports?: BuiltinHoverExport[]
  docsUrl?: string
  deprecated?: boolean | string
  aliases?: string[]
  isBuiltin: true
}

type DefSpec = Omit<BuiltinHoverInfo, 'isBuiltin' | 'cardType'> & {
  cardType?: 'variable' | 'definition'
}

function makeDef(spec: DefSpec): BuiltinHoverInfo {
  return {
    cardType: spec.cardType ?? 'definition',
    ...spec,
    isBuiltin: true
  }
}

function makeVar(
  name: string,
  originLabel: string,
  typeBadge: string,
  docSummary: string,
  opts?: {
    kindChip?: string
    signature?: string
    exampleCode?: string
    docsUrl?: string
    deprecated?: boolean | string
  }
): BuiltinHoverInfo {
  return {
    name,
    cardType: 'variable',
    kindChip: opts?.kindChip ?? 'builtin',
    symbolKind: 'variable',
    originLabel,
    signature: opts?.signature ?? `${name}: ${typeBadge}`,
    typeBadge,
    docSummary,
    exampleCode: opts?.exampleCode,
    docsUrl: opts?.docsUrl,
    deprecated: opts?.deprecated,
    isBuiltin: true
  }
}

// ── 1. PowerShell Catalog ────────────────────────────────────────────────────

interface PsCmdletSpec {
  name: string
  module?: string
  signature: string
  doc: string
  params?: BuiltinHoverParam[]
  positionalParams?: string[]
  returns?: string
  example?: string
  aliases?: string[]
  deprecated?: boolean | string
}

const PS_CMDLET_SPECS: readonly PsCmdletSpec[] = [
  {
    name: 'Get-ChildItem',
    signature: 'Get-ChildItem [[-Path] <string[]>] [-Filter <string>] [-Recurse] [-File] [-Directory] [-Force]',
    doc: 'Gets the files, directories, registry keys, or provider items in one or more locations.',
    params: [
      { name: '-Path', type: 'string[]', defaultValue: '.', doc: 'Location(s) to list (supports wildcards)' },
      { name: '-Filter', type: 'string', doc: 'Provider-level filter (faster than -Include)' },
      { name: '-Recurse', type: 'switch', doc: 'Traverse child containers recursively' },
      { name: '-File', type: 'switch', doc: 'Return files only' }
    ],
    returns: 'FileInfo[] / DirectoryInfo[]',
    example: 'Get-ChildItem -Path ./logs -Filter *.log -File -Recurse',
    aliases: ['gci', 'ls', 'dir']
  },
  {
    name: 'Get-Content',
    signature: 'Get-Content [-Path] <string[]> [-Raw] [-Encoding <Encoding>] [-Tail <int>] [-Wait]',
    doc: 'Reads the content of a file or item line by line, or as a single string with -Raw.',
    params: [
      { name: '-Path', type: 'string[]', doc: 'File path(s) to read' },
      { name: '-Raw', type: 'switch', doc: 'Read entire file as a single string (faster for JSON/parsing)' },
      { name: '-Encoding', type: 'Encoding', defaultValue: 'utf8', doc: 'Character encoding' }
    ],
    returns: 'string[] | string',
    example: '$cfg = Get-Content -Path ./config.json -Raw | ConvertFrom-Json',
    aliases: ['gc', 'cat', 'type']
  },
  {
    name: 'Set-Content',
    signature: 'Set-Content [-Path] <string[]> [-Value] <Object[]> [-Encoding <Encoding>] [-NoNewline]',
    doc: 'Writes or replaces the content of a file with the specified value.',
    params: [
      { name: '-Path', type: 'string[]', doc: 'Target file path' },
      { name: '-Value', type: 'Object[]', doc: 'Content to write' },
      { name: '-Encoding', type: 'Encoding', doc: 'Output text encoding (e.g. utf8NoBOM)' }
    ],
    example: 'Set-Content -Path ./out.txt -Value $text -Encoding utf8',
    aliases: ['sc']
  },
  {
    name: 'Add-Content',
    signature: 'Add-Content [-Path] <string[]> [-Value] <Object[]> [-Encoding <Encoding>]',
    doc: 'Appends content to the end of the specified file without overwriting existing data.',
    example: 'Add-Content -Path ./sync.log -Value "$(Get-Date) OK"',
    aliases: ['ac']
  },
  {
    name: 'Out-File',
    signature: 'Out-File [-FilePath] <string> [-Append] [-Encoding <Encoding>] [-Width <int>]',
    doc: 'Sends formatted pipeline output to a file.',
    example: 'Get-Process | Out-File -FilePath ./procs.txt -Encoding utf8'
  },
  {
    name: 'Copy-Item',
    signature: 'Copy-Item [-Path] <string[]> [[-Destination] <string>] [-Recurse] [-Force]',
    doc: 'Copies an item (file, directory, or registry key) from one location to another.',
    example: 'Copy-Item -Path ./dist -Destination ./backup -Recurse -Force',
    aliases: ['cpi', 'cp', 'copy']
  },
  {
    name: 'Move-Item',
    signature: 'Move-Item [-Path] <string[]> [[-Destination] <string>] [-Force]',
    doc: 'Moves an item including its properties, contents, and child items to another location.',
    example: 'Move-Item -Path ./draft.md -Destination ./published/',
    aliases: ['mi', 'mv', 'move']
  },
  {
    name: 'Remove-Item',
    signature: 'Remove-Item [-Path] <string[]> [-Recurse] [-Force] [-WhatIf]',
    doc: 'Deletes files, directories, variables, aliases, or other provider items.',
    params: [
      { name: '-Path', type: 'string[]', doc: 'Item path(s) to delete' },
      { name: '-Recurse', type: 'switch', doc: 'Delete subdirectories and files' },
      { name: '-Force', type: 'switch', doc: 'Remove read-only or hidden items' }
    ],
    example: 'Remove-Item -Path ./tmp -Recurse -Force',
    aliases: ['ri', 'rm', 'del', 'rd', 'erase']
  },
  {
    name: 'New-Item',
    signature: 'New-Item [-Path] <string[]> [-ItemType <string>] [-Value <Object>] [-Force]',
    doc: 'Creates a new file, directory, symbolic link, or provider item.',
    example: 'New-Item -Path ./logs -ItemType Directory -Force',
    aliases: ['ni']
  },
  {
    name: 'Rename-Item',
    signature: 'Rename-Item [-Path] <string> [-NewName] <string> [-Force]',
    doc: 'Renames an item in a PowerShell provider namespace.',
    aliases: ['rni', 'ren']
  },
  {
    name: 'Test-Path',
    signature: 'Test-Path [-Path] <string[]> [-PathType <Any|Container|Leaf>]',
    doc: 'Returns $true if all elements of a path exist, or $false otherwise.',
    returns: 'bool',
    example: 'if (Test-Path -Path $target -PathType Leaf) { ... }'
  },
  {
    name: 'Join-Path',
    signature: 'Join-Path [-Path] <string[]> [-ChildPath] <string> [[-AdditionalChildPath] <string[]>]',
    doc: 'Combines a path and child path(s) using the platform directory separator.',
    returns: 'string',
    example: '$logFile = Join-Path $PSScriptRoot "logs" "sync.log"'
  },
  {
    name: 'Split-Path',
    signature: 'Split-Path [-Path] <string[]> [-Parent | -Leaf | -LeafBase | -Extension | -Qualifier]',
    doc: 'Returns the specified part of a path (parent directory, filename, extension, or drive).',
    returns: 'string'
  },
  {
    name: 'Resolve-Path',
    signature: 'Resolve-Path [-Path] <string[]> [-Relative]',
    doc: 'Resolves wildcard characters and returns the full canonical path(s).',
    aliases: ['rvpa']
  },
  {
    name: 'Get-Item',
    signature: 'Get-Item [-Path] <string[]> [-Force]',
    doc: 'Gets the item at the specified location (without listing children).',
    aliases: ['gi']
  },
  {
    name: 'Get-ItemProperty',
    signature: 'Get-ItemProperty [-Path] <string[]> [[-Name] <string[]>]',
    doc: 'Gets properties of a specified item such as Windows Registry values or file attributes.',
    aliases: ['gp']
  },
  {
    name: 'Set-ItemProperty',
    signature: 'Set-ItemProperty [-Path] <string[]> [-Name] <string> [-Value] <Object>',
    doc: 'Creates or updates a property value on an item (commonly Registry values).',
    aliases: ['sp']
  },
  {
    name: 'Get-Location',
    signature: 'Get-Location [-PSDrive <string[]>]',
    doc: 'Gets the current working directory or provider location.',
    returns: 'PathInfo',
    aliases: ['gl', 'pwd']
  },
  {
    name: 'Set-Location',
    signature: 'Set-Location [[-Path] <string>] [-PassThru]',
    doc: 'Sets the current working location to a specified path.',
    aliases: ['sl', 'cd', 'chdir']
  },
  {
    name: 'Push-Location',
    signature: 'Push-Location [[-Path] <string>] [-StackName <string>]',
    doc: 'Adds the current location to the top of a location stack and changes to the new path.',
    aliases: ['pushd']
  },
  {
    name: 'Pop-Location',
    signature: 'Pop-Location [-StackName <string>]',
    doc: 'Restores the most recently pushed location from the location stack.',
    aliases: ['popd']
  },
  {
    name: 'Select-Object',
    signature: 'Select-Object [[-Property] <Object[]>] [-First <int>] [-Last <int>] [-Unique] [-ExpandProperty <string>]',
    doc: 'Selects specified properties of objects or a subset of objects from the pipeline.',
    example: 'Get-Process | Select-Object -First 5 Name, CPU',
    aliases: ['select']
  },
  {
    name: 'Where-Object',
    signature: 'Where-Object [-FilterScript] <scriptblock> | Where-Object [-Property] <string> [-EQ|-NE|-GT|-Match ...]',
    doc: 'Filters objects from the pipeline that satisfy the predicate script block or property condition.',
    example: '$files | Where-Object { $_.LastWriteTime -lt $cutoff }',
    aliases: ['where', '?']
  },
  {
    name: 'ForEach-Object',
    signature: 'ForEach-Object [-Process] <scriptblock[]> [-Begin <scriptblock>] [-End <scriptblock>] [-Parallel <scriptblock>]',
    doc: 'Performs an operation against each item in a pipeline collection.',
    example: '$items | ForEach-Object { Write-Output $_.Name }',
    aliases: ['foreach', '%']
  },
  {
    name: 'Sort-Object',
    signature: 'Sort-Object [[-Property] <Object[]>] [-Descending] [-Unique]',
    doc: 'Sorts pipeline objects by one or more property values.',
    aliases: ['sort']
  },
  {
    name: 'Group-Object',
    signature: 'Group-Object [[-Property] <Object[]>] [-NoElement] [-AsHashTable]',
    doc: 'Groups objects that share the same value for specified properties.',
    aliases: ['group']
  },
  {
    name: 'Measure-Object',
    signature: 'Measure-Object [[-Property] <string[]>] [-Sum] [-Average] [-Maximum] [-Minimum] [-Line] [-Word]',
    doc: 'Calculates numeric statistics or counts lines, words, and characters.',
    aliases: ['measure']
  },
  {
    name: 'Compare-Object',
    signature: 'Compare-Object [-ReferenceObject] <PSObject[]> [-DifferenceObject] <PSObject[]> [-Property <Object[]>]',
    doc: 'Compares two sets of objects and outputs side-indicator differences (`<=`, `=>`, `==`).',
    aliases: ['compare', 'diff']
  },
  {
    name: 'Tee-Object',
    signature: 'Tee-Object [-FilePath] <string> [-Append] | [-Variable <string>]',
    doc: 'Saves pipeline output to a file or variable while also passing it down the pipeline.',
    aliases: ['tee']
  },
  {
    name: 'Get-Member',
    signature: 'Get-Member [[-Name] <string[]>] [-InputObject <psobject>] [-MemberType <PSMemberTypes>]',
    doc: 'Inspects the .NET type, properties, and methods of objects in the pipeline.',
    aliases: ['gm']
  },
  {
    name: 'Format-Table',
    signature: 'Format-Table [[-Property] <Object[]>] [-AutoSize] [-Wrap]',
    doc: 'Formats pipeline output as a clean column-aligned table for display.',
    aliases: ['ft']
  },
  {
    name: 'Format-List',
    signature: 'Format-List [[-Property] <Object[]>]',
    doc: 'Formats pipeline output as a vertical list of property name/value pairs.',
    aliases: ['fl']
  },
  {
    name: 'Write-Output',
    signature: 'Write-Output [-InputObject] <psobject[]> [-NoEnumerate]',
    doc: 'Sends objects to the success output stream (pipeline). Preferred over Write-Host for data.',
    aliases: ['echo', 'write']
  },
  {
    name: 'Write-Host',
    signature: 'Write-Host [[-Object] <Object>] [-ForegroundColor <ConsoleColor>] [-NoNewline]',
    doc: 'Writes directly to the console host bypassing the success pipeline. Prefer Write-Output or Write-Information in reusable scripts.'
  },
  {
    name: 'Write-Information',
    signature: 'Write-Information [-MessageData] <Object> [-Tags <string[]>] [-InformationAction <ActionPreference>]',
    doc: 'Writes structured messages to the Information stream (stream 6), controllable via $InformationPreference.'
  },
  {
    name: 'Write-Verbose',
    signature: 'Write-Verbose [-Message] <string>',
    doc: 'Writes diagnostic text to the Verbose stream (shown when -Verbose is passed or $VerbosePreference is Continue).'
  },
  {
    name: 'Write-Warning',
    signature: 'Write-Warning [-Message] <string>',
    doc: 'Writes a warning message to the Warning stream (stream 3).'
  },
  {
    name: 'Write-Error',
    signature: 'Write-Error [-Message] <string> [-Category <ErrorCategory>] [-ErrorId <string>]',
    doc: 'Writes a non-terminating error to the Error stream (respects -ErrorAction).'
  },
  {
    name: 'Write-Debug',
    signature: 'Write-Debug [-Message] <string>',
    doc: 'Writes a debug message to the Debug stream (stream 5).'
  },
  {
    name: 'Invoke-RestMethod',
    signature: 'Invoke-RestMethod [-Uri] <uri> [-Method <WebRequestMethod>] [-Headers <IDictionary>] [-Body <Object>] [-ContentType <string>]',
    doc: 'Sends an HTTP/HTTPS REST request and automatically parses JSON/XML responses into PowerShell objects.',
    returns: 'PSCustomObject | XmlDocument | string',
    example: '$res = Invoke-RestMethod -Uri "https://api.example.com/health" -Method Get',
    aliases: ['irm']
  },
  {
    name: 'Invoke-WebRequest',
    signature: 'Invoke-WebRequest [-Uri] <uri> [-Method <WebRequestMethod>] [-OutFile <string>] [-Headers <IDictionary>]',
    doc: 'Sends an HTTP/HTTPS request and returns the full response object (StatusCode, Headers, Content) or downloads to -OutFile.',
    returns: 'WebResponseObject',
    aliases: ['iwr', 'curl', 'wget']
  },
  {
    name: 'Invoke-Command',
    signature: 'Invoke-Command [-ScriptBlock] <scriptblock> [-ComputerName <string[]>] [-ArgumentList <Object[]>]',
    doc: 'Runs a script block locally or on one or more remote computers via WinRM/SSH.',
    aliases: ['icm']
  },
  {
    name: 'Invoke-Expression',
    signature: 'Invoke-Expression [-Command] <string>',
    doc: 'Evaluates a string as PowerShell code. Avoid on untrusted input due to command-injection risk.',
    aliases: ['iex']
  },
  {
    name: 'ConvertFrom-Json',
    signature: 'ConvertFrom-Json [-InputObject] <string> [-AsHashtable] [-Depth <int>]',
    doc: 'Converts a JSON-formatted string into a PSCustomObject or Hashtable.',
    returns: 'PSCustomObject | Hashtable'
  },
  {
    name: 'ConvertTo-Json',
    signature: 'ConvertTo-Json [-InputObject] <Object> [-Depth <int>] [-Compress]',
    doc: 'Serializes an object to a JSON string (default -Depth is 2; pass -Depth 10 for nested objects).',
    returns: 'string'
  },
  {
    name: 'Import-Csv',
    signature: 'Import-Csv [-Path] <string[]> [-Delimiter <char>] [-Encoding <Encoding>]',
    doc: 'Reads a CSV file and creates table-like PSCustomObject rows from the columns.',
    returns: 'PSCustomObject[]',
    aliases: ['ipcsv']
  },
  {
    name: 'Export-Csv',
    signature: 'Export-Csv [-Path] <string> [-NoTypeInformation] [-Encoding <Encoding>] [-Append]',
    doc: 'Exports objects to a CSV file (use -NoTypeInformation in Windows PowerShell 5.1).',
    aliases: ['epcsv']
  },
  {
    name: 'Get-Process',
    signature: 'Get-Process [[-Name] <string[]>] [-Id <int[]>]',
    doc: 'Gets the processes running on the local computer.',
    returns: 'Process[]',
    aliases: ['gps', 'ps']
  },
  {
    name: 'Stop-Process',
    signature: 'Stop-Process [-Id <int[]> | -Name <string[]>] [-Force]',
    doc: 'Stops one or more running processes.',
    aliases: ['spps', 'kill']
  },
  {
    name: 'Start-Process',
    module: 'Microsoft.PowerShell.Management',
    signature:
      'Start-Process [-FilePath] <String> [[-ArgumentList] <String[]>] [-WorkingDirectory <String>] [-Verb <String>] [-WindowStyle <ProcessWindowStyle>] [-Wait] [-NoNewWindow] [-PassThru]',
    doc: 'Starts one or more processes on the local computer from an executable or associated document file, optionally specifying arguments, ShellExecute verbs (such as RunAs elevation), working directory, or window state.',
    positionalParams: ['-FilePath', '-ArgumentList'],
    params: [
      {
        name: '-FilePath',
        type: 'String',
        position: 0,
        mandatory: true,
        pipelineInput: false,
        aliases: ['-Path'],
        doc: 'Path or filename of the executable or document to start. Bare executable names (e.g. `wt.exe`) resolve via `PATH` and Windows App Paths.'
      },
      {
        name: '-ArgumentList',
        type: 'String[]',
        position: 1,
        mandatory: false,
        pipelineInput: false,
        aliases: ['-Args'],
        doc: 'Command-line arguments passed to the target executable.'
      },
      {
        name: '-Verb',
        type: 'String',
        position: 'named',
        mandatory: false,
        pipelineInput: false,
        doc: 'ShellExecute verb applied when launching the target (e.g. `RunAs` for UAC elevation, `Open`, `Print`, `Edit`, `RunAsUser`). Cannot be combined with `-NoNewWindow` or `-Credential`.',
        acceptedValues: {
          runas: 'Requests User Account Control (UAC) elevation via ShellExecute to launch the target executable with Administrator privileges. Contrasts with `Open` (standard launch), `Print`, `Edit`, and `RunAsUser` (alternate credentials).',
          open: 'Default ShellExecute verb; launches the executable or opens the document with its registered handler.',
          print: 'Prints the target document using its registered ShellExecute print verb.',
          edit: 'Opens the target file in its registered editor application.',
          runasuser: 'Prompts for alternate credentials to start the process under a different user account.',
          properties: 'Opens the Windows Shell Properties dialog for the target file or folder.'
        }
      },
      {
        name: '-WorkingDirectory',
        type: 'String',
        position: 'named',
        mandatory: false,
        pipelineInput: false,
        doc: 'Initial working directory for the spawned process.'
      },
      {
        name: '-WindowStyle',
        type: 'ProcessWindowStyle',
        position: 'named',
        mandatory: false,
        pipelineInput: false,
        doc: 'Initial window display state: `Normal`, `Hidden`, `Minimized`, or `Maximized`.'
      },
      {
        name: '-Wait',
        type: 'SwitchParameter',
        position: 'named',
        mandatory: false,
        pipelineInput: false,
        doc: 'Blocks execution until the started process and its child processes exit.'
      },
      {
        name: '-NoNewWindow',
        type: 'SwitchParameter',
        position: 'named',
        mandatory: false,
        pipelineInput: false,
        doc: 'Starts the process inside the current console window rather than creating a new window. Mutually exclusive with `-Verb` and `-WindowStyle`.'
      },
      {
        name: '-PassThru',
        type: 'SwitchParameter',
        position: 'named',
        mandatory: false,
        pipelineInput: false,
        doc: 'Returns a `System.Diagnostics.Process` object representing each started process.'
      },
      {
        name: '-Credential',
        type: 'PSCredential',
        position: 'named',
        mandatory: false,
        pipelineInput: false,
        doc: 'User account credentials used to start the process.'
      },
      {
        name: '-RedirectStandardOutput',
        type: 'String',
        position: 'named',
        mandatory: false,
        pipelineInput: false,
        doc: 'File path receiving redirected standard output from the process.'
      },
      {
        name: '-RedirectStandardError',
        type: 'String',
        position: 'named',
        mandatory: false,
        pipelineInput: false,
        doc: 'File path receiving redirected standard error from the process.'
      }
    ],
    returns: 'None by default; `System.Diagnostics.Process` when `-PassThru` is specified.',
    example: 'Start-Process "wt.exe" -Verb RunAs',
    aliases: ['saps', 'start']
  },
  {
    name: 'Get-Service',
    signature: 'Get-Service [[-Name] <string[]>]',
    doc: 'Gets Windows services on the computer and their running status.',
    aliases: ['gsv']
  },
  {
    name: 'Restart-Service',
    signature: 'Restart-Service [-Name] <string[]> [-Force] [-PassThru]',
    doc: 'Stops and then restarts one or more services.'
  },
  {
    name: 'Get-CimInstance',
    signature: 'Get-CimInstance [-ClassName] <string> [-Namespace <string>] [-Filter <string>]',
    doc: 'Queries CIM/WMI management classes. Modern cross-version replacement for Get-WmiObject.',
    aliases: ['gcim']
  },
  {
    name: 'Get-WmiObject',
    signature: 'Get-WmiObject [-Class] <string> [-Namespace <string>] [-Filter <string>]',
    doc: 'Legacy WMI query cmdlet (removed in PowerShell 7+). Migrate to Get-CimInstance.',
    deprecated: 'Use Get-CimInstance instead',
    aliases: ['gwmi']
  },
  {
    name: 'Get-Date',
    signature: 'Get-Date [-Format <string>] [-UFormat <string>] [-AsUTC]',
    doc: 'Gets the current date and time or formats a DateTime value.',
    returns: 'DateTime | string',
    example: 'Get-Date -Format "yyyy-MM-dd HH:mm:ss"'
  },
  {
    name: 'Start-Sleep',
    signature: 'Start-Sleep [-Seconds <double> | -Milliseconds <int>]',
    doc: 'Suspends execution of the script or session for the specified duration.',
    aliases: ['sleep']
  },
  {
    name: 'Set-StrictMode',
    signature: 'Set-StrictMode [-Version <Version>] | [-Off]',
    doc: 'Enforces strict coding rules such as throwing errors on uninitialized variables or missing properties.',
    example: 'Set-StrictMode -Version Latest'
  },
  {
    name: 'Import-Module',
    signature: 'Import-Module [-Name] <string[]> [-Force] [-DisableNameChecking]',
    doc: 'Adds one or more PowerShell modules to the current session.',
    aliases: ['ipmo']
  },
  {
    name: 'Export-ModuleMember',
    signature: 'Export-ModuleMember [[-Function] <string[]>] [-Cmdlet <string[]>] [-Variable <string[]>] [-Alias <string[]>]',
    doc: 'Specifies the public functions, variables, and aliases exported by a .psm1 module.'
  },
  {
    name: 'Select-String',
    signature: 'Select-String [-Pattern] <string[]> [-Path <string[]>] [-SimpleMatch] [-CaseSensitive]',
    doc: 'Searches strings and files for regex or literal text matches (PowerShell equivalent of grep).',
    returns: 'MatchInfo[]',
    aliases: ['sls']
  },
  {
    name: 'New-Object',
    signature: 'New-Object [-TypeName] <string> [[-ArgumentList] <Object[]>] [-Property <IDictionary>]',
    doc: 'Instantiates a .NET Framework or COM object.'
  },
  {
    name: 'Compress-Archive',
    signature: 'Compress-Archive [-Path] <string[]> [-DestinationPath] <string> [-Force] [-Update]',
    doc: 'Creates a ZIP archive from specified files or directories.'
  },
  {
    name: 'Expand-Archive',
    signature: 'Expand-Archive [-Path] <string> [[-DestinationPath] <string>] [-Force]',
    doc: 'Extracts files from a ZIP archive to a destination folder.'
  },
  {
    name: 'Get-FileHash',
    signature: 'Get-FileHash [-Path] <string[]> [-Algorithm <SHA256|SHA1|SHA384|SHA512|MD5>]',
    doc: 'Computes the cryptographic hash value of a file (defaults to SHA256).',
    returns: 'FileHashInfo'
  },
  {
    name: 'Get-Command',
    signature: 'Get-Command [[-Name] <string[]>] [-Module <string[]>] [-CommandType <CommandTypes>]',
    doc: 'Gets all cmdlets, functions, aliases, and scripts available in the current session.',
    aliases: ['gcm']
  },
  {
    name: 'Get-Help',
    signature: 'Get-Help [[-Name] <string>] [-Full] [-Examples] [-Online]',
    doc: 'Displays help documentation for PowerShell cmdlets, functions, and concepts.',
    aliases: ['help', 'man']
  },
  {
    name: 'Clear-Host',
    signature: 'Clear-Host',
    doc: 'Clears the console host screen buffer.',
    aliases: ['cls', 'clear']
  }
]

const PS_CMDLET_SPECS_MAP = new Map<string, PsCmdletSpec>()
const PS_CMDLETS_MAP = new Map<string, BuiltinHoverInfo>()
const PS_ALIASES_MAP = new Map<string, BuiltinHoverInfo>()
const PS_ALIAS_TO_CMDLET = new Map<string, string>()

function inferPsModule(name: string, explicit?: string): string {
  if (explicit) return explicit
  if (/^(?:Select|Where|ForEach|Sort|Group|Measure|Compare|Tee|Get-Member|Format|Write|Invoke-RestMethod|Invoke-WebRequest|ConvertFrom|ConvertTo|Import-Csv|Export-Csv|Get-Date|Start-Sleep|Select-String|New-Object|Get-FileHash)/i.test(name)) {
    return 'Microsoft.PowerShell.Utility'
  }
  if (/^(?:Compress|Expand)-Archive$/i.test(name)) return 'Microsoft.PowerShell.Archive'
  if (/^(?:Set-StrictMode|Import-Module|Export-ModuleMember|Get-Command|Get-Help|Invoke-Command|Invoke-Expression)/i.test(name)) {
    return 'Microsoft.PowerShell.Core'
  }
  if (/^Get-CimInstance$/i.test(name)) return 'CimCmdlets'
  return 'Microsoft.PowerShell.Management'
}

for (const spec of PS_CMDLET_SPECS) {
  const mod = inferPsModule(spec.name, spec.module)
  const specWithMod: PsCmdletSpec = { ...spec, module: mod }
  PS_CMDLET_SPECS_MAP.set(spec.name.toLowerCase(), specWithMod)
  const card = makeDef({
    name: spec.name,
    kindChip: 'cmdlet',
    symbolKind: 'cmdlet',
    originLabel: `PowerShell · ${mod}`,
    moduleName: mod,
    signature: spec.signature,
    docSummary: spec.doc,
    parameters: spec.params,
    returnsDoc: spec.returns,
    exampleCode: spec.example,
    aliases: spec.aliases,
    deprecated: spec.deprecated,
    docsUrl: `https://learn.microsoft.com/en-us/powershell/module/${mod.toLowerCase()}/${spec.name.toLowerCase()}`
  })
  PS_CMDLETS_MAP.set(spec.name.toLowerCase(), card)
  if (spec.aliases) {
    for (const al of spec.aliases) {
      PS_ALIAS_TO_CMDLET.set(al.toLowerCase(), spec.name.toLowerCase())
      PS_ALIASES_MAP.set(al.toLowerCase(), {
        ...card,
        name: `${al} → ${spec.name}`,
        kindChip: 'alias',
        originLabel: `PowerShell Alias · ${spec.name} (${mod})`,
        docSummary: `Built-in alias for \`${spec.name}\`. ${spec.doc}`
      })
    }
  }
}

const PS_PROVIDERS: Record<string, [string, string, string?]> = {
  'env:': ['Environment Provider', 'Exposes process environment variables as a PowerShell drive (`Get-ChildItem Env:`, `$env:PATH`).', 'Get-ChildItem Env: | Sort-Object Name'],
  'hklm:': ['Registry Provider (HKLM)', 'Maps `HKEY_LOCAL_MACHINE` Windows Registry hive as a navigable drive.', 'Get-ItemProperty "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"'],
  'hkcu:': ['Registry Provider (HKCU)', 'Maps `HKEY_CURRENT_USER` Windows Registry hive as a navigable drive.', 'Get-ChildItem HKCU:\\Environment'],
  'registry::': ['Registry Provider', 'Provider-qualified prefix for accessing any Windows Registry path including `HKEY_CLASSES_ROOT` or `HKEY_USERS`.'],
  'cert:': ['Certificate Provider', 'Exposes Windows X.509 certificate stores (`Cert:\\CurrentUser\\My`, `Cert:\\LocalMachine\\Root`).'],
  'alias:': ['Alias Provider', 'Exposes all active PowerShell command aliases in the current session.'],
  'function:': ['Function Provider', 'Exposes all defined PowerShell functions and filters in the current session.'],
  'variable:': ['Variable Provider', 'Exposes all PowerShell variables in the current scope as drive items.'],
  'filesystem::': ['FileSystem Provider', 'Explicitly qualifies a filesystem path (useful for UNC paths or paths with brackets).']
}

const PS_AUTO_VARS: Record<string, [string, string, string?]> = {
  $_: ['Object', 'Current pipeline object in script blocks (`Where-Object`, `ForEach-Object`, `catch`, `switch`). Alias of `$PSItem`.'],
  $psitem: ['Object', 'Current pipeline object in script blocks. Identical to `$_`.'],
  $psscriptroot: ['string', 'Full directory path from which the current script is being executed.', 'Join-Path $PSScriptRoot "config.json"'],
  $pscommandpath: ['string', 'Full file path and filename of the script currently being executed.'],
  $lastexitcode: ['int', 'Exit code of the most recently executed native executable (0 typically indicates success).', 'if ($LASTEXITCODE -ne 0) { throw "Command failed" }'],
  '$?': ['bool', 'Execution status of the last command (`$true` if it succeeded, `$false` if an error occurred).'],
  '$^': ['string', 'First token in the last line received by the PowerShell session.'],
  '$$': ['string', 'Last token in the last line received by the PowerShell session.'],
  $error: ['ArrayList<ErrorRecord>', 'Array of recent error objects in the current session (`$Error[0]` is the most recent error).'],
  $erroractionpreference: ['ActionPreference', 'Controls how PowerShell handles non-terminating errors (`Continue`, `Stop`, `SilentlyContinue`, `Inquire`).', '$ErrorActionPreference = "Stop"'],
  $informationpreference: ['ActionPreference', 'Controls visibility of `Write-Information` messages (`SilentlyContinue`, `Continue`).'],
  $verbosepreference: ['ActionPreference', 'Controls visibility of `Write-Verbose` messages (`SilentlyContinue`, `Continue`).'],
  $warningpreference: ['ActionPreference', 'Controls handling of `Write-Warning` messages (default: `Continue`).'],
  $debugpreference: ['ActionPreference', 'Controls handling of `Write-Debug` messages (default: `SilentlyContinue`).'],
  $progresspreference: ['ActionPreference', 'Controls whether progress bars (`Write-Progress`, `Invoke-WebRequest`) are rendered (`Continue`, `SilentlyContinue`).'],
  $confirmpreference: ['ConfirmImpact', 'Controls automatic confirmation prompts (`High`, `Medium`, `Low`, `None`).'],
  $whatifpreference: ['bool', 'When `$true`, cmdlets that support `-WhatIf` simulate changes without executing them.'],
  $psversiontable: ['Hashtable', 'Read-only hashtable containing the installed PowerShell version, edition (`Core`/`Desktop`), and OS details.'],
  $pid: ['int', 'Process identifier (PID) of the host process running the current PowerShell session.'],
  $pwd: ['PathInfo', 'Current working directory object (`$PWD.Path` gives the string path).'],
  $home: ['string', 'Full path of the current user home directory.'],
  $profile: ['string', 'Full path to the PowerShell profile script for the current user and host.'],
  $host: ['PSHost', 'Object representing the current host application running PowerShell.'],
  $input: ['IEnumerator', 'Enumerator over all input passed to a function through the pipeline.'],
  $args: ['Object[]', 'Array of undeclared positional argument values passed to a function or script.'],
  $matches: ['Hashtable', 'Populated by the `-match` / `-notmatch` operator with regex capture groups (`$Matches[0]`, `$Matches[1]`).'],
  $myinvocation: ['InvocationInfo', 'Information about the current command, script path, bound parameters, and caller.'],
  $executioncontext: ['EngineIntrinsics', 'Provides access to PowerShell engine services and session state.'],
  $ofs: ['string', 'Output Field Separator used when converting an array to a string (defaults to a single space `" "`).'],
  $true: ['bool', 'Boolean literal representing true.'],
  $false: ['bool', 'Boolean literal representing false.'],
  $null: ['null', 'Represents an absent or empty value. Always place `$null` on the LEFT of `-eq` / `-ne` comparisons.'],
  $iswindows: ['bool', '`$true` when running on Windows (PowerShell 6+).'],
  $islinux: ['bool', '`$true` when running on Linux (PowerShell 6+).'],
  $ismacos: ['bool', '`$true` when running on macOS (PowerShell 6+).'],
  $psboundparameters: ['Dictionary<string, Object>', 'Dictionary of named parameters explicitly passed to the current script or function — ideal for splatting (`@PSBoundParameters`).', 'Invoke-Helper @PSBoundParameters'],
  $pscmdlet: ['PSCmdlet', 'Available inside `[CmdletBinding()]` advanced functions; exposes `.ShouldProcess()`, `.ParameterSetName`, and `.ThrowTerminatingError()`.'],
  $foreach: ['IEnumerator', 'Enumerator for the active `foreach` loop (`$foreach.MoveNext()`, `$foreach.Current`).'],
  $switch: ['IEnumerator', 'Enumerator for the active `switch` statement.'],
  $psstyle: ['PSStyle', 'PowerShell 7.2+ ANSI escape formatting helper (`$PSStyle.Foreground.Green`, `$PSStyle.Reset`).']
}

const PS_OPERATORS: Record<string, [string, string, string?]> = {
  '-eq': ['Comparison', 'Case-insensitive equality comparison (filters items when LHS is a collection).', '$status -eq "OK"'],
  '-ne': ['Comparison', 'Case-insensitive inequality comparison.'],
  '-ceq': ['Comparison', 'Case-sensitive equality comparison.'],
  '-cne': ['Comparison', 'Case-sensitive inequality comparison.'],
  '-ieq': ['Comparison', 'Explicitly case-insensitive equality comparison.'],
  '-ine': ['Comparison', 'Explicitly case-insensitive inequality comparison.'],
  '-gt': ['Comparison', 'Greater-than comparison.'],
  '-ge': ['Comparison', 'Greater-than-or-equal comparison.'],
  '-lt': ['Comparison', 'Less-than comparison.'],
  '-le': ['Comparison', 'Less-than-or-equal comparison.'],
  '-like': ['Wildcard', 'Case-insensitive wildcard pattern match supporting `*`, `?`, and `[a-z]`.', '$name -like "*.ps1"'],
  '-notlike': ['Wildcard', 'Case-insensitive negative wildcard match.'],
  '-match': ['Regex', 'Case-insensitive .NET regular expression match; populates `$Matches`.', '"v1.2.3" -match "v(\\d+)"'],
  '-notmatch': ['Regex', 'Case-insensitive negative regular expression match.'],
  '-contains': ['Containment', 'Returns `$true` if the left-hand collection contains the exact right-hand value.', '$list -contains "admin"'],
  '-notcontains': ['Containment', 'Returns `$true` if the left-hand collection does NOT contain the right-hand value.'],
  '-in': ['Containment', 'Returns `$true` if the left-hand value is present in the right-hand collection.', '$ext -in ".ps1", ".psm1"'],
  '-notin': ['Containment', 'Returns `$true` if the left-hand value is NOT present in the right-hand collection.'],
  '-replace': ['Regex', 'Replaces regex pattern matches in a string (case-insensitive by default).', '$s -replace "\\s+", "-"'],
  '-split': ['String', 'Splits a string into an array using a regex delimiter.'],
  '-join': ['String', 'Joins an array of strings into a single string with the specified separator.', '$items -join ", "'],
  '-and': ['Logical', 'Logical AND (short-circuits if left operand is falsy).'],
  '-or': ['Logical', 'Logical OR (short-circuits if left operand is truthy).'],
  '-xor': ['Logical', 'Logical exclusive OR (`$true` if exactly one operand is truthy).'],
  '-not': ['Logical', 'Logical negation (equivalent to `!`).'],
  '-is': ['Type', 'Tests whether an object is an instance of the specified .NET type.', '$val -is [int]'],
  '-isnot': ['Type', 'Tests whether an object is NOT an instance of the specified .NET type.'],
  '-as': ['Type', 'Safely converts an object to the target .NET type, returning `$null` on failure instead of throwing.'],
  '-f': ['Format', '.NET composite string formatting operator (`"{0} ({1})" -f $name, $count`).'],
  '-band': ['Bitwise', 'Bitwise AND operator.'],
  '-bor': ['Bitwise', 'Bitwise OR operator.'],
  '-bxor': ['Bitwise', 'Bitwise XOR operator.'],
  '-bnot': ['Bitwise', 'Bitwise NOT (ones complement) operator.']
}

const COMMON_ENV_DESCRIPTIONS: Record<string, string> = {
  PATH: 'Semicolon/colon-separated list of directories searched for executable commands.',
  USERPROFILE: 'Path to the current Windows user profile directory (e.g. `C:\\Users\\Name`).',
  APPDATA: 'Roaming application data directory (`%USERPROFILE%\\AppData\\Roaming`).',
  LOCALAPPDATA: 'Machine-local application data directory (`%USERPROFILE%\\AppData\\Local`).',
  TEMP: 'Directory used for temporary files.',
  TMP: 'Directory used for temporary files (alias of TEMP).',
  COMPUTERNAME: 'NetBIOS hostname of the local Windows computer.',
  USERNAME: 'Account name of the currently logged-in user.',
  OS: 'Operating system family identifier (e.g. `Windows_NT`).',
  COMSPEC: 'Full path to the Windows command interpreter (`cmd.exe`).',
  SYSTEMROOT: 'Windows installation directory (typically `C:\\Windows`).',
  WINDIR: 'Windows installation directory (equivalent to `SystemRoot`).',
  SYSTEMDRIVE: 'Drive letter hosting the Windows installation (typically `C:`).',
  PROGRAMFILES: 'Default installation folder for 64-bit applications (`C:\\Program Files`).',
  'PROGRAMFILES(X86)': 'Installation folder for 32-bit applications on 64-bit Windows.',
  PROGRAMDATA: 'Shared application data directory across all users (`C:\\ProgramData`).',
  HOMEDRIVE: 'Drive letter mapped to the user home directory.',
  HOMEPATH: 'Path portion of the user home directory on `HOMEDRIVE`.',
  PATHEXT: 'File extensions treated as executable without typing the extension (`.COM;.EXE;.BAT;.CMD;...`).',
  PSMODULEPATH: 'Search paths where PowerShell automatically discovers and imports modules.',
  NUMBER_OF_PROCESSORS: 'Number of logical CPU cores available to the OS.',
  PROCESSOR_ARCHITECTURE: 'CPU architecture of the current process (`AMD64`, `ARM64`, `x86`).',
  HOME: 'Home directory of the current user.'
}

// ── 2. Windows CMD / Batch Catalog ───────────────────────────────────────────

const BATCH_COMMANDS_SPEC: Record<string, [string, string, string?, boolean?]> = {
  set: ['set ["var=value"] | set /a expr | set /p "var=prompt"', 'Displays, sets, or removes CMD environment variables. Use quotes `set "var=val"` to avoid trailing-space bugs.', 'set "OUT_DIR=%~dp0build"'],
  setlocal: ['setlocal [EnableExtensions] [EnableDelayedExpansion]', 'Scopes environment variable and working directory changes to the current batch file or `endlocal`.', 'setlocal EnableDelayedExpansion'],
  endlocal: ['endlocal', 'Ends localization begun by `setlocal` and restores prior environment variables and directory.'],
  if: ['if [/i] [not] "a"=="b" command | if [not] exist path | if [not] defined var', 'Performs conditional execution. Quote both sides of variable comparisons to handle empty values and spaces.', 'if /i "%ENV%"=="prod" goto :deploy'],
  else: ['else ( ... )', 'Alternative branch executed when the preceding `if` condition is false. Must appear on the same line as the closing `)`.'],
  for: ['for [/d | /r | /l | /f "opts"] %%i in (set) do command', 'Iterates over files, directories, number ranges, or command/file lines. Scripts require double `%%i`.', 'for /f "usebackq delims=" %%L in ("list.txt") do echo %%L'],
  goto: ['goto :label | goto :eof', 'Jumps execution to a `:label` line (`goto :eof` exits the current subroutine or batch script).'],
  call: ['call :label [args] | call other.bat [args]', 'Calls a subroutine label or another batch script and returns control when it finishes.', 'call :log "Build succeeded"'],
  exit: ['exit [/b] [exitCode]', 'Exits CMD or (with `/b`) exits only the current batch script/subroutine with the given `%ERRORLEVEL%`.', 'exit /b 1'],
  echo: ['echo [on | off | message] | echo.', 'Displays messages or toggles command echoing (`@echo off` suppresses command echo at script start).'],
  rem: ['REM [comment]', 'Records a remark/comment line ignored by `cmd.exe`. Safer than `::` inside parenthesized `( ... )` blocks.'],
  cd: ['cd [/d] [drive:][path]', 'Displays or changes the current directory. Pass `/d` to switch drives at the same time.', 'cd /d "%~dp0"'],
  chdir: ['chdir [/d] [drive:][path]', 'Alias for `cd`. Changes the current working directory (pass `/d` when changing drive letters).'],
  pushd: ['pushd [path]', 'Saves the current directory onto a stack and switches to `path` (supports UNC paths and switches drives automatically).'],
  popd: ['popd', 'Restores the directory saved by the most recent `pushd`.'],
  dir: ['dir [path] [/b] [/s] [/a:d|-d]', 'Lists files and subdirectories (`/b` bare format, `/s` recursive).'],
  copy: ['copy [/y] source destination', 'Copies one or more files (`/y` suppresses overwrite prompts).'],
  xcopy: ['xcopy source destination [/e] [/i] [/y] [/h]', 'Copies files and directory trees (for robust mirroring, prefer `robocopy`).'],
  robocopy: ['robocopy source destination [files] [/e | /mir] [/r:n] [/w:n] [/mt]', 'Robust Windows file copy utility. Exit codes 0–7 indicate success; 8+ indicate errors.', 'robocopy "%SRC%" "%DST%" /mir /r:2 /w:5 /mt:8'],
  move: ['move [/y] source destination', 'Moves or renames files and directories.'],
  ren: ['ren oldname newname', 'Renames a file or directory.'],
  rename: ['rename oldname newname', 'Renames a file or directory (alias of `ren`).'],
  del: ['del [/f] [/s] [/q] names', 'Deletes one or more files (`/f` force read-only, `/s` recurse, `/q` quiet).'],
  erase: ['erase [/f] [/s] [/q] names', 'Alias of `del`. Deletes one or more files.'],
  rd: ['rd [/s] [/q] path', 'Removes a directory (`/s` removes directory tree, `/q` suppresses confirmation).'],
  rmdir: ['rmdir [/s] [/q] path', 'Removes a directory (alias of `rd`).'],
  md: ['md path', 'Creates a directory (and any missing intermediate parent directories).'],
  mkdir: ['mkdir path', 'Creates a directory (alias of `md`).'],
  type: ['type filename', 'Prints the text contents of a file to standard output.'],
  find: ['find [/i] [/c] [/v] "string" [file]', 'Searches for a literal text string in file(s) or piped input.'],
  findstr: ['findstr [/i] [/r] [/l] [/s] [/n] "pattern" [files]', 'Searches files or input using regular expressions or literal strings.'],
  sort: ['sort [/r] [file]', 'Sorts lines of input alphabetically (`/r` reverses order).'],
  more: ['more [file]', 'Displays output one screen at a time.'],
  cls: ['cls', 'Clears the Command Prompt screen.'],
  pause: ['pause', 'Suspends batch execution and prompts "Press any key to continue...".'],
  timeout: ['timeout /t seconds [/nobreak]', 'Pauses script execution for the specified number of seconds.'],
  choice: ['choice [/c choices] [/m "message"] [/t sec /d default]', 'Prompts the user to pick a single-character option and sets `%ERRORLEVEL%` to its 1-based index.'],
  title: ['title string', 'Sets the window title of the Command Prompt console.'],
  color: ['color [attr]', 'Sets console background and foreground hex colors.'],
  chcp: ['chcp [codepage]', 'Displays or sets the active console code page (`chcp 65001` switches to UTF-8).', 'chcp 65001 >nul'],
  start: ['start ["title"] [/wait] [/b] [/d path] program [args]', 'Starts a separate window or background process (`/b` shares console, `/wait` blocks until exit).'],
  tasklist: ['tasklist [/fi "filter"] [/fo table|csv]', 'Lists running local or remote processes.'],
  taskkill: ['taskkill [/f] [/t] [/pid pid | /im image.exe]', 'Terminates processes by PID or image name (`/f` force, `/t` kill child tree).'],
  where: ['where [/q] pattern', 'Searches `%PATH%` and the current directory for files matching `pattern` (`/q` sets exit code silently).'],
  whoami: ['whoami [/user | /groups | /priv]', 'Displays the current user name, domain, groups, or privileges.'],
  shift: ['shift [/n]', 'Shifts positional batch arguments `%1`..`%9` left by one position.'],
  mklink: ['mklink [/d | /h | /j] Link Target', 'Creates a symbolic link, directory junction (`/j`), or hard link (`/h`).'],
  icacls: ['icacls path [/grant | /deny | /remove ...]', 'Displays or modifies NTFS access control lists (ACLs).'],
  attrib: ['attrib [+|-][R|A|S|H] path [/s] [/d]', 'Displays or changes file attributes (Read-only, Archive, System, Hidden).'],
  reg: ['reg query | add | delete | export | import ...', 'Reads or modifies Windows Registry keys and values from the command line.'],
  sc: ['sc query | start | stop | config | create | delete service', 'Communicates with the Windows Service Control Manager.'],
  net: ['net start | stop | user | use | share ...', 'Manages Windows services, users, mapped drives, and network shares.'],
  netsh: ['netsh interface | advfirewall | wlan ...', 'Configures Windows networking and firewall settings.'],
  schtasks: ['schtasks /query | /create | /run | /delete ...', 'Creates, queries, runs, or deletes Windows Scheduled Tasks.'],
  wmic: ['wmic [alias] [verb] ...', 'Deprecated Windows Management Instrumentation CLI (removed in Windows 11 24H2+). Use PowerShell `Get-CimInstance` instead.', undefined, true],
  powershell: ['powershell [-NoProfile] [-ExecutionPolicy Bypass] [-File script.ps1 | -Command "..."]', 'Launches Windows PowerShell 5.1.'],
  pwsh: ['pwsh [-NoProfile] [-File script.ps1 | -Command "..."]', 'Launches cross-platform PowerShell 7+.'],
  cscript: ['cscript [//nologo] script.vbs [args]', 'Runs a VBScript/JScript/WSF file using the console Windows Script Host.'],
  wscript: ['wscript script.vbs [args]', 'Runs a VBScript/JScript/WSF file using the GUI Windows Script Host.'],
  cmd: ['cmd [/c | /k] command', 'Starts a new `cmd.exe` instance (`/c` runs command and exits, `/k` keeps shell open).'],
  tar: ['tar -xf archive.zip | tar -czf out.tar.gz dir', 'Built-in Windows bsdtar utility for creating and extracting ZIP/TAR archives.'],
  curl: ['curl [options] url', 'Built-in Windows HTTP/HTTPS data transfer tool.'],
  ping: ['ping [-n count] [-w timeout] host', 'Sends ICMP Echo requests to test network reachability.'],
  certutil: ['certutil -hashfile file SHA256', 'Windows certificate utility (also commonly used to compute file hashes).'],
  forfiles: ['forfiles [/p path] [/m mask] [/d -days] [/c "cmd"]', 'Selects files by name or age and executes a command on each.'],
  clip: ['command | clip', 'Redirects command output directly to the Windows clipboard.'],
  fc: ['fc [/b | /l] file1 file2', 'Compares two files and displays differences.']
}

const BATCH_DYNAMIC_VARS: Record<string, [string, string]> = {
  ERRORLEVEL: ['int', 'Dynamic CMD variable returning the exit code of the last executed command (0 = success).'],
  CD: ['string', 'Dynamic CMD variable expanding to the current working directory path.'],
  DATE: ['string', 'Dynamic CMD variable expanding to the current locale-formatted date.'],
  TIME: ['string', 'Dynamic CMD variable expanding to the current time (`HH:MM:SS.cc`).'],
  RANDOM: ['int', 'Dynamic CMD variable returning a random decimal integer between 0 and 32767.'],
  CMDCMDLINE: ['string', 'Exact command line used to start the current `cmd.exe` instance.'],
  CMDEXTVERSION: ['int', 'Version number of the active CMD Command Extensions (typically `2`).']
}

const BATCH_MODIFIER_MEANINGS: Record<string, string> = {
  f: 'Fully qualified path name',
  d: 'Drive letter only (e.g. `C:`)',
  p: 'Path only with trailing `\\` (e.g. `\\Scripts\\`)',
  n: 'File name only without extension',
  x: 'File extension only (including `.`)',
  s: 'Path containing short 8.3 names only',
  a: 'File attributes string (`drah--...`)',
  t: 'Last modified date and time of file',
  z: 'File size in bytes'
}

function decodeBatchModifier(raw: string): BuiltinHoverInfo | null {
  const m = /^(%{1,2})~([fdpnxsatz]*)(?:\$([A-Za-z0-9_]+):)?([0-9*A-Za-z])$/i.exec(raw.trim())
  if (!m) return null
  const isForVar = m[1] === '%%'
  const mods = m[2].toLowerCase()
  const pathSearchEnv = m[3]
  const target = m[4]

  const targetDesc =
    target === '0'
      ? 'current batch script (`%0`)'
      : target === '*'
        ? 'all script arguments (`%*`)'
        : /^[1-9]$/.test(target)
          ? `positional script argument #${target} (\`%${target}\`)`
          : `FOR loop variable (\`%%${target}\`)`

  const parts: string[] = ['`~` — strips surrounding double quotes']
  for (const ch of mods) {
    const desc = BATCH_MODIFIER_MEANINGS[ch]
    if (desc) parts.push(`\`${ch}\` — ${desc}`)
  }
  if (pathSearchEnv) {
    parts.push(`\`$${pathSearchEnv}:\` — searches directories listed in \`%${pathSearchEnv}%\``)
  }

  let sample = 'C:\\Scripts\\deploy.bat'
  if (mods === 'dp') sample = 'C:\\Scripts\\'
  else if (mods === 'nx') sample = 'deploy.bat'
  else if (mods === 'n') sample = 'deploy'
  else if (mods === 'x') sample = '.bat'
  else if (mods === 'd') sample = 'C:'
  else if (mods === 'p') sample = '\\Scripts\\'
  else if (mods === 'f' || mods === 'dpnx') sample = 'C:\\Scripts\\deploy.bat'
  else if (mods === 'z') sample = '4096'

  return {
    name: raw,
    cardType: 'variable',
    kindChip: 'modifier',
    symbolKind: 'variable',
    originLabel: 'CMD Parameter Expansion',
    signature: `${raw}  →  ${isForVar ? 'FOR' : 'Batch'} path modifier on ${targetDesc}`,
    typeBadge: 'string',
    docSummary: `Expands ${targetDesc} with modifiers:\n${parts.map((p) => `• ${p}`).join('\n')}`,
    exampleCode: `Example result: "${sample}"`,
    isBuiltin: true
  }
}

// ── 3. VBScript / WSF Catalog ────────────────────────────────────────────────

const VBS_FUNCTIONS_SPEC: Record<string, [string, string, string?, string?]> = {
  createobject: ['CreateObject(progId[, location])', 'Creates and returns a reference to a COM/Automation object (must be assigned with `Set`).', 'Object', 'Set fso = CreateObject("Scripting.FileSystemObject")'],
  getobject: ['GetObject([pathname][, class])', 'Returns a reference to an existing COM/WMI object or file-backed Automation object (use with `Set`).', 'Object', 'Set wmi = GetObject("winmgmts://./root/cimv2")'],
  getref: ['GetRef(procName)', 'Returns a callable reference to a VBScript Sub or Function for event binding.', 'Object'],
  msgbox: ['MsgBox(prompt[, buttons][, title])', 'Displays a modal dialog box and returns an integer indicating which button was clicked (`vbOK`, `vbYes`, etc.).', 'Integer', 'ans = MsgBox("Continue?", vbYesNo + vbQuestion, "Confirm")'],
  inputbox: ['InputBox(prompt[, title][, default])', 'Displays a dialog prompting the user for text input and returns the entered string (or `""` if canceled).', 'String'],
  len: ['Len(string | varname)', 'Returns the number of characters in a string or bytes required to store a variable.', 'Long'],
  mid: ['Mid(string, start[, length])', 'Returns a substring starting at 1-based position `start` with optional character `length`.', 'String'],
  left: ['Left(string, length)', 'Returns the leftmost `length` characters of a string.', 'String'],
  right: ['Right(string, length)', 'Returns the rightmost `length` characters of a string.', 'String'],
  instr: ['InStr([start, ]string1, string2[, compare])', 'Returns the 1-based position of the first occurrence of `string2` inside `string1`, or `0` if not found.', 'Long', 'If InStr(1, text, "error", vbTextCompare) > 0 Then'],
  instrrev: ['InStrRev(string1, string2[, start[, compare]])', 'Returns the 1-based position of the last occurrence of `string2` in `string1`, searching from the end.', 'Long'],
  replace: ['Replace(expression, find, replacewith[, start[, count[, compare]]])', 'Returns a string in which occurrences of `find` are replaced with `replacewith`.', 'String'],
  split: ['Split(expression[, delimiter[, count[, compare]]])', 'Splits a string into a zero-based 1D array of substrings (defaults to space delimiter).', 'String()'],
  join: ['Join(list[, delimiter])', 'Concatenates elements of a 1D array into a single string separated by `delimiter` (defaults to space).', 'String'],
  trim: ['Trim(string)', 'Removes both leading and trailing spaces from a string.', 'String'],
  ltrim: ['LTrim(string)', 'Removes leading spaces from a string.', 'String'],
  rtrim: ['RTrim(string)', 'Removes trailing spaces from a string.', 'String'],
  ucase: ['UCase(string)', 'Converts a string to uppercase.', 'String'],
  lcase: ['LCase(string)', 'Converts a string to lowercase.', 'String'],
  strcomp: ['StrComp(string1, string2[, compare])', 'Compares two strings (`-1`, `0`, or `1`). Use `vbTextCompare` for case-insensitive comparison.', 'Integer'],
  strreverse: ['StrReverse(string)', 'Returns a string with its character order reversed.', 'String'],
  space: ['Space(number)', 'Returns a string consisting of the specified number of space characters.', 'String'],
  string: ['String(number, character)', 'Returns a repeating character string of the specified length.', 'String'],
  chr: ['Chr(charcode)', 'Returns the ANSI character associated with `charcode`.', 'String'],
  chrw: ['ChrW(charcode)', 'Returns the Unicode character associated with `charcode`.', 'String'],
  asc: ['Asc(string)', 'Returns the ANSI character code of the first letter in `string`.', 'Integer'],
  ascw: ['AscW(string)', 'Returns the Unicode character code of the first letter in `string`.', 'Integer'],
  now: ['Now()', 'Returns the current system date and time.', 'Date'],
  date: ['Date()', 'Returns the current system date.', 'Date'],
  time: ['Time()', 'Returns the current system time.', 'Date'],
  timer: ['Timer()', 'Returns the number of seconds elapsed since midnight.', 'Single'],
  dateadd: ['DateAdd(interval, number, date)', 'Returns a Date with a specified time interval added (`"d"`, `"m"`, `"yyyy"`, `"h"`, `"n"`, `"s"`).', 'Date'],
  datediff: ['DateDiff(interval, date1, date2[, firstdayofweek[, firstweekofyear]])', 'Returns the number of time intervals between two dates (`"d"`, `"h"`, `"n"`, `"s"`, etc.).', 'Long', 'days = DateDiff("d", startDate, Now())'],
  datepart: ['DatePart(interval, date)', 'Returns the specified part of a given date (year, quarter, month, weekday, etc.).', 'Integer'],
  dateserial: ['DateSerial(year, month, day)', 'Constructs a Date value for the specified year, month, and day.', 'Date'],
  datevalue: ['DateValue(dateString)', 'Parses a date string into a Date subtype.', 'Date'],
  year: ['Year(date)', 'Returns the 4-digit year integer from a Date.', 'Integer'],
  month: ['Month(date)', 'Returns the month number (1–12) from a Date.', 'Integer'],
  day: ['Day(date)', 'Returns the day of the month (1–31) from a Date.', 'Integer'],
  hour: ['Hour(time)', 'Returns the hour (0–23) from a time value.', 'Integer'],
  minute: ['Minute(time)', 'Returns the minute (0–59) from a time value.', 'Integer'],
  second: ['Second(time)', 'Returns the second (0–59) from a time value.', 'Integer'],
  weekday: ['Weekday(date[, firstdayofweek])', 'Returns an integer representing the day of the week (1 = Sunday by default).', 'Integer'],
  formatdatetime: ['FormatDateTime(date[, namedFormat])', 'Formats a date/time using `vbGeneralDate`, `vbLongDate`, `vbShortDate`, `vbLongTime`, or `vbShortTime`.', 'String'],
  formatnumber: ['FormatNumber(expression[, numDigitsAfterDecimal])', 'Formats an expression as a locale-aware number string.', 'String'],
  formatpercent: ['FormatPercent(expression[, numDigitsAfterDecimal])', 'Formats an expression as a percentage string multiplied by 100 with trailing `%`.', 'String'],
  formatcurrency: ['FormatCurrency(expression[, numDigitsAfterDecimal])', 'Formats a numeric value using the system currency symbol.', 'String'],
  cstr: ['CStr(expression)', 'Converts an expression to subtype `String`.', 'String'],
  cint: ['CInt(expression)', 'Converts an expression to 16-bit `Integer` (-32,768 to 32,767) with banker rounding.', 'Integer'],
  clng: ['CLng(expression)', 'Converts an expression to 32-bit `Long`.', 'Long'],
  cdbl: ['CDbl(expression)', 'Converts an expression to double-precision floating-point `Double`.', 'Double'],
  csng: ['CSng(expression)', 'Converts an expression to single-precision `Single`.', 'Single'],
  cbool: ['CBool(expression)', 'Converts an expression to `Boolean`.', 'Boolean'],
  cbyte: ['CByte(expression)', 'Converts an expression to unsigned `Byte` (0–255).', 'Byte'],
  ccur: ['CCur(expression)', 'Converts an expression to fixed-point `Currency`.', 'Currency'],
  cdate: ['CDate(expression)', 'Converts a valid date/time expression to subtype `Date`.', 'Date'],
  hex: ['Hex(number)', 'Returns the hexadecimal string representation of a number.', 'String'],
  oct: ['Oct(number)', 'Returns the octal string representation of a number.', 'String'],
  int: ['Int(number)', 'Returns the integer portion of a number (rounds negative numbers down toward -∞).', 'Double'],
  fix: ['Fix(number)', 'Returns the integer portion of a number (truncates toward zero).', 'Double'],
  abs: ['Abs(number)', 'Returns the absolute value of a number.', 'Number'],
  round: ['Round(expression[, numdecimalplaces])', 'Rounds a number to the specified decimal places (banker rounding).', 'Double'],
  sqr: ['Sqr(number)', 'Returns the square root of a non-negative number.', 'Double'],
  sgn: ['Sgn(number)', 'Returns `-1`, `0`, or `1` indicating the sign of a number.', 'Integer'],
  rnd: ['Rnd([number])', 'Returns a pseudo-random floating-point number in `[0, 1)`. Call `Randomize` first.', 'Single'],
  isarray: ['IsArray(varname)', 'Returns `True` if the variable is an array.', 'Boolean'],
  isdate: ['IsDate(expression)', 'Returns `True` if the expression can be converted to a valid Date.', 'Boolean'],
  isempty: ['IsEmpty(expression)', 'Returns `True` if a variable has not been initialized.', 'Boolean'],
  isnull: ['IsNull(expression)', 'Returns `True` if an expression contains `Null` (required instead of `= Null`).', 'Boolean'],
  isnumeric: ['IsNumeric(expression)', 'Returns `True` if the entire expression can be evaluated as a number.', 'Boolean'],
  isobject: ['IsObject(expression)', 'Returns `True` if an expression references a valid Automation/COM object.', 'Boolean'],
  typename: ['TypeName(varname)', 'Returns the Variant subtype name string (`"String"`, `"Long"`, `"Nothing"`, `"FileSystemObject"`, etc.).', 'String'],
  vartype: ['VarType(varname)', 'Returns an integer constant (`vbString`, `vbLong`, `vbObject`, etc.) indicating the Variant subtype.', 'Integer'],
  array: ['Array(arglist)', 'Returns a zero-based Variant array populated with the given arguments.', 'Variant()'],
  lbound: ['LBound(arrayname[, dimension])', 'Returns the smallest available subscript for the array dimension (always `0` in VBScript).', 'Long'],
  ubound: ['UBound(arrayname[, dimension])', 'Returns the largest available subscript for the array dimension.', 'Long'],
  filter: ['Filter(inputStrings, value[, include[, compare]])', 'Returns a zero-based array containing a subset of strings matching (or excluding) `value`.', 'String()'],
  rgb: ['RGB(red, green, blue)', 'Returns a long integer representing an RGB color value.', 'Long']
}

const VBS_OBJECTS_AND_CONSTS: Record<string, [string, string, string]> = {
  wscript: ['object', 'WScript (Windows Script Host)', 'Root Windows Script Host object exposing `Echo`, `Quit`, `Sleep`, `Arguments`, `StdOut`, and `CreateObject`.'],
  'wscript.echo': ['method', 'WScript.Echo [arg1, arg2, ...]', 'Outputs text to the console (under `cscript.exe`) or displays a popup dialog (under `wscript.exe`).'],
  'wscript.quit': ['method', 'WScript.Quit [errorCode]', 'Terminates script execution immediately and returns `errorCode` as the process exit code.'],
  'wscript.sleep': ['method', 'WScript.Sleep milliseconds', 'Suspends script execution for the specified number of milliseconds.'],
  'wscript.arguments': ['property', 'WScript.Arguments', 'Collection of command-line arguments passed to the script (`.Count`, `.Item(i)`, `.Named`, `.Unnamed`).'],
  'wscript.scriptfullname': ['property', 'WScript.ScriptFullName: String', 'Full filesystem path of the currently executing script file.'],
  'wscript.scriptname': ['property', 'WScript.ScriptName: String', 'Filename of the currently executing script.'],
  'wscript.createobject': ['method', 'WScript.CreateObject(progId[, prefix])', 'Creates a COM object with optional event handler prefix wiring.'],
  'wscript.stdout': ['property', 'WScript.StdOut: TextStream', 'Standard output stream (available only under `cscript.exe`).'],
  'wscript.stderr': ['property', 'WScript.StdErr: TextStream', 'Standard error output stream (available only under `cscript.exe`).'],
  err: ['object', 'Err (VBScript Error Object)', 'Holds information about the most recent runtime error (`Err.Number`, `Err.Description`, `Err.Source`, `Err.Clear`, `Err.Raise`).'],
  'err.number': ['property', 'Err.Number: Long', 'Numeric code of the last runtime error (`0` means no error occurred).'],
  'err.description': ['property', 'Err.Description: String', 'Human-readable description of the last runtime error.'],
  'err.source': ['property', 'Err.Source: String', 'Name of the object or application that generated the last error.'],
  'err.clear': ['method', 'Err.Clear()', 'Resets all properties of the `Err` object back to zero/empty.'],
  'err.raise': ['method', 'Err.Raise number[, source][, description]', 'Generates a runtime error (use `vbObjectError + n` for custom application error codes).'],
  vbcrlf: ['const', 'vbCrLf = Chr(13) & Chr(10)', 'Carriage return + linefeed combination (`\\r\\n`).'],
  vbcr: ['const', 'vbCr = Chr(13)', 'Carriage return character (`\\r`).'],
  vblf: ['const', 'vbLf = Chr(10)', 'Linefeed character (`\\n`).'],
  vbnewline: ['const', 'vbNewLine', 'Platform-specific newline sequence (`\\r\\n` on Windows).'],
  vbtab: ['const', 'vbTab = Chr(9)', 'Horizontal tab character (`\\t`).'],
  vbnullstring: ['const', 'vbNullString = ""', 'Zero-length string pointer constant (for external API calls).'],
  vbokonly: ['const', 'vbOKOnly = 0', 'MsgBox flag: display OK button only.'],
  vbokcancel: ['const', 'vbOKCancel = 1', 'MsgBox flag: display OK and Cancel buttons.'],
  vbyesno: ['const', 'vbYesNo = 4', 'MsgBox flag: display Yes and No buttons.'],
  vbyesnocancel: ['const', 'vbYesNoCancel = 3', 'MsgBox flag: display Yes, No, and Cancel buttons.'],
  vbcritical: ['const', 'vbCritical = 16', 'MsgBox icon: Critical Error icon.'],
  vbquestion: ['const', 'vbQuestion = 32', 'MsgBox icon: Question Mark icon.'],
  vbexclamation: ['const', 'vbExclamation = 48', 'MsgBox icon: Warning / Exclamation icon.'],
  vbinformation: ['const', 'vbInformation = 64', 'MsgBox icon: Information icon.'],
  vbok: ['const', 'vbOK = 1', 'MsgBox return value: OK button clicked.'],
  vbcancel: ['const', 'vbCancel = 2', 'MsgBox return value: Cancel button clicked.'],
  vbyes: ['const', 'vbYes = 6', 'MsgBox return value: Yes button clicked.'],
  vbno: ['const', 'vbNo = 7', 'MsgBox return value: No button clicked.'],
  vbbinarycompare: ['const', 'vbBinaryCompare = 0', 'Perform case-sensitive binary string comparison.'],
  vbtextcompare: ['const', 'vbTextCompare = 1', 'Perform case-insensitive textual string comparison.'],
  vbobjecterror: ['const', 'vbObjectError = -2147221504', 'Base offset for custom error numbers passed to `Err.Raise`.']
}

// ── 4. Bash / Shell Catalog ──────────────────────────────────────────────────

const SHELL_SPECIAL_PARAMS: Record<string, [string, string]> = {
  '$?': ['int', 'Exit status of the most recently executed foreground command (`0` = success, non-zero = failure).'],
  '$@': ['string[]', 'All positional parameters starting from `$1`. Always double-quote as `"$@"` to preserve spaces in arguments.'],
  '$*': ['string', 'All positional parameters joined into a single string using the first character of `$IFS`.'],
  '$#': ['int', 'Total count of positional arguments passed to the current script or function.'],
  '$$': ['int', 'Process ID (PID) of the current shell process (not updated inside subshells).'],
  '$!': ['int', 'Process ID (PID) of the most recently started background job (`cmd &`).'],
  '$-': ['string', 'Current single-letter option flags active in the shell (e.g. `himBHs`, `e`, `u`).'],
  '$0': ['string', 'Name or path of the shell or running script.'],
  $ifs: ['string', 'Internal Field Separator used for word splitting and `read` (defaults to space, tab, newline).'],
  $pipestatus: ['int[]', 'Bash array containing the exit codes of every command in the most recently executed pipeline.'],
  $lineno: ['int', 'Current line number inside the running script or function.'],
  $random: ['int', 'Returns a pseudo-random integer between 0 and 32767 each time it is read.'],
  $seconds: ['int', 'Number of seconds elapsed since the shell started (or since `SECONDS` was assigned).'],
  $bash_source: ['string[]', 'Array of source script file paths for the active call stack (`${BASH_SOURCE[0]}` is the current script).'],
  $funcname: ['string[]', 'Array of function names currently on the execution call stack.'],
  $pwd: ['string', 'Current working directory path.'],
  $oldpwd: ['string', 'Previous working directory set by the last `cd` command.']
}

const SHELL_BUILTINS: Record<string, [string, string, string?]> = {
  set: ['set [-e] [-u] [-x] [-o pipefail] [-- args...]', 'Configures shell execution options or sets positional parameters.', 'set -euo pipefail'],
  shopt: ['shopt [-s | -u] optname...', 'Sets (`-s`) or unsets (`-u`) Bash-specific shell behavior options (`nullglob`, `globstar`, `extglob`).'],
  local: ['local [opt] name[=value]', 'Declares a variable scoped to the enclosing shell function. Assign `$(...)` on a separate line (SC2155).'],
  export: ['export [-f] name[=value]', 'Marks variables (or functions with `-f`) for export to child process environments.'],
  readonly: ['readonly [-f] name[=value]', 'Marks variables or functions as immutable constants.'],
  declare: ['declare [-a | -A | -i | -r | -x | -l | -u] name[=value]', 'Declares variables with type/scope attributes (`-a` array, `-A` associative array, `-i` integer, `-r` readonly).'],
  typeset: ['typeset [opts] name[=value]', 'Alias of `declare` (portable across Bash/Zsh/Ksh).'],
  unset: ['unset [-v | -f] name...', 'Removes shell variables (`-v`) or function definitions (`-f`).'],
  trap: ['trap "handler" SIGNAL...', 'Registers a command to execute when the shell receives signals or exits (`EXIT`, `ERR`, `INT`, `TERM`).', 'trap \'rm -rf "$tmp"\' EXIT'],
  printf: ['printf format [arguments...]', 'Formats and prints arguments safely (more predictable and portable than `echo`).', 'printf "%s: %d\\n" "$name" "$count"'],
  echo: ['echo [-n] [-e] [string...]', 'Writes arguments to stdout. For arbitrary variables or escape sequences, prefer `printf`.'],
  read: ['read [-r] [-p prompt] [-a array] [name...]', 'Reads a line from stdin into variable(s). Always pass `-r` to prevent backslash mangling.', 'IFS= read -r line'],
  shift: ['shift [n]', 'Shifts positional parameters `$1`, `$2`, ... left by `n` (default `1`).'],
  eval: ['eval [arg...]', 'Concatenates arguments and executes the resulting string as shell code. Avoid with untrusted input.'],
  exec: ['exec [command [args...]]', 'Replaces the current shell process with `command`, or modifies file descriptors when no command is given.'],
  source: ['source filename [arguments]', 'Reads and executes commands from `filename` in the current shell environment (equivalent to `.`).'],
  cd: ['cd [-L | -P] [dir]', 'Changes the current working directory. Pair with `|| exit 1` or `|| return 1` in scripts (SC2164).'],
  pushd: ['pushd [dir]', 'Pushes the current directory onto the directory stack and changes to `dir`.'],
  popd: ['popd', 'Removes the top directory from the stack and changes to it.'],
  pwd: ['pwd [-L | -P]', 'Prints the current working directory (`-P` resolves symlinks).'],
  exit: ['exit [n]', 'Exits the shell with status code `n` (defaults to `$?`).'],
  return: ['return [n]', 'Returns from a shell function or sourced script with status code `n`.'],
  test: ['test expr  |  [ expr ]', 'Evaluates conditional expressions (file checks, string checks, integer comparisons) and sets `$?`.'],
  alias: ['alias name="value"', 'Defines or displays command aliases in interactive shells.'],
  command: ['command [-v] name [args...]', 'Runs an executable bypassing shell functions/aliases (`command -v git` checks if a tool is installed).'],
  type: ['type [-a | -t] name...', 'Describes how each name would be interpreted (builtin, function, alias, keyword, or file).'],
  umask: ['umask [mode]', 'Displays or sets the file creation permission mask (e.g. `umask 027`).'],
  ulimit: ['ulimit [-n | -u | -c ...] [limit]', 'Gets or sets OS resource limits for the shell and child processes.'],
  wait: ['wait [pid | %job]...', 'Waits for background job(s) to finish and returns their exit status.'],
  kill: ['kill [-s SIGNAL | -9] pid...', 'Sends a signal to process(es) or background jobs.'],
  getopts: ['getopts optstring name [arg...]', 'Parses short POSIX command-line flags in a `while` loop.'],
  mapfile: ['mapfile -t array', 'Reads lines from stdin into an indexed Bash array (`-t` strips trailing newlines).'],
  readarray: ['readarray -t array', 'Synonym for `mapfile`. Reads lines from stdin into a Bash array.']
}

const POSIX_CLI_TOOLS: Record<string, StdlibEntry> = {
  awk: {
    chip: 'cli', kind: 'function', origin: 'POSIX / GNU Text Processing',
    sig: "awk [-F fs] 'pattern { action }' [file...]",
    doc: 'Pattern-scanning and structured column text-processing language. Splits each input line into `$1`, `$2`, ..., `$NF` (`$0` is the full line).',
    params: [
      { name: '-F fs', type: 'string', doc: 'Field separator regex (e.g. `-F,` or `-F:`)' },
      { name: '-v var=val', type: 'assign', doc: 'Pass a shell variable safely into Awk' }
    ],
    example: "awk -F, 'NR > 1 { sum += $3 } END { print sum }' sales.csv",
    docsUrl: 'https://www.gnu.org/software/gawk/manual/gawk.html'
  },
  sed: {
    chip: 'cli', kind: 'function', origin: 'POSIX Stream Editor',
    sig: "sed [-E] [-n] [-i[suffix]] 's/pattern/replacement/flags' [file...]",
    doc: 'Non-interactive stream editor for filtering and transforming text line-by-line.',
    params: [
      { name: '-E / -r', type: 'flag', doc: 'Use Extended Regular Expressions (ERE)' },
      { name: '-n', type: 'flag', doc: 'Suppress automatic printing (print only lines with `p`)' },
      { name: '-i', type: 'flag', doc: 'Edit files in-place (macOS BSD sed requires `-i ""`)' }
    ],
    example: "sed -E 's/version = \"[^\"]+\"/version = \"2.0.0\"/' Cargo.toml",
    docsUrl: 'https://www.gnu.org/software/sed/manual/sed.html'
  },
  grep: {
    chip: 'cli', kind: 'function', origin: 'POSIX Pattern Search',
    sig: 'grep [-E|-F|-P] [-i] [-n] [-r] [-v] [-c] pattern [file...]',
    doc: 'Searches input or files for lines matching a regular expression or fixed string. Exits `0` if matched, `1` if none, `2` on error.',
    params: [
      { name: '-E', type: 'flag', doc: 'Extended regex (ERE); `-F` for fixed literal string' },
      { name: '-i / -n', type: 'flag', doc: 'Case-insensitive match / show 1-based line numbers' },
      { name: '-r / -v', type: 'flag', doc: 'Recursive directory search / invert match' }
    ],
    example: 'grep -rnE "TODO|FIXME" src/',
    docsUrl: 'https://www.gnu.org/software/grep/manual/grep.html'
  },
  find: {
    chip: 'cli', kind: 'function', origin: 'POSIX File Search',
    sig: 'find [path...] [-name glob] [-type f|d|l] [-maxdepth n] [-exec cmd {} + | -print0]',
    doc: 'Recursively walks directory trees matching files by name, type, size, or timestamp.',
    params: [
      { name: '-type f|d|l', type: 'filter', doc: 'Filter regular files (`f`), directories (`d`), or symlinks (`l`)' },
      { name: '-name / -iname', type: 'glob', doc: 'Match filename glob pattern (quoted to prevent premature shell expansion)' },
      { name: '-print0', type: 'action', doc: 'NUL-delimited output for safe pairing with `xargs -0`' }
    ],
    example: 'find ./logs -type f -name "*.log" -mtime +7 -print0 | xargs -0 rm -f',
    docsUrl: 'https://www.gnu.org/software/findutils/manual/html_mono/find.html'
  },
  xargs: {
    chip: 'cli', kind: 'function', origin: 'POSIX Argument Builder',
    sig: 'xargs [-0] [-n max-args] [-P max-procs] [-I replace] [command [initial-args]]',
    doc: 'Builds and executes command lines from standard input, optionally in parallel with `-P`.',
    params: [
      { name: '-0', type: 'flag', doc: 'Split input on NUL bytes instead of whitespace (safe for spaces)' },
      { name: '-P n', type: 'int', doc: 'Run up to `n` commands in parallel (`-P 0` uses all available)' },
      { name: '-I {}', type: 'str', doc: 'Replace `{}` in command args once per input item' }
    ],
    example: 'find src -name "*.ts" -print0 | xargs -0 -P 4 wc -l'
  },
  curl: {
    chip: 'cli', kind: 'function', origin: 'HTTP / Transfer CLI',
    sig: 'curl [-sSfL] [-X METHOD] [-H "Header: Val"] [-d data] [-o file] URL',
    doc: 'Transfers data over HTTP, HTTPS, FTP, SFTP, and more. Use `-fsSL` in scripts for silent, fail-on-HTTP-error, redirect-following requests.',
    params: [
      { name: '-f / --fail', type: 'flag', doc: 'Exit non-zero on HTTP 4xx/5xx error responses' },
      { name: '-sS', type: 'flag', doc: 'Silent progress bar while still showing error messages' },
      { name: '-L', type: 'flag', doc: 'Follow HTTP 3xx redirects' },
      { name: '-H / -d', type: 'str', doc: 'Add request header / send POST body payload' }
    ],
    example: 'curl -fsSL -H "Accept: application/json" https://api.github.com/zen',
    docsUrl: 'https://curl.se/docs/manpage.html'
  },
  tar: {
    chip: 'cli', kind: 'function', origin: 'POSIX Archive Utility',
    sig: 'tar [-c|-x|-t] [-z|-j|-J|--zstd] [-v] [-f archive] [-C dir] [files...]',
    doc: 'Creates (`-c`), extracts (`-x`), or lists (`-t`) tape/compressed archives (`.tar.gz`, `.tar.xz`, `.tar.zst`).',
    params: [
      { name: '-c / -x / -t', type: 'mode', doc: 'Create, extract, or list archive contents' },
      { name: '-z / -J', type: 'compress', doc: 'Filter through gzip (`.tar.gz`) or xz (`.tar.xz`)' },
      { name: '-C dir', type: 'path', doc: 'Change to directory `dir` before archiving or extracting' }
    ],
    example: 'tar -czf release.tar.gz -C dist .'
  },
  git: {
    chip: 'cli', kind: 'function', origin: 'Distributed VCS',
    sig: 'git [status | diff | add | commit | switch | rebase | log | stash | worktree] ...',
    doc: 'Distributed version control system. Common script flags: `git rev-parse --show-toplevel`, `git status --porcelain=v2`, `git diff --cached`.',
    example: 'git log --oneline --graph --decorate -n 15',
    docsUrl: 'https://git-scm.com/docs'
  },
  jq: {
    chip: 'cli', kind: 'function', origin: 'JSON Stream Processor',
    sig: "jq [-r] [-c] [-e] [--arg k v] 'filter' [file...]",
    doc: 'Lightweight command-line JSON processor for querying, filtering, and transforming JSON streams.',
    params: [
      { name: '-r', type: 'flag', doc: 'Raw string output (strips JSON quotes around strings)' },
      { name: '-c', type: 'flag', doc: 'Compact single-line JSON output (JSONL/NDJSON)' },
      { name: '-e', type: 'flag', doc: 'Set exit status based on output (`false`/`null` -> exit 1)' }
    ],
    example: "curl -s https://api.example.com/items | jq -r '.items[] | select(.active) | .name'",
    docsUrl: 'https://jqlang.github.io/jq/manual/'
  },
  rsync: {
    chip: 'cli', kind: 'function', origin: 'Incremental File Sync',
    sig: 'rsync [-avz] [--delete] [--dry-run] src/ dst/',
    doc: 'Incremental file transfer utility synchronizing local or SSH remote directories. A trailing slash on `src/` copies directory contents; omitting it copies the directory itself.',
    example: 'rsync -avz --delete --exclude node_modules ./dist/ server:/var/www/app/'
  },
  chmod: {
    chip: 'cli', kind: 'function', origin: 'POSIX Permissions',
    sig: 'chmod [-R] mode file...',
    doc: 'Changes file access permissions using symbolic (`+x`, `u+rw,go-w`) or octal (`0755`, `0600`) modes.',
    example: 'chmod +x scripts/deploy.sh && chmod 600 ~/.ssh/id_ed25519'
  },
  docker: {
    chip: 'cli', kind: 'function', origin: 'Container Runtime CLI',
    sig: 'docker [build | run | compose | ps | logs | exec] ...',
    doc: 'Builds, runs, and manages OCI containers and images.',
    example: 'docker build --platform linux/amd64 -t myapp:latest .'
  },
  mktemp: {
    chip: 'cli', kind: 'function', origin: 'POSIX Temp File Creator',
    sig: 'mktemp [-d] [template.XXXXXX]',
    doc: 'Safely creates a unique temporary file (or directory with `-d`) with `0600`/`0700` permissions. Pair with `trap` for cleanup.',
    example: 'tmp=$(mktemp -d); trap \'rm -rf "$tmp"\' EXIT'
  },
  sort: {
    chip: 'cli', kind: 'function', origin: 'POSIX Line Sorter',
    sig: 'sort [-n|-V|-h] [-r] [-u] [-k field] [-t delim] [file...]',
    doc: 'Sorts lines of text (`-n` numeric, `-V` version sort, `-h` human sizes, `-u` unique, `-r` reverse).',
    example: 'du -sh * | sort -hr | head -n 10'
  },
  uniq: {
    chip: 'cli', kind: 'function', origin: 'POSIX Duplicate Filter',
    sig: 'uniq [-c] [-d] [-u] [-i] [input]',
    doc: 'Filters or counts (`-c`) adjacent duplicate lines. Almost always preceded by `sort`.',
    example: 'sort access.log | uniq -c | sort -nr | head -20'
  },
  wc: {
    chip: 'cli', kind: 'function', origin: 'POSIX Word/Line Count',
    sig: 'wc [-l] [-w] [-c] [-m] [file...]',
    doc: 'Prints newline (`-l`), word (`-w`), byte (`-c`), or character (`-m`) counts for each input file.'
  },
  cut: {
    chip: 'cli', kind: 'function', origin: 'POSIX Column Extractor',
    sig: 'cut -d delim -f fields [file...]',
    doc: 'Extracts sections from each line by delimiter (`-d`) and 1-based field list (`-f 1,3`).',
    example: 'cut -d: -f1,7 /etc/passwd'
  },
  tr: {
    chip: 'cli', kind: 'function', origin: 'POSIX Character Translator',
    sig: "tr [-d] [-s] 'set1' ['set2']",
    doc: 'Translates, squeezes (`-s`), or deletes (`-d`) characters from stdin.',
    example: "tr -d '\\r' < windows.txt > unix.txt"
  },
  tee: {
    chip: 'cli', kind: 'function', origin: 'POSIX Stream Splitter',
    sig: 'tee [-a] [file...]',
    doc: 'Reads stdin and writes simultaneously to stdout and one or more files (`-a` appends instead of overwriting).',
    example: 'npm test 2>&1 | tee test-run.log'
  }
}

const SHELL_TEST_FLAGS: Record<string, string> = {
  '-e': 'True if file or directory exists (follows symlinks).',
  '-f': 'True if path exists and is a regular file.',
  '-d': 'True if path exists and is a directory.',
  '-L': 'True if path exists and is a symbolic link.',
  '-h': 'True if path exists and is a symbolic link (alias of `-L`).',
  '-r': 'True if file exists and is readable by current user.',
  '-w': 'True if file exists and is writable by current user.',
  '-x': 'True if file exists and is executable (or searchable directory).',
  '-s': 'True if file exists and has a size greater than zero bytes.',
  '-z': 'True if string length is zero (empty string).',
  '-n': 'True if string length is non-zero (non-empty string).',
  '-eq': 'True if integer 1 equals integer 2.',
  '-ne': 'True if integer 1 does not equal integer 2.',
  '-lt': 'True if integer 1 is less than integer 2.',
  '-le': 'True if integer 1 is less than or equal to integer 2.',
  '-gt': 'True if integer 1 is greater than integer 2.',
  '-ge': 'True if integer 1 is greater than or equal to integer 2.',
  '-nt': 'True if file 1 is newer (modification time) than file 2.',
  '-ot': 'True if file 1 is older (modification time) than file 2.',
  '-ef': 'True if file 1 and file 2 refer to the same device and inode.',
  '-v': 'True if shell variable name is set (Bash 4.2+).',
  '-t': 'True if file descriptor (e.g. `1` stdout) is open and connected to a terminal.'
}

function decodeShellExpansion(raw: string): BuiltinHoverInfo | null {
  const m = /^\$\{(.+)\}$/.exec(raw.trim())
  if (!m) return null
  const inner = m[1]
  let summary = ''
  let kind = 'Parameter Expansion'

  if (inner.startsWith('#')) {
    const v = inner.slice(1)
    summary = v.endsWith('[@]') || v.endsWith('[*]')
      ? `Returns the number of elements in array \`${v.slice(0, -3)}\`.`
      : `Returns the character length of \`$${v}\`.`
  } else if (inner.startsWith('!')) {
    summary = `Indirect expansion: expands the variable whose name is stored in \`$${inner.slice(1)}\`.`
  } else {
    const opM = /^([A-Za-z_]\w*(?:\[[@*0-9]+\])?)(:-|:=|:\?|:\+|-|=|\?|\+|##|#|%%|%|\/\/|\/|\^\^|\^|,,|,|:)(.*)$/.exec(inner)
    if (!opM) {
      summary = `Explicitly delimited variable expansion of \`$${inner}\`.`
    } else {
      const [, v, op, arg] = opM
      switch (op) {
        case ':-':
          summary = `Expands to \`$${v}\` if set and non-empty; otherwise uses default \`${arg}\`.`
          break
        case '-':
          summary = `Expands to \`$${v}\` if set (even if empty); otherwise uses default \`${arg}\`.`
          break
        case ':=':
          summary = `If \`$${v}\` is unset or empty, assigns \`${arg}\` to \`${v}\` and expands to it.`
          break
        case '=':
          summary = `If \`$${v}\` is unset, assigns \`${arg}\` to \`${v}\` and expands to it.`
          break
        case ':?':
          summary = `If \`$${v}\` is unset or empty, prints \`${arg || 'parameter null or not set'}\` to stderr and exits with an error.`
          break
        case '?':
          summary = `If \`$${v}\` is unset, prints \`${arg || 'parameter not set'}\` to stderr and exits.`
          break
        case ':+':
          summary = `Expands to alternate value \`${arg}\` if \`$${v}\` is set and non-empty; otherwise empty.`
          break
        case '+':
          summary = `Expands to alternate value \`${arg}\` if \`$${v}\` is set; otherwise empty.`
          break
        case '#':
          summary = `Removes the shortest matching prefix pattern \`${arg}\` from \`$${v}\`.`
          break
        case '##':
          summary = `Removes the longest matching prefix pattern \`${arg}\` from \`$${v}\`.`
          break
        case '%':
          summary = `Removes the shortest matching suffix pattern \`${arg}\` from \`$${v}\`.`
          break
        case '%%':
          summary = `Removes the longest matching suffix pattern \`${arg}\` from \`$${v}\`.`
          break
        case '/':
          summary = `Replaces the first match of \`${arg}\` in \`$${v}\`.`
          break
        case '//':
          summary = `Replaces all matches of \`${arg}\` in \`$${v}\`.`
          break
        case '^^':
          summary = `Converts all characters of \`$${v}\` to uppercase (Bash 4+).`
          break
        case '^':
          summary = `Converts the first character of \`$${v}\` to uppercase (Bash 4+).`
          break
        case ',,':
          summary = `Converts all characters of \`$${v}\` to lowercase (Bash 4+).`
          break
        case ',':
          summary = `Converts the first character of \`$${v}\` to lowercase (Bash 4+).`
          break
        case ':':
          summary = `Substring slice of \`$${v}\` using offset/length \`${arg}\`.`
          break
        default:
          kind = 'Parameter Expansion'
          summary = `Shell parameter expansion on \`$${v}\`.`
      }
    }
  }

  return {
    name: raw,
    cardType: 'variable',
    kindChip: 'expansion',
    symbolKind: 'variable',
    originLabel: `Shell ${kind}`,
    signature: raw,
    typeBadge: 'string',
    docSummary: summary,
    isBuiltin: true
  }
}

// ── 5. General Language Keywords (Tailored Per Language!) ────────────────────

type LangFamily =
  | 'jsts'
  | 'python'
  | 'rust'
  | 'go'
  | 'cfamily'
  | 'sql'
  | 'vbscript'
  | 'powershell'
  | 'shell'
  | 'bat'
  | 'css'
  | 'dockerfile'
  | 'yaml'
  | 'toml'
  | 'ini'
  | 'generic'

function toLangFamily(langId: string): LangFamily {
  const l = langId.toLowerCase()
  if (l === 'typescript' || l === 'typescriptreact' || l === 'javascript' || l === 'javascriptreact' || l === 'ts' || l === 'js') return 'jsts'
  if (l === 'python' || l === 'py') return 'python'
  if (l === 'rust' || l === 'rs') return 'rust'
  if (l === 'go' || l === 'golang') return 'go'
  if (l === 'c' || l === 'cpp' || l === 'c++' || l === 'java' || l === 'csharp') return 'cfamily'
  if (l === 'sql') return 'sql'
  if (l === 'vbscript' || l === 'wsf') return 'vbscript'
  if (l === 'powershell' || l === 'ps1' || l === 'pwsh') return 'powershell'
  if (l === 'shellscript' || l === 'bash' || l === 'sh' || l === 'zsh') return 'shell'
  if (l === 'bat' || l === 'batch' || l === 'cmd') return 'bat'
  if (l === 'css' || l === 'scss' || l === 'less') return 'css'
  if (l === 'dockerfile' || l === 'docker') return 'dockerfile'
  if (l === 'yaml' || l === 'yml') return 'yaml'
  if (l === 'toml') return 'toml'
  if (l === 'ini' || l === 'cfg' || l === 'conf' || l === 'dotenv' || l === 'properties') return 'ini'
  return 'generic'
}

const LANG_DISPLAY: Record<LangFamily, string> = {
  jsts: 'JavaScript / TypeScript',
  python: 'Python',
  rust: 'Rust',
  go: 'Go',
  cfamily: 'C / C++ / Java / C#',
  sql: 'SQL',
  vbscript: 'VBScript',
  powershell: 'PowerShell',
  shell: 'Shell',
  bat: 'Batch / CMD',
  css: 'CSS',
  dockerfile: 'Dockerfile',
  yaml: 'YAML / GitHub Actions',
  toml: 'TOML',
  ini: 'INI / Config',
  generic: 'Language'
}

// Per-language keyword overrides for keywords whose meaning differs across languages!
const LANG_KEYWORD_OVERRIDES: Partial<Record<LangFamily, Record<string, [string, string, string?]>>> = {
  python: {
    with: ['with expr as var:', 'Context manager statement that guarantees `__enter__` setup and `__exit__` cleanup (e.g. closing files or locks).', 'with open("data.txt") as f:\n    text = f.read()'],
    in: ['x in container  |  for x in iterable:', 'Tests membership (`__contains__`) or iterates over elements of an iterable in `for` loops and comprehensions.'],
    is: ['a is b  |  a is not None', 'Tests object identity (same memory object). Always use `is None` / `is not None` instead of `== None`.'],
    match: ['match subject:\n    case pattern:', 'Structural pattern matching statement (Python 3.10+) matching values, sequences, mappings, and class attributes.'],
    lambda: ['lambda args: expression', 'Creates an anonymous single-expression function object.', 'sorted(users, key=lambda u: u.name)'],
    yield: ['yield value  |  yield from iterable', 'Pauses a generator function and produces a value lazily to its caller, preserving local execution state.'],
    def: ['def name(params) -> ReturnType:', 'Defines a function or class method. Prefix with `async def` to define a coroutine.'],
    elif: ['elif condition:', 'Short for "else if"; checks an additional branch in an `if` chain.'],
    except: ['except ExceptionType as err:', 'Catches and handles matching exceptions raised inside the preceding `try` block.'],
    raise: ['raise ExceptionType("message")', 'Raises an exception (or re-raises the active exception when called with no argument inside `except`).'],
    pass: ['pass', 'No-op placeholder statement required where Python syntax expects an indented block.'],
    global: ['global name', 'Binds `name` inside a function to the module-level global variable instead of creating a new local.'],
    nonlocal: ['nonlocal name', 'Binds `name` inside a nested function to a variable in the nearest enclosing non-global scope.'],
    self: ['self', 'Conventional first parameter of an instance method referring to the current class instance.'],
    None: ['None: NoneType', 'Python singleton representing the absence of a value (always test with `is None`).'],
    True: ['True: bool', 'Boolean true literal (subtype of `int` with value `1`).'],
    False: ['False: bool', 'Boolean false literal (subtype of `int` with value `0`).'],
    async: ['async def | async with | async for', 'Declares an asynchronous coroutine function, async context manager, or async iterator loop.'],
    await: ['await awaitable', 'Suspends the current coroutine until the awaited Task/Future/coroutine completes.']
  },
  rust: {
    match: ['match value { Pattern => expr, ... }', 'Exhaustive pattern-matching expression; the compiler guarantees every possible variant/value is handled.', 'match result {\n    Ok(v) => v,\n    Err(e) => return Err(e),\n}'],
    unsafe: ['unsafe { ... } | unsafe fn | unsafe trait', 'Enables the 5 Rust unsafe superpowers (dereferencing raw pointers, calling unsafe/FFI functions, mutable statics, unsafe traits, union fields).'],
    trait: ['trait Name { fn method(&self); }', 'Defines shared behavior (interface) that types can implement, enabling static and dynamic dispatch.'],
    impl: ['impl Type { ... } | impl Trait for Type { ... }', 'Defines inherent methods or trait implementations for a struct, enum, or type.'],
    mut: ['let mut x = ... | &mut T', 'Marks a binding, reference, or pointer as mutable. Bindings in Rust are immutable by default.'],
    pub: ['pub | pub(crate) | pub(super)', 'Makes a module item, struct field, or method visible outside its defining module.'],
    move: ['move |args| { ... }', 'Forces a closure or async block to take ownership of captured environment variables by value.'],
    let: ['let [mut] pattern[: Type] = expr;', 'Introduces an immutable (or `let mut` mutable) pattern-matched local binding with type inference.'],
    const: ['const NAME: Type = expr;', 'Compile-time constant value inlined wherever used (must have an explicit type annotation).'],
    static: ['static [mut] NAME: Type = expr;', 'Global variable with a fixed memory address and `\'static` lifetime across the entire program.'],
    in: ['for item in iterable { ... }', 'Iterates over elements yielded by an `IntoIterator` in a `for` loop.'],
    fn: ['fn name(param: Type) -> ReturnType { ... }', 'Declares a function, method, or function pointer type.'],
    struct: ['struct Name { field: Type }', 'Defines a composite product type (named-field struct, tuple struct, or unit struct).'],
    enum: ['enum Name { Variant1, Variant2(T) }', 'Defines an algebraic sum type (tagged union) whose variants may hold associated data.'],
    mod: ['mod name; | mod name { ... }', 'Declares a module (inline or loaded from `name.rs` / `name/mod.rs`).'],
    use: ['use path::to::Item;', 'Brings paths, traits, or items into local scope.'],
    where: ['where T: Trait + Send', 'Adds complex generic trait bounds cleanly after a function, struct, or impl signature.'],
    dyn: ['dyn Trait', 'Indicates a dynamically dispatched trait object (usually behind a pointer like `&dyn Trait` or `Box<dyn Trait>`).'],
    ref: ['let ref x = val', 'Binds by reference instead of moving ownership during pattern matching.'],
    loop: ['loop { ... break value; }', 'Unconditional loop that can return a value via `break expr;`.'],
    crate: ['crate::path', 'Refers to the root module of the current Rust crate.'],
    self: ['self | &self | &mut self', 'Method receiver representing the current instance (by value, shared borrow, or mutable borrow).'],
    async: ['async fn | async { ... }', 'Transforms a function or block into a state machine returning `impl Future<Output = T>`.'],
    await: ['future.await', 'Postfix operator that suspends the current async function until the `Future` resolves.']
  },
  go: {
    defer: ['defer fn(args...)', 'Schedules a function call to execute in LIFO order when the surrounding function returns (ideal for closing files/locks).', 'defer file.Close()'],
    go: ['go fn(args...)', 'Spawns a lightweight concurrent goroutine executing `fn` asynchronously on the Go scheduler.'],
    chan: ['chan T | chan<- T | <-chan T', 'Typed communication conduit for safely passing values and synchronizing between goroutines.'],
    select: ['select { case v := <-ch: ... default: ... }', 'Multiplexes across multiple channel send/receive operations, blocking until one is ready (or running `default`).'],
    func: ['func (r Recv) Name(params) (results) { ... }', 'Declares a function, method with receiver, or function literal.'],
    interface: ['type Name interface { Method() error }', 'Implicitly satisfied method set (or type constraint in Go 1.18+ generics).'],
    struct: ['type Name struct { Field Type }', 'Defines a value-type composite record with named fields and optional struct tags.'],
    range: ['for idx, val := range collection { ... }', 'Iterates over slices, arrays, maps, strings (runes), channels, or integer ranges (Go 1.22+).'],
    package: ['package name', 'Declares the package namespace to which this Go source file belongs (`package main` defines an executable).'],
    fallthrough: ['fallthrough', 'Explicitly transfers control to the next `case` body in a Go `switch` statement (Go cases do not fall through by default).']
  },
  jsts: {
    const: ['const name = value', 'Declares a block-scoped binding that cannot be reassigned (note: properties of referenced objects remain mutable unless frozen or `readonly`).'],
    let: ['let name = value', 'Declares a block-scoped mutable variable (avoids `var` hoisting pitfalls).'],
    var: ['var name = value', 'Legacy function-scoped variable declaration hoisted to the top of its enclosing function. Prefer `const` or `let`.'],
    interface: ['interface Name { prop: Type }', 'TypeScript structural contract describing object shapes and class implementations; supports declaration merging.'],
    type: ['type Alias = ...', 'TypeScript type alias supporting unions, intersections, mapped types, conditional types, and primitives.'],
    keyof: ['keyof T', 'TypeScript index type query producing the union of known public property keys of `T`.', 'type Keys = keyof User'],
    typeof: ['typeof expr', 'In JS runtime: returns type tag string (`"string"`, `"object"`, etc.). In TS type position: captures the static type of a value.'],
    infer: ['T extends Promise<infer U> ? U : T', 'Introduces an inferred type variable inside the `extends` clause of a TypeScript conditional type.'],
    async: ['async function name() { ... }', 'Marks a function as asynchronous; it always returns a `Promise` and enables `await` inside its body.'],
    await: ['await promise', 'Suspends execution inside an `async` function (or ES module top level) until the Promise settles.'],
    in: ['"prop" in obj  |  for (const k in obj)', 'Tests whether a property exists on an object (including its prototype chain), or iterates enumerable keys.'],
    of: ['for (const item of iterable)', 'Iterates over values produced by an iterable (`Array`, `Set`, `Map`, `string`, generators).'],
    default: ['export default expr  |  default:', 'Marks the primary default module export, or the fallback branch of a `switch` statement.'],
    null: ['null', 'Intentional absence of any object value (note: `typeof null === "object"` in JS).'],
    undefined: ['undefined', 'Primitive value automatically assigned to uninitialized variables, missing parameters, and void returns.'],
    readonly: ['readonly prop: T', 'TypeScript modifier preventing reassignment of a property or array element at compile time.'],
    declare: ['declare const / function / module ...', 'TypeScript ambient declaration describing types provided externally without emitting runtime JavaScript.']
  },
  vbscript: {
    option: ['Option Explicit', 'Requires all variables in the script to be explicitly declared with `Dim`, `ReDim`, `Public`, or `Private`.'],
    explicit: ['Option Explicit', 'Enforces explicit variable declaration so typos fail at runtime instead of silently creating empty Variants.'],
    dim: ['Dim var1, arr(10), dynArr()', 'Declares local or script-level Variant variables and fixed/dynamic arrays.'],
    redim: ['ReDim [Preserve] arr(newUpperBound)', 'Resizes a dynamic array (`Dim arr()`). Pass `Preserve` to keep existing elements when resizing the last dimension.'],
    set: ['Set objVar = CreateObject(...) | Set objVar = Nothing', 'Required keyword for assigning an Object reference (COM object, Class instance, or `Nothing`).'],
    call: ['Call MySub(arg1, arg2)', 'Invokes a Sub or Function with parentheses while discarding any return value.'],
    with: ['With obj ... .Prop = val ... End With', 'Executes multiple property/method accesses against a single object without repeating the object expression.'],
    is: ['If obj Is Nothing Then', 'Tests object reference identity (required for comparing against `Nothing`).'],
    nothing: ['Nothing', 'Disassociates an object variable from any actual object (`Set obj = Nothing` releases the COM reference).'],
    null: ['Null', 'Indicates a Variant intentionally contains no valid data (test with `IsNull(x)`, never `x = Null`).'],
    empty: ['Empty', 'Default uninitialized Variant value (evaluates to `0` numerically or `""` as a string; test with `IsEmpty(x)`).'],
    byval: ['ByVal param', 'Passes an argument by value (a copy) so changes inside the Sub/Function do not affect the caller.'],
    byref: ['ByRef param', 'Passes an argument by reference (VBScript default) so modifications inside the procedure mutate the caller variable.'],
    execute: ['Execute statementString', 'Dynamically executes VBScript statement(s) in the current scope.'],
    executeglobal: ['ExecuteGlobal statementString', 'Dynamically executes VBScript statement(s) in the global script namespace.'],
    eval: ['Eval(expressionString)', 'Dynamically evaluates a VBScript expression and returns its value.']
  },
  sql: {
    select: ['SELECT [DISTINCT] columns FROM table', 'Retrieves rows and computed expressions from one or more tables or views.'],
    from: ['FROM table [AS alias]', 'Specifies the source table(s), view(s), or subqueries for a `SELECT` or `DELETE` statement.'],
    where: ['WHERE predicate', 'Filters rows before grouping or output based on a boolean condition.'],
    join: ['[INNER | LEFT | RIGHT | FULL] JOIN table ON condition', 'Combines rows from two tables based on a related column condition.'],
    with: ['WITH cte_name AS (SELECT ...) SELECT ...', 'Defines a Common Table Expression (CTE) temporary named result set for the query.'],
    default: ['DEFAULT value', 'Specifies a fallback column value when an `INSERT` omits the column.'],
    group: ['GROUP BY columns', 'Groups rows sharing the same values into summary rows for aggregate functions (`COUNT`, `SUM`, `AVG`).'],
    order: ['ORDER BY col [ASC | DESC]', 'Sorts the query result set by one or more expressions.'],
    having: ['HAVING aggregate_condition', 'Filters grouped results after `GROUP BY` aggregation.'],
    insert: ['INSERT INTO table (cols) VALUES (...)', 'Inserts new row(s) into a table.'],
    update: ['UPDATE table SET col = val WHERE ...', 'Modifies existing rows in a table.'],
    delete: ['DELETE FROM table WHERE ...', 'Removes matching rows from a table.'],
    create: ['CREATE [TABLE | VIEW | INDEX | FUNCTION] ...', 'Defines a new database object.'],
    alter: ['ALTER TABLE name ...', 'Modifies the schema of an existing table or database object.'],
    drop: ['DROP [TABLE | VIEW | INDEX] [IF EXISTS] name', 'Permanently deletes a database object and its data.'],
    union: ['SELECT ... UNION [ALL] SELECT ...', 'Combines result sets of two queries (`UNION` deduplicates; `UNION ALL` keeps all rows).']
  },
  powershell: {
    function: ['function Verb-Noun { param(...) ... }', 'Defines a named PowerShell function. Use approved `Verb-Noun` names (run `Get-Verb`).'],
    filter: ['filter Verb-Noun { ... $_ ... }', 'Shorthand function whose entire body runs in the `process` block for each pipeline object `$_`.'],
    param: ['param([Type]$Name = default, ...)', 'Declares named parameters for a script, function, or script block (must be the first executable statement).'],
    begin: ['begin { ... }', 'Optional preprocessing block executed once before pipeline input begins in an advanced function.'],
    process: ['process { ... }', 'Block executed once for each object arriving from the pipeline (`$_` / `$PSItem`).'],
    end: ['end { ... }', 'Optional postprocessing/cleanup block executed once after all pipeline input has been processed.'],
    clean: ['clean { ... }', 'PowerShell 7.3+ block guaranteed to run for resource cleanup even on terminating errors or pipeline stop.'],
    using: ['using namespace System.IO | using module ./Mod.psm1', 'Imports .NET namespaces, assemblies, or PowerShell module classes at parse time (must appear at top of file).'],
    trap: ['trap [ExceptionType] { ... continue|break }', 'Captures terminating errors anywhere within the current scope (modern scripts generally prefer `try`/`catch`).']
  }
}

// Universal fallback keyword docs shared across languages
const COMMON_KEYWORDS: Record<string, [string, string]> = {
  async: ['async', 'Marks a function or block as asynchronous so it can suspend work with `await`.'],
  await: ['await expr', 'Suspends execution of the enclosing async function until the awaited operation completes.'],
  yield: ['yield expr', 'Produces a value from a generator/iterator function while suspending execution state.'],
  const: ['const', 'Declares a constant / non-reassignable binding or compile-time constant.'],
  let: ['let', 'Declares a local variable binding.'],
  var: ['var', 'Declares a mutable variable.'],
  class: ['class Name { ... }', 'Defines a class blueprint encapsulating state (fields) and behavior (methods).'],
  interface: ['interface Name { ... }', 'Defines a structural or nominal contract of required properties and methods.'],
  type: ['type Name = ...', 'Defines a named type alias or custom type definition.'],
  enum: ['enum Name { ... }', 'Defines a type consisting of a fixed set of named constant values or variants.'],
  struct: ['struct Name { ... }', 'Defines a structured composite data type grouping related fields.'],
  function: ['function name(params) { ... }', 'Declares a reusable named or anonymous function.'],
  return: ['return [value]', 'Exits the current function and optionally returns a value to its caller.'],
  try: ['try { ... } catch { ... }', 'Wraps code that may throw exceptions so errors can be caught or cleaned up.'],
  catch: ['catch (err) { ... }', 'Handles exceptions thrown inside the associated `try` block.'],
  finally: ['finally { ... }', 'Cleanup block guaranteed to run after `try`/`catch` regardless of whether an exception was thrown.'],
  throw: ['throw expr', 'Raises an exception and transfers control to the nearest enclosing `catch` handler.'],
  import: ['import ...', 'Imports symbols, types, or modules from another file or package.'],
  export: ['export ...', 'Exposes declarations from the current module so other modules can import them.'],
  extends: ['extends Base', 'Establishes inheritance from a parent class/interface or constrains a generic type parameter.'],
  implements: ['implements Interface', 'Declares that a class conforms to the specified interface contract(s).'],
  super: ['super', 'References the parent class constructor or inherited superclass methods.'],
  this: ['this', 'References the current object instance or execution context.'],
  static: ['static', 'Associates a member with the type itself rather than individual instances, or gives static storage duration.'],
  public: ['public', 'Makes a member accessible from outside its defining class or module.'],
  private: ['private', 'Restricts a member to its defining class or module.'],
  protected: ['protected', 'Restricts a member to its defining class and subclasses.'],
  abstract: ['abstract', 'Declares a class that cannot be instantiated directly or a method subclasses must implement.'],
  override: ['override', 'Explicitly indicates that a method overrides a member from a base class or interface.'],
  namespace: ['namespace Name { ... }', 'Groups related declarations under a logical scope to avoid naming collisions.'],
  new: ['new Type(args)', 'Allocates and initializes a new instance of a class or constructor function.'],
  delete: ['delete target', 'Deletes an object property (JS) or frees dynamically allocated memory (C++).'],
  instanceof: ['obj instanceof Class', 'Tests whether an object is an instance of a class/constructor in its prototype chain.'],
  if: ['if (cond) { ... }', 'Executes a branch when the given condition evaluates to true.'],
  else: ['else { ... }', 'Executes when the preceding `if` / `else if` condition is false.'],
  for: ['for (...) { ... }', 'Repeats a block across an iterator, range, or loop condition.'],
  while: ['while (cond) { ... }', 'Repeats a block as long as the condition remains true.'],
  do: ['do { ... } while (cond)', 'Executes a loop body at least once before testing the exit condition.'],
  switch: ['switch (expr) { ... }', 'Dispatches execution to the matching `case` branch based on `expr`.'],
  break: ['break', 'Exits the innermost enclosing loop or `switch` statement immediately.'],
  continue: ['continue', 'Skips the remainder of the current loop iteration and proceeds to the next iteration.'],
  from: ['from source', 'Specifies the source module or data source in an import or query.'],
  as: ['expr as Type | import x as y', 'Performs a type assertion/cast or renames an imported/bound identifier.'],
  void: ['void', 'Represents the absence of a return value (or evaluates an expression and yields `undefined` in JS).'],
  never: ['never', 'Bottom type representing values that never occur (functions that always throw or loop forever).'],
  unknown: ['unknown', 'Type-safe top type requiring narrowing before operations are allowed (prefer over `any`).'],
  any: ['any', 'Disables static type checking for a value; prefer `unknown` or a specific type when possible.']
}

// ── 6. Built-in Types, Utility Types & Core Stdlib ───────────────────────────

interface StdlibEntry {
  chip: string
  kind: string
  origin: string
  moduleName?: string
  sig: string
  doc: string
  params?: BuiltinHoverParam[]
  returns?: string
  throws?: string
  exports?: BuiltinHoverExport[]
  example?: string
  docsUrl?: string
  deprecated?: boolean | string
}

function stdlibToInfo(name: string, s: StdlibEntry): BuiltinHoverInfo {
  return makeDef({
    name,
    kindChip: s.chip,
    symbolKind: s.kind,
    originLabel: s.origin,
    moduleName: s.moduleName,
    signature: s.sig,
    docSummary: s.doc,
    parameters: s.params,
    returnsDoc: s.returns,
    throwsDoc: s.throws,
    exports: s.exports,
    exampleCode: s.example,
    docsUrl: s.docsUrl,
    deprecated: s.deprecated
  })
}

const JSTS_STDLIB: Record<string, StdlibEntry> = {
  // Core ES & TypeScript Built-ins
  Promise: {
    chip: 'class', kind: 'class', origin: 'ES Standard Library',
    sig: 'interface Promise<T>',
    doc: 'Represents the eventual completion (or failure) of an asynchronous operation and its resulting value.',
    exports: [
      { name: 'all', target: 'Promise.all', kind: 'method' },
      { name: 'allSettled', target: 'Promise.allSettled', kind: 'method' },
      { name: 'race', target: 'Promise.race', kind: 'method' },
      { name: 'withResolvers', target: 'Promise.withResolvers', kind: 'method' }
    ],
    example: 'const [users, posts] = await Promise.all([fetchUsers(), fetchPosts()])',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise'
  },
  'Promise.all': {
    chip: 'method', kind: 'method', origin: 'ES Standard Library', moduleName: 'Promise',
    sig: 'Promise.all<T>(values: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>[]>',
    doc: 'Runs promises concurrently and fulfills with an array of results in input order. Rejects immediately if any input rejects.',
    params: [{ name: 'values', type: 'Iterable<PromiseLike<T>>', doc: 'Iterable of promises or values to await concurrently' }],
    returns: '`Promise<T[]>` resolving when every input promise fulfills',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/all'
  },
  'Promise.allSettled': {
    chip: 'method', kind: 'method', origin: 'ES Standard Library', moduleName: 'Promise',
    sig: 'Promise.allSettled<T>(values: Iterable<T | PromiseLike<T>>): Promise<PromiseSettledResult<Awaited<T>>[]>',
    doc: 'Waits for all input promises to either fulfill or reject and returns an array of `{ status: "fulfilled", value }` or `{ status: "rejected", reason }` objects.',
    returns: 'Array of settled outcome descriptors (never rejects)',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/allSettled'
  },
  'Promise.race': {
    chip: 'method', kind: 'method', origin: 'ES Standard Library', moduleName: 'Promise',
    sig: 'Promise.race<T>(values: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>>',
    doc: 'Settles with the outcome of whichever input promise settles first (fulfilled or rejected).',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/race'
  },
  'Promise.withResolvers': {
    chip: 'method', kind: 'method', origin: 'ES2024', moduleName: 'Promise',
    sig: 'Promise.withResolvers<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (err?: unknown) => void }',
    doc: 'Creates a new Promise together with its `resolve` and `reject` functions without a callback wrapper.',
    example: 'const { promise, resolve } = Promise.withResolvers<string>()',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/withResolvers'
  },
  Map: {
    chip: 'class', kind: 'class', origin: 'ES Standard Library',
    sig: 'interface Map<K, V>',
    doc: 'Ordered key-value collection allowing keys of any type with O(1) lookup, insertion, and deletion (`get`, `set`, `has`, `delete`).',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Map'
  },
  Set: {
    chip: 'class', kind: 'class', origin: 'ES Standard Library',
    sig: 'interface Set<T>',
    doc: 'Ordered collection of unique values with O(1) membership checks (`has`, `add`, `delete`, `union`, `intersection`).',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Set'
  },
  WeakMap: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'interface WeakMap<K extends WeakKey, V>', doc: 'Key-value map holding weak references to object keys so entries are garbage-collected automatically.' },
  WeakSet: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'interface WeakSet<T extends WeakKey>', doc: 'Set holding weak references to objects without preventing garbage collection.' },
  Array: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'interface Array<T>', doc: 'Dynamic, ordered list supporting functional transforms (`map`, `filter`, `reduce`, `find`, `flatMap`, `toSorted`).', docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array' },
  ReadonlyArray: { chip: 'interface', kind: 'interface', origin: 'TypeScript Built-in', sig: 'interface ReadonlyArray<T>', doc: 'Immutable view of an array disallowing mutating methods (`push`, `splice`, index assignment).' },
  Record: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Record<K extends keyof any, T> = { [P in K]: T }', doc: 'Constructs an object type whose property keys are `K` and whose property values are `T`.', example: 'const scores: Record<string, number> = { alice: 10 }', docsUrl: 'https://www.typescriptlang.org/docs/handbook/utility-types.html#recordkeys-type' },
  Partial: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Partial<T> = { [P in keyof T]?: T[P] }', doc: 'Constructs a type with all properties of `T` set to optional.', docsUrl: 'https://www.typescriptlang.org/docs/handbook/utility-types.html#partialtype' },
  Required: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Required<T> = { [P in keyof T]-?: T[P] }', doc: 'Constructs a type with all optional properties of `T` made required.' },
  Readonly: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Readonly<T> = { readonly [P in keyof T]: T[P] }', doc: 'Constructs a type with all properties of `T` marked `readonly`.' },
  Pick: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Pick<T, K extends keyof T> = { [P in K]: T[P] }', doc: 'Constructs a type by picking only the specified property keys `K` from `T`.' },
  Omit: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Omit<T, K extends keyof any> = Pick<T, Exclude<keyof T, K>>', doc: 'Constructs a type by removing the specified property keys `K` from `T`.' },
  Exclude: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Exclude<T, U> = T extends U ? never : T', doc: 'Removes union members from `T` that are assignable to `U`.' },
  Extract: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Extract<T, U> = T extends U ? T : never', doc: 'Keeps only union members from `T` that are assignable to `U`.' },
  NonNullable: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type NonNullable<T> = T & {}', doc: 'Excludes `null` and `undefined` from union type `T`.' },
  ReturnType: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type ReturnType<T extends (...args: any) => any>', doc: 'Extracts the return type of function type `T`.' },
  Parameters: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Parameters<T extends (...args: any) => any>', doc: 'Extracts the parameter list of function type `T` as a tuple type.' },
  Awaited: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Awaited<T>', doc: 'Recursively unwraps the resolved value type of a `Promise` or thenable (mirrors `await`).' },
  Intl: {
    chip: 'namespace', kind: 'namespace', origin: 'ECMA-402 Internationalization',
    sig: 'namespace Intl',
    doc: 'Locale-aware string comparison, number/currency formatting, date/time formatting, relative times, and plural rules.',
    exports: [
      { name: 'DateTimeFormat', target: 'Intl.DateTimeFormat', kind: 'class' },
      { name: 'NumberFormat', target: 'Intl.NumberFormat', kind: 'class' },
      { name: 'Collator', kind: 'class' },
      { name: 'RelativeTimeFormat', kind: 'class' },
      { name: 'Segmenter', kind: 'class' }
    ],
    example: 'new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(42.5)',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl'
  },
  'Intl.DateTimeFormat': {
    chip: 'class', kind: 'class', origin: 'ECMA-402', moduleName: 'Intl',
    sig: 'new Intl.DateTimeFormat(locales?: string | string[], options?: Intl.DateTimeFormatOptions)',
    doc: 'Formats dates and times according to locale and timezone rules (`dateStyle`, `timeStyle`, `timeZone`).',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/DateTimeFormat'
  },
  'Intl.NumberFormat': {
    chip: 'class', kind: 'class', origin: 'ECMA-402', moduleName: 'Intl',
    sig: 'new Intl.NumberFormat(locales?: string | string[], options?: Intl.NumberFormatOptions)',
    doc: 'Formats numbers, currencies, units, percentages, and compact notation (`1.2K`, `$49.99`).',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/NumberFormat'
  },
  console: { chip: 'object', kind: 'namespace', origin: 'Web / Node Global', sig: 'var console: Console', doc: 'Provides debugging console output methods (`log`, `warn`, `error`, `table`, `time`, `assert`).' },
  Math: { chip: 'object', kind: 'namespace', origin: 'ES Standard Library', sig: 'var Math: Math', doc: 'Built-in namespace of mathematical constants (`PI`, `E`) and functions (`min`, `max`, `floor`, `round`, `random`).' },
  JSON: { chip: 'object', kind: 'namespace', origin: 'ES Standard Library', sig: 'var JSON: JSON', doc: 'Built-in JSON serializer (`JSON.stringify`) and parser (`JSON.parse`).' },
  Object: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'var Object: ObjectConstructor', doc: 'Root prototype constructor providing `keys`, `values`, `entries`, `assign`, `freeze`, `groupBy`, and `fromEntries`.' },
  Error: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'class Error(message?: string, options?: { cause?: unknown })', doc: 'Base runtime exception capturing a message, stack trace, and optional chained `cause`.' },
  RegExp: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'class RegExp(pattern: string | RegExp, flags?: string)', doc: 'Regular expression object for pattern matching (`test`, `exec`).' },
  Date: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'class Date', doc: 'Represents a single moment in time in UTC milliseconds since Unix epoch (1970-01-01T00:00:00Z).' },
  Uint8Array: { chip: 'class', kind: 'class', origin: 'ES TypedArray', sig: 'class Uint8Array', doc: 'Typed array of 8-bit unsigned integers (`0..255`) backed by an `ArrayBuffer`.' },
  URL: { chip: 'class', kind: 'class', origin: 'WHATWG URL API', sig: 'class URL(url: string, base?: string)', doc: 'Parses, validates, and manipulates URLs (`protocol`, `hostname`, `pathname`, `searchParams`).', docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/API/URL' },
  URLSearchParams: { chip: 'class', kind: 'class', origin: 'WHATWG URL API', sig: 'class URLSearchParams(init?: string | Record<string, string>)', doc: 'Reads and writes URL query string parameters (`get`, `set`, `append`, `toString`).' },
  AbortController: {
    chip: 'class', kind: 'class', origin: 'Web / Node API',
    sig: 'class AbortController { readonly signal: AbortSignal; abort(reason?: unknown): void }',
    doc: 'Signals cooperative cancellation to `fetch`, streams, event listeners, and async operations via `.signal`.',
    example: 'const ac = new AbortController()\nconst res = await fetch(url, { signal: ac.signal })',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/API/AbortController'
  },
  AbortSignal: {
    chip: 'class', kind: 'class', origin: 'Web / Node API',
    sig: 'interface AbortSignal extends EventTarget',
    doc: 'Cancellation token passed to async APIs. Includes static helpers `AbortSignal.timeout(ms)` and `AbortSignal.any(signals)`.',
    example: 'await fetch(url, { signal: AbortSignal.timeout(5000) })',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal'
  },
  fetch: {
    chip: 'fn', kind: 'function', origin: 'Web / Node API',
    sig: 'function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>',
    doc: 'Performs an asynchronous HTTP/HTTPS request and resolves with a `Response` object once headers arrive.',
    params: [
      { name: 'input', type: 'string | URL | Request', doc: 'Resource URL or `Request` object' },
      { name: 'init', type: 'RequestInit', doc: 'Optional `method`, `headers`, `body`, `signal`, `redirect`, `credentials`' }
    ],
    returns: '`Promise<Response>` (HTTP 4xx/5xx responses resolve with `res.ok === false`; only network errors or aborts reject)',
    example: 'const res = await fetch("/api/health", { signal: AbortSignal.timeout(5000) })\nif (!res.ok) throw new Error(`HTTP ${res.status}`)\nconst data = await res.json()',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/API/Window/fetch'
  },
  setTimeout: {
    chip: 'fn', kind: 'function', origin: 'Web / Node Timer',
    sig: 'function setTimeout(handler: () => void, ms?: number): ReturnType<typeof setTimeout>',
    doc: 'Schedules a callback to execute once after at least `ms` milliseconds. Cancel with `clearTimeout(id)`.',
    params: [
      { name: 'handler', type: '() => void', doc: 'Callback executed after the timer expires' },
      { name: 'ms', type: 'number', defaultValue: '0', doc: 'Minimum delay in milliseconds' }
    ]
  },
  structuredClone: {
    chip: 'fn', kind: 'function', origin: 'Web / Node Global',
    sig: 'function structuredClone<T>(value: T, options?: StructuredSerializeOptions): T',
    doc: 'Creates a deep clone of a value supporting Maps, Sets, Dates, RegExps, TypedArrays, and cyclic references.',
    throws: '`DataCloneError` if `value` contains functions or DOM nodes',
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/API/Window/structuredClone'
  },
  TextEncoder: { chip: 'class', kind: 'class', origin: 'WHATWG Encoding API', sig: 'class TextEncoder { encode(input?: string): Uint8Array }', doc: 'Encodes JavaScript strings into UTF-8 `Uint8Array` bytes.' },
  TextDecoder: { chip: 'class', kind: 'class', origin: 'WHATWG Encoding API', sig: 'class TextDecoder(label?: string, options?: TextDecoderOptions)', doc: 'Decodes binary buffers (`Uint8Array` / `ArrayBuffer`) into text strings (UTF-8, UTF-16LE, GB18030, etc.).' },
  string: { chip: 'type', kind: 'type', origin: 'TypeScript Primitive', sig: 'primitive string', doc: 'UTF-16 immutable text string primitive type.' },
  number: { chip: 'type', kind: 'type', origin: 'TypeScript Primitive', sig: 'primitive number', doc: 'IEEE 754 double-precision 64-bit floating-point number primitive.' },
  boolean: { chip: 'type', kind: 'type', origin: 'TypeScript Primitive', sig: 'primitive boolean', doc: 'Logical truth primitive (`true` or `false`).' },
  bigint: { chip: 'type', kind: 'type', origin: 'TypeScript Primitive', sig: 'primitive bigint', doc: 'Arbitrary-precision signed integer primitive (`123n`).' },

  // Node.js Built-in Modules & Core APIs (`node:*` normalized automatically!)
  fs: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:fs',
    sig: "import * as fs from 'node:fs'",
    doc: 'Filesystem API providing synchronous, callback, and promise-based (`fs.promises` / `node:fs/promises`) file I/O, directory traversal, watchers, and streams.',
    exports: [
      { name: 'readFile', target: 'fs.readFile', kind: 'function' },
      { name: 'writeFile', target: 'fs.writeFile', kind: 'function' },
      { name: 'readFileSync', kind: 'function' },
      { name: 'createReadStream', kind: 'function' },
      { name: 'promises', target: 'fs/promises', kind: 'namespace' },
      { name: 'statSync', kind: 'function' },
      { name: 'watch', kind: 'function' }
    ],
    example: "import { readFile } from 'node:fs/promises'\nconst text = await readFile('package.json', 'utf8')",
    docsUrl: 'https://nodejs.org/api/fs.html'
  },
  'fs/promises': {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:fs/promises',
    sig: "import * as fs from 'node:fs/promises'",
    doc: 'Promise-based asynchronous filesystem operations (`readFile`, `writeFile`, `mkdir`, `readdir`, `stat`, `rm`, `cp`, `rename`).',
    exports: [
      { name: 'readFile', target: 'fs.readFile', kind: 'function' },
      { name: 'writeFile', target: 'fs.writeFile', kind: 'function' },
      { name: 'mkdir', kind: 'function' },
      { name: 'readdir', kind: 'function' },
      { name: 'stat', kind: 'function' },
      { name: 'rm', kind: 'function' }
    ],
    example: "import { mkdir, writeFile } from 'node:fs/promises'\nawait mkdir('dist', { recursive: true })\nawait writeFile('dist/out.json', JSON.stringify(data, null, 2))",
    docsUrl: 'https://nodejs.org/api/fs.html#promises-api'
  },
  'fs.readFile': {
    chip: 'fn', kind: 'function', origin: 'node:fs/promises', moduleName: 'fs/promises',
    sig: 'function readFile(path: PathLike, options?: { encoding?: BufferEncoding; signal?: AbortSignal } | BufferEncoding): Promise<string | Buffer>',
    doc: 'Asynchronously reads the entire contents of a file. Returns a `string` when `encoding` (e.g. `"utf8"`) is passed, otherwise a `Buffer`.',
    params: [
      { name: 'path', type: 'string | URL', doc: 'File path or `file:` URL' },
      { name: 'options', type: 'BufferEncoding | object', doc: 'Encoding (`"utf8"`) or `{ encoding, flag, signal }`' }
    ],
    returns: '`Promise<string>` if encoding is specified, else `Promise<Buffer>`',
    docsUrl: 'https://nodejs.org/api/fs.html#fspromisesreadfilepath-options'
  },
  'fs.writeFile': {
    chip: 'fn', kind: 'function', origin: 'node:fs/promises', moduleName: 'fs/promises',
    sig: 'function writeFile(file: PathLike, data: string | Uint8Array, options?: WriteFileOptions): Promise<void>',
    doc: 'Asynchronously writes data to a file, replacing the file if it already exists.',
    params: [
      { name: 'file', type: 'string | URL', doc: 'Destination file path' },
      { name: 'data', type: 'string | Uint8Array', doc: 'Text or binary contents to write' },
      { name: 'options', type: 'BufferEncoding | object', defaultValue: "'utf8'", doc: 'Encoding, file `mode`, `flag`, or `signal`' }
    ],
    docsUrl: 'https://nodejs.org/api/fs.html#fspromiseswritefilefile-data-options'
  },
  path: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:path',
    sig: "import * as path from 'node:path'",
    doc: 'Cross-platform utilities for joining, normalizing, parsing, and resolving filesystem paths (`join`, `resolve`, `dirname`, `basename`, `extname`, `relative`).',
    exports: [
      { name: 'join', target: 'path.join', kind: 'function' },
      { name: 'resolve', target: 'path.resolve', kind: 'function' },
      { name: 'dirname', kind: 'function' },
      { name: 'basename', kind: 'function' },
      { name: 'extname', kind: 'function' },
      { name: 'relative', kind: 'function' },
      { name: 'posix', kind: 'namespace' }
    ],
    example: "import path from 'node:path'\nconst full = path.resolve(import.meta.dirname, '..', 'config.json')",
    docsUrl: 'https://nodejs.org/api/path.html'
  },
  'path.join': {
    chip: 'fn', kind: 'function', origin: 'node:path', moduleName: 'path',
    sig: 'function join(...paths: string[]): string',
    doc: 'Joins all given path segments together using the platform-specific separator (`\\` on Windows, `/` on POSIX), then normalizes the result.',
    returns: 'Normalized joined path string',
    docsUrl: 'https://nodejs.org/api/path.html#pathjoinpaths'
  },
  'path.resolve': {
    chip: 'fn', kind: 'function', origin: 'node:path', moduleName: 'path',
    sig: 'function resolve(...paths: string[]): string',
    doc: 'Resolves a sequence of paths or segments from right to left into an absolute path (falling back to `process.cwd()`).',
    returns: 'Absolute normalized path',
    docsUrl: 'https://nodejs.org/api/path.html#pathresolvepaths'
  },
  http: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:http',
    sig: "import * as http from 'node:http'",
    doc: 'Node.js HTTP/1.1 server and client primitives (`createServer`, `request`, `get`, `IncomingMessage`, `ServerResponse`, `Agent`).',
    exports: [
      { name: 'createServer', kind: 'function' },
      { name: 'request', kind: 'function' },
      { name: 'STATUS_CODES', kind: 'constant' },
      { name: 'Agent', kind: 'class' }
    ],
    example: "const server = http.createServer((req, res) => {\n  res.writeHead(200, { 'content-type': 'text/plain' })\n  res.end('OK')\n})\nserver.listen(3000)",
    docsUrl: 'https://nodejs.org/api/http.html'
  },
  https: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:https',
    sig: "import * as https from 'node:https'",
    doc: 'HTTP over TLS/SSL server and client module (`createServer`, `request`, `get`).',
    docsUrl: 'https://nodejs.org/api/https.html'
  },
  crypto: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:crypto',
    sig: "import * as crypto from 'node:crypto'",
    doc: 'Cryptographic utilities: hashing (`createHash`, `createHmac`), random generation (`randomBytes`, `randomUUID`), key derivation (`scrypt`, `pbkdf2`), ciphers, and WebCrypto (`subtle`).',
    exports: [
      { name: 'randomUUID', target: 'crypto.randomUUID', kind: 'function' },
      { name: 'createHash', target: 'crypto.createHash', kind: 'function' },
      { name: 'randomBytes', kind: 'function' },
      { name: 'timingSafeEqual', kind: 'function' },
      { name: 'subtle', kind: 'namespace' }
    ],
    example: "import { createHash, randomUUID } from 'node:crypto'\nconst digest = createHash('sha256').update(payload).digest('hex')",
    docsUrl: 'https://nodejs.org/api/crypto.html'
  },
  'crypto.randomUUID': {
    chip: 'fn', kind: 'function', origin: 'node:crypto / Web Crypto', moduleName: 'crypto',
    sig: 'function randomUUID(options?: { disableEntropyCache?: boolean }): string',
    doc: 'Generates a cryptographically strong RFC 4122 version 4 UUID string.',
    returns: '36-character lowercase UUID v4 string'
  },
  'crypto.createHash': {
    chip: 'fn', kind: 'function', origin: 'node:crypto', moduleName: 'crypto',
    sig: "function createHash(algorithm: 'sha256' | 'sha512' | 'sha1' | 'md5' | string): Hash",
    doc: 'Creates a streaming `Hash` digest object. Feed chunks with `.update(data)` and finalize once with `.digest("hex" | "base64")`.'
  },
  child_process: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:child_process',
    sig: "import { spawn, execFile } from 'node:child_process'",
    doc: 'Spawns OS subprocesses with streaming stdio (`spawn`), buffered execution (`execFile`), or IPC Node workers (`fork`).',
    exports: [
      { name: 'spawn', target: 'child_process.spawn', kind: 'function' },
      { name: 'execFile', target: 'child_process.execFile', kind: 'function' },
      { name: 'execFileSync', kind: 'function' },
      { name: 'fork', kind: 'function' }
    ],
    example: "import { execFile } from 'node:child_process'\nexecFile('git', ['status', '-sb'], (_err, stdout) => console.log(stdout))",
    docsUrl: 'https://nodejs.org/api/child_process.html'
  },
  'child_process.spawn': {
    chip: 'fn', kind: 'function', origin: 'node:child_process', moduleName: 'child_process',
    sig: 'function spawn(command: string, args?: readonly string[], options?: SpawnOptions): ChildProcess',
    doc: 'Launches a subprocess streaming stdout/stderr without buffering the entire output in memory.',
    params: [
      { name: 'command', type: 'string', doc: 'Executable path or command on PATH' },
      { name: 'args', type: 'string[]', defaultValue: '[]', doc: 'Argument list passed directly without shell expansion' },
      { name: 'options', type: 'SpawnOptions', doc: '`cwd`, `env`, `stdio`, `shell`, `signal`, `windowsHide`' }
    ],
    returns: '`ChildProcess` emitting `exit`, `close`, `error` events'
  },
  'child_process.execFile': {
    chip: 'fn', kind: 'function', origin: 'node:child_process', moduleName: 'child_process',
    sig: 'function execFile(file: string, args?: readonly string[], options?: ExecFileOptions, callback?): ChildProcess',
    doc: 'Executes a binary directly (without spawning a shell by default) and buffers stdout/stderr. Commonly wrapped with `util.promisify`.',
    example: "const execFileAsync = promisify(execFile)\nconst { stdout } = await execFileAsync('node', ['-v'])"
  },
  stream: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:stream',
    sig: "import { Readable, Writable, Transform, pipeline } from 'node:stream'",
    doc: 'Abstract interface for streaming data (`Readable`, `Writable`, `Duplex`, `Transform`, `PassThrough`, `pipeline`, `finished`).',
    docsUrl: 'https://nodejs.org/api/stream.html'
  },
  'stream/promises': {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:stream/promises',
    sig: "import { pipeline, finished } from 'node:stream/promises'",
    doc: 'Promise-based `pipeline(...)` and `finished(...)` helpers for safe async/await stream composition with backpressure and error cleanup.',
    docsUrl: 'https://nodejs.org/api/stream.html#streams-promises-api'
  },
  url: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:url',
    sig: "import { fileURLToPath, pathToFileURL, URL } from 'node:url'",
    doc: 'URL parsing and filesystem conversion helpers (`fileURLToPath(import.meta.url)`, `pathToFileURL`).',
    docsUrl: 'https://nodejs.org/api/url.html'
  },
  util: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:util',
    sig: "import { promisify, inspect, parseArgs, styleText } from 'node:util'",
    doc: 'Node.js utility suite: `promisify`, `inspect`, `parseArgs` (built-in CLI flag parser), `stripVTControlCharacters`, and `types`.',
    docsUrl: 'https://nodejs.org/api/util.html'
  },
  os: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:os',
    sig: "import * as os from 'node:os'",
    doc: 'Operating system metadata (`platform()`, `arch()`, `cpus()`, `homedir()`, `tmpdir()`, `EOL`, `availableParallelism()`).',
    docsUrl: 'https://nodejs.org/api/os.html'
  },
  events: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:events',
    sig: "import { EventEmitter, once, on } from 'node:events'",
    doc: 'Node.js asynchronous event-driven architecture (`EventEmitter`, async `once(emitter, event)`).',
    docsUrl: 'https://nodejs.org/api/events.html'
  },
  zlib: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:zlib',
    sig: "import * as zlib from 'node:zlib'",
    doc: 'Compression and decompression using Gzip, Deflate, Brotli, and Zstd streams/buffers.',
    docsUrl: 'https://nodejs.org/api/zlib.html'
  },
  worker_threads: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:worker_threads',
    sig: "import { Worker, isMainThread, parentPort } from 'node:worker_threads'",
    doc: 'Runs CPU-intensive JavaScript in parallel OS threads with `MessagePort` and `SharedArrayBuffer` support.',
    docsUrl: 'https://nodejs.org/api/worker_threads.html'
  },
  'node:test': {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:test',
    sig: "import { test, describe, it, mock } from 'node:test'",
    doc: 'Zero-dependency built-in Node.js test runner supporting subtests, mocking, snapshots, and parallel execution.',
    docsUrl: 'https://nodejs.org/api/test.html'
  },
  assert: {
    chip: 'module', kind: 'namespace', origin: 'Node.js Built-in', moduleName: 'node:assert/strict',
    sig: "import assert from 'node:assert/strict'",
    doc: 'Built-in assertion library (`assert.ok`, `assert.equal`, `assert.deepEqual`, `assert.rejects`, `assert.throws`).',
    docsUrl: 'https://nodejs.org/api/assert.html'
  },
  process: {
    chip: 'object', kind: 'namespace', origin: 'Node.js Global', moduleName: 'node:process',
    sig: 'var process: NodeJS.Process',
    doc: 'Current Node.js process control and metadata (`process.env`, `process.argv`, `process.cwd()`, `process.exit()`, `process.platform`, `process.stdin/stdout`).',
    docsUrl: 'https://nodejs.org/api/process.html'
  }
}

const RUST_STDLIB: Record<string, StdlibEntry> = {
  // Core Rust modules & crates
  std: {
    chip: 'crate', kind: 'namespace', origin: 'Rust Standard Library', moduleName: 'std',
    sig: 'crate std',
    doc: 'The Rust Standard Library providing portable collections, I/O, threads, synchronization, networking, filesystem access, and smart pointers.',
    exports: [
      { name: 'fs', target: 'std::fs', kind: 'module' },
      { name: 'io', target: 'std::io', kind: 'module' },
      { name: 'sync', target: 'std::sync', kind: 'module' },
      { name: 'collections', target: 'std::collections', kind: 'module' },
      { name: 'path', target: 'std::path', kind: 'module' },
      { name: 'env', target: 'std::env', kind: 'module' },
      { name: 'thread', target: 'std::thread', kind: 'module' }
    ],
    docsUrl: 'https://doc.rust-lang.org/std/'
  },
  'std::fs': {
    chip: 'module', kind: 'namespace', origin: 'Rust Standard Library', moduleName: 'std::fs',
    sig: 'mod std::fs',
    doc: 'Filesystem manipulation operations: reading/writing files, creating directories, inspecting metadata, and iterating directory entries.',
    exports: [
      { name: 'read_to_string', target: 'std::fs::read_to_string', kind: 'function' },
      { name: 'write', target: 'std::fs::write', kind: 'function' },
      { name: 'File', kind: 'struct' },
      { name: 'OpenOptions', kind: 'struct' },
      { name: 'create_dir_all', kind: 'function' },
      { name: 'read_dir', kind: 'function' }
    ],
    example: 'let text = std::fs::read_to_string("Cargo.toml")?;',
    docsUrl: 'https://doc.rust-lang.org/std/fs/index.html'
  },
  'std::fs::read_to_string': {
    chip: 'fn', kind: 'function', origin: 'std::fs', moduleName: 'std::fs',
    sig: 'pub fn read_to_string<P: AsRef<Path>>(path: P) -> io::Result<String>',
    doc: 'Reads the entire contents of a file into a UTF-8 `String` in one convenience call.',
    params: [{ name: 'path', type: 'P: AsRef<Path>', doc: 'Path to the file to read' }],
    returns: '`io::Result<String>` — fails if file is missing, unreadable, or invalid UTF-8',
    docsUrl: 'https://doc.rust-lang.org/std/fs/fn.read_to_string.html'
  },
  'std::fs::write': {
    chip: 'fn', kind: 'function', origin: 'std::fs', moduleName: 'std::fs',
    sig: 'pub fn write<P: AsRef<Path>, C: AsRef<[u8]>>(path: P, contents: C) -> io::Result<()>',
    doc: 'Writes a slice of bytes or string as the entire contents of a file, creating or truncating it.',
    params: [
      { name: 'path', type: 'P: AsRef<Path>', doc: 'Target file path' },
      { name: 'contents', type: 'C: AsRef<[u8]>', doc: 'Bytes or UTF-8 string to write' }
    ],
    returns: '`io::Result<()>`',
    docsUrl: 'https://doc.rust-lang.org/std/fs/fn.write.html'
  },
  'std::io': {
    chip: 'module', kind: 'namespace', origin: 'Rust Standard Library', moduleName: 'std::io',
    sig: 'mod std::io',
    doc: 'Core traits, helpers, and error types for synchronous I/O (`Read`, `Write`, `BufRead`, `BufReader`, `BufWriter`, `Result`, `Error`, `stdin`, `stdout`).',
    exports: [
      { name: 'Read', kind: 'trait' },
      { name: 'Write', kind: 'trait' },
      { name: 'BufReader', kind: 'struct' },
      { name: 'Error', kind: 'struct' },
      { name: 'Result', kind: 'type' }
    ],
    docsUrl: 'https://doc.rust-lang.org/std/io/index.html'
  },
  'std::sync': {
    chip: 'module', kind: 'namespace', origin: 'Rust Standard Library', moduleName: 'std::sync',
    sig: 'mod std::sync',
    doc: 'Thread-safe synchronization primitives (`Arc`, `Mutex`, `RwLock`, `OnceLock`, `Condvar`, `Barrier`, `mpsc`, `atomic`).',
    exports: [
      { name: 'Arc', target: 'Arc', kind: 'struct' },
      { name: 'Mutex', target: 'Mutex', kind: 'struct' },
      { name: 'RwLock', target: 'RwLock', kind: 'struct' },
      { name: 'OnceLock', kind: 'struct' },
      { name: 'mpsc', kind: 'module' }
    ],
    docsUrl: 'https://doc.rust-lang.org/std/sync/index.html'
  },
  'std::collections': {
    chip: 'module', kind: 'namespace', origin: 'Rust Standard Library', moduleName: 'std::collections',
    sig: 'mod std::collections',
    doc: 'Standard collection data structures: `HashMap`, `BTreeMap`, `HashSet`, `BTreeSet`, `VecDeque`, `BinaryHeap`, `LinkedList`.',
    exports: [
      { name: 'HashMap', target: 'HashMap', kind: 'struct' },
      { name: 'HashSet', target: 'HashSet', kind: 'struct' },
      { name: 'BTreeMap', target: 'BTreeMap', kind: 'struct' },
      { name: 'VecDeque', kind: 'struct' },
      { name: 'BinaryHeap', kind: 'struct' }
    ],
    docsUrl: 'https://doc.rust-lang.org/std/collections/index.html'
  },
  'std::path': {
    chip: 'module', kind: 'namespace', origin: 'Rust Standard Library', moduleName: 'std::path',
    sig: 'mod std::path',
    doc: 'Cross-platform path manipulation (`Path` borrowed slice and `PathBuf` owned buffer).',
    exports: [
      { name: 'Path', target: 'Path', kind: 'struct' },
      { name: 'PathBuf', target: 'PathBuf', kind: 'struct' }
    ],
    docsUrl: 'https://doc.rust-lang.org/std/path/index.html'
  },
  'std::env': {
    chip: 'module', kind: 'namespace', origin: 'Rust Standard Library', moduleName: 'std::env',
    sig: 'mod std::env',
    doc: 'Process environment inspection (`var`, `var_os`, `args`, `current_dir`, `current_exe`, `temp_dir`).',
    docsUrl: 'https://doc.rust-lang.org/std/env/index.html'
  },
  'std::process': {
    chip: 'module', kind: 'namespace', origin: 'Rust Standard Library', moduleName: 'std::process',
    sig: 'mod std::process',
    doc: 'Working with child processes and current process exit (`Command`, `Stdio`, `Child`, `Output`, `exit`).',
    docsUrl: 'https://doc.rust-lang.org/std/process/index.html'
  },
  'std::thread': {
    chip: 'module', kind: 'namespace', origin: 'Rust Standard Library', moduleName: 'std::thread',
    sig: 'mod std::thread',
    doc: 'Native OS thread spawning (`spawn`, `scope`, `sleep`, `available_parallelism`, `JoinHandle`).',
    docsUrl: 'https://doc.rust-lang.org/std/thread/index.html'
  },
  'std::time': {
    chip: 'module', kind: 'namespace', origin: 'Rust Standard Library', moduleName: 'std::time',
    sig: 'mod std::time',
    doc: 'Temporal quantification (`Instant` monotonic clock, `SystemTime` wall clock, `Duration`).',
    docsUrl: 'https://doc.rust-lang.org/std/time/index.html'
  },
  tokio: {
    chip: 'crate', kind: 'namespace', origin: 'crates.io · tokio', moduleName: 'tokio',
    sig: 'crate tokio',
    doc: 'Event-driven, non-blocking asynchronous runtime for Rust providing multi-threaded task scheduling, async I/O, timers, channels, and synchronization.',
    exports: [
      { name: 'spawn', target: 'tokio::spawn', kind: 'function' },
      { name: 'select!', kind: 'macro' },
      { name: 'sync', kind: 'module' },
      { name: 'time', kind: 'module' },
      { name: 'fs', kind: 'module' },
      { name: 'net', kind: 'module' },
      { name: 'task', kind: 'module' }
    ],
    example: '#[tokio::main]\nasync fn main() {\n    let handle = tokio::spawn(async { 42 });\n    assert_eq!(handle.await.unwrap(), 42);\n}',
    docsUrl: 'https://docs.rs/tokio/latest/tokio/'
  },
  'tokio::spawn': {
    chip: 'fn', kind: 'function', origin: 'tokio', moduleName: 'tokio',
    sig: "pub fn spawn<F>(future: F) -> JoinHandle<F::Output> where F: Future + Send + 'static, F::Output: Send + 'static",
    doc: 'Spawns a new asynchronous task onto the Tokio runtime, returning a `JoinHandle` to await or abort it.',
    params: [{ name: 'future', type: "F: Future + Send + 'static", doc: 'Async block or future to run concurrently' }],
    returns: '`JoinHandle<F::Output>` resolving to `Result<T, JoinError>`',
    docsUrl: 'https://docs.rs/tokio/latest/tokio/task/fn.spawn.html'
  },
  serde: {
    chip: 'crate', kind: 'namespace', origin: 'crates.io · serde', moduleName: 'serde',
    sig: 'crate serde',
    doc: 'Generic, zero-copy Rust serialization and deserialization framework (`Serialize`, `Deserialize`, `#[serde(...)]`).',
    exports: [
      { name: 'Serialize', kind: 'trait' },
      { name: 'Deserialize', kind: 'trait' }
    ],
    example: '#[derive(Serialize, Deserialize)]\n#[serde(rename_all = "camelCase")]\nstruct Config { port: u16 }',
    docsUrl: 'https://serde.rs/'
  },
  serde_json: {
    chip: 'crate', kind: 'namespace', origin: 'crates.io · serde_json', moduleName: 'serde_json',
    sig: 'crate serde_json',
    doc: 'Strongly-typed and dynamic (`Value`, `json!`) JSON serialization/deserialization for Serde (`from_str`, `to_string_pretty`).',
    docsUrl: 'https://docs.rs/serde_json/latest/serde_json/'
  },
  anyhow: {
    chip: 'crate', kind: 'namespace', origin: 'crates.io · anyhow', moduleName: 'anyhow',
    sig: 'crate anyhow',
    doc: 'Ergonomic application error handling (`anyhow::Result<T>`, `anyhow::Error`, `.context("...")`, `bail!`).',
    docsUrl: 'https://docs.rs/anyhow/latest/anyhow/'
  },
  thiserror: {
    chip: 'crate', kind: 'namespace', origin: 'crates.io · thiserror', moduleName: 'thiserror',
    sig: 'crate thiserror',
    doc: 'Derive macro (`#[derive(thiserror::Error)]`) for ergonomic library error enums implementing `std::error::Error`.',
    docsUrl: 'https://docs.rs/thiserror/latest/thiserror/'
  },
  // Core Rust types & traits
  Option: { chip: 'enum', kind: 'enum', origin: 'std::option', sig: 'pub enum Option<T> { None, Some(T) }', doc: 'Represents an optional value: every `Option` is either `Some(T)` containing a value or `None`.', example: 'let name = opt.unwrap_or("guest");', docsUrl: 'https://doc.rust-lang.org/std/option/enum.Option.html' },
  Result: { chip: 'enum', kind: 'enum', origin: 'std::result', sig: 'pub enum Result<T, E> { Ok(T), Err(E) }', doc: 'Type used for returning and propagating recoverable errors (`?` operator).', docsUrl: 'https://doc.rust-lang.org/std/result/enum.Result.html' },
  Vec: { chip: 'struct', kind: 'struct', origin: 'std::vec', sig: 'pub struct Vec<T>', doc: 'Contiguous, heap-allocated growable array type with O(1) indexed access and amortized O(1) push.', docsUrl: 'https://doc.rust-lang.org/std/vec/struct.Vec.html' },
  String: { chip: 'struct', kind: 'struct', origin: 'std::string', sig: 'pub struct String', doc: 'Owned, heap-allocated, growable UTF-8 encoded string.', docsUrl: 'https://doc.rust-lang.org/std/string/struct.String.html' },
  str: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive str (usually borrowed as &str)', doc: 'Dynamically sized UTF-8 string slice primitive.' },
  Box: { chip: 'struct', kind: 'struct', origin: 'std::boxed', sig: 'pub struct Box<T: ?Sized>', doc: 'Smart pointer for single-ownership heap allocation (also used for recursive types and `Box<dyn Trait>`).' },
  Arc: { chip: 'struct', kind: 'struct', origin: 'std::sync', sig: 'pub struct Arc<T: ?Sized>', doc: 'Thread-safe atomically reference-counted smart pointer for shared ownership across threads.', docsUrl: 'https://doc.rust-lang.org/std/sync/struct.Arc.html' },
  Rc: { chip: 'struct', kind: 'struct', origin: 'std::rc', sig: 'pub struct Rc<T: ?Sized>', doc: 'Single-threaded reference-counted smart pointer for shared ownership.' },
  Mutex: { chip: 'struct', kind: 'struct', origin: 'std::sync', sig: 'pub struct Mutex<T: ?Sized>', doc: 'Mutual exclusion primitive protecting shared data across threads (call `.lock()` to obtain a guard).', docsUrl: 'https://doc.rust-lang.org/std/sync/struct.Mutex.html' },
  RwLock: { chip: 'struct', kind: 'struct', origin: 'std::sync', sig: 'pub struct RwLock<T: ?Sized>', doc: 'Reader-writer lock allowing multiple concurrent readers or one exclusive writer.' },
  RefCell: { chip: 'struct', kind: 'struct', origin: 'std::cell', sig: 'pub struct RefCell<T: ?Sized>', doc: 'Mutable memory container with dynamically checked borrow rules at runtime (single-threaded).' },
  HashMap: { chip: 'struct', kind: 'struct', origin: 'std::collections', sig: 'pub struct HashMap<K, V, S = RandomState>', doc: 'Hash table mapping keys `K: Eq + Hash` to values `V` with O(1) average lookup.', docsUrl: 'https://doc.rust-lang.org/std/collections/struct.HashMap.html' },
  HashSet: { chip: 'struct', kind: 'struct', origin: 'std::collections', sig: 'pub struct HashSet<T, S = RandomState>', doc: 'Hash set storing unique values of type `T: Eq + Hash`.' },
  BTreeMap: { chip: 'struct', kind: 'struct', origin: 'std::collections', sig: 'pub struct BTreeMap<K, V>', doc: 'Sorted map implemented as a B-Tree (`K: Ord`) supporting range queries.' },
  Path: { chip: 'struct', kind: 'struct', origin: 'std::path', sig: 'pub struct Path', doc: 'Borrowed filesystem path slice (analogous to `&str` for `PathBuf`).' },
  PathBuf: { chip: 'struct', kind: 'struct', origin: 'std::path', sig: 'pub struct PathBuf', doc: 'Owned, mutable filesystem path buffer (analogous to `String` for `Path`).' },
  Cow: { chip: 'enum', kind: 'enum', origin: 'std::borrow', sig: "pub enum Cow<'a, B: ?Sized + ToOwned> { Borrowed(&'a B), Owned(B::Owned) }", doc: 'Clone-on-write smart pointer that avoids allocation when data is only read.' },
  Duration: { chip: 'struct', kind: 'struct', origin: 'std::time', sig: 'pub struct Duration', doc: 'Span of time with nanosecond precision (`Duration::from_millis(250)`).' },
  Iterator: { chip: 'trait', kind: 'trait', origin: 'std::iter', sig: 'pub trait Iterator { type Item; fn next(&mut self) -> Option<Self::Item>; }', doc: 'Core trait for lazy iteration with combinators (`map`, `filter`, `fold`, `collect`).' },
  Clone: { chip: 'trait', kind: 'trait', origin: 'std::clone', sig: 'pub trait Clone { fn clone(&self) -> Self; }', doc: 'Explicit value duplication trait.' },
  Copy: { chip: 'trait', kind: 'trait', origin: 'std::marker', sig: 'pub trait Copy: Clone {}', doc: 'Marker trait for types that can be duplicated cheaply via bitwise copy instead of moving.' },
  Debug: { chip: 'trait', kind: 'trait', origin: 'std::fmt', sig: 'pub trait Debug', doc: 'Programmer-facing formatting trait used by `{:?}` and `dbg!`.' },
  Display: { chip: 'trait', kind: 'trait', origin: 'std::fmt', sig: 'pub trait Display', doc: 'User-facing formatting trait used by `{}` and `.to_string()`.' },
  Send: { chip: 'trait', kind: 'trait', origin: 'std::marker', sig: 'pub unsafe auto trait Send {}', doc: 'Marker trait indicating ownership of a type can be safely transferred across thread boundaries.' },
  Sync: { chip: 'trait', kind: 'trait', origin: 'std::marker', sig: 'pub unsafe auto trait Sync {}', doc: 'Marker trait indicating `&T` can be safely shared between threads concurrently.' },
  usize: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive usize', doc: 'Pointer-sized unsigned integer (64-bit on 64-bit targets; used for indexing slices and collections).' },
  isize: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive isize', doc: 'Pointer-sized signed integer.' },
  i32: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive i32', doc: '32-bit signed integer (`-2,147,483,648` to `2,147,483,647`, default integer literal type).' },
  i64: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive i64', doc: '64-bit signed integer.' },
  u8: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive u8', doc: '8-bit unsigned integer (`0..=255`, byte).' },
  u32: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive u32', doc: '32-bit unsigned integer.' },
  u64: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive u64', doc: '64-bit unsigned integer.' },
  f32: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive f32', doc: '32-bit IEEE 754 single-precision floating-point number.' },
  f64: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive f64', doc: '64-bit IEEE 754 double-precision floating-point number (default float literal type).' },
  bool: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive bool', doc: 'Boolean primitive (`true` or `false`).' },
  Some: { chip: 'enum', kind: 'enum-member', origin: 'Option::Some', sig: 'Option::Some(T)', doc: 'Variant of `Option<T>` wrapping a present value.' },
  None: { chip: 'enum', kind: 'enum-member', origin: 'Option::None', sig: 'Option::None', doc: 'Variant of `Option<T>` representing no value.' },
  Ok: { chip: 'enum', kind: 'enum-member', origin: 'Result::Ok', sig: 'Result::Ok(T)', doc: 'Success variant of `Result<T, E>`.' },
  Err: { chip: 'enum', kind: 'enum-member', origin: 'Result::Err', sig: 'Result::Err(E)', doc: 'Error variant of `Result<T, E>`.' }
}

const PYTHON_STDLIB: Record<string, StdlibEntry> = {
  // ── Python Standard Library Modules (Deep Curated Reference + Drill-Down Members!) ──
  asyncio: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'asyncio',
    sig: 'module asyncio',
    doc: 'Python\'s built-in asynchronous I/O framework for writing single-threaded concurrent code using `async`/`await` coroutines, event loops, tasks, streams, queues, subprocesses, and synchronization primitives.',
    exports: [
      { name: 'run', target: 'asyncio.run', kind: 'function', summary: 'Run main coroutine and manage event loop lifecycle' },
      { name: 'gather', target: 'asyncio.gather', kind: 'function', summary: 'Run awaitables concurrently and collect results' },
      { name: 'create_task', target: 'asyncio.create_task', kind: 'function', summary: 'Schedule coroutine as a concurrent Task' },
      { name: 'TaskGroup', target: 'asyncio.TaskGroup', kind: 'class', summary: 'Structured concurrency task group (3.11+)' },
      { name: 'sleep', target: 'asyncio.sleep', kind: 'function', summary: 'Non-blocking coroutine delay' },
      { name: 'wait_for', target: 'asyncio.wait_for', kind: 'function', summary: 'Await with a timeout' },
      { name: 'timeout', target: 'asyncio.timeout', kind: 'function', summary: 'Async timeout context manager (3.11+)' },
      { name: 'to_thread', target: 'asyncio.to_thread', kind: 'function', summary: 'Offload blocking sync function to worker thread' },
      { name: 'Queue', target: 'asyncio.Queue', kind: 'class', summary: 'Async FIFO producer/consumer queue' },
      { name: 'Lock', target: 'asyncio.Lock', kind: 'class', summary: 'Async mutex lock' },
      { name: 'Semaphore', target: 'asyncio.Semaphore', kind: 'class', summary: 'Bounded concurrency semaphore' },
      { name: 'Event', target: 'asyncio.Event', kind: 'class', summary: 'Async event notification flag' },
      { name: 'create_subprocess_exec', target: 'asyncio.create_subprocess_exec', kind: 'function', summary: 'Spawn async subprocess' }
    ],
    example: 'import asyncio\n\nasync def main() -> None:\n    async with asyncio.TaskGroup() as tg:\n        t1 = tg.create_task(fetch("a"))\n        t2 = tg.create_task(fetch("b"))\n    print(t1.result(), t2.result())\n\nasyncio.run(main())',
    docsUrl: 'https://docs.python.org/3/library/asyncio.html'
  },
  'asyncio.run': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'def asyncio.run(main: Coroutine[Any, Any, T], *, debug: bool | None = None, loop_factory: Callable[[], AbstractEventLoop] | None = None) -> T',
    doc: 'Executes the coroutine `main`, automatically creating a new event loop, running `main` until completion, cancelling lingering tasks, and closing the loop cleanly.',
    params: [
      { name: 'main', type: 'Coroutine[..., T]', doc: 'Top-level entry-point coroutine to execute' },
      { name: 'debug', type: 'bool | None', defaultValue: 'None', doc: 'Enable asyncio event loop debug mode (slow callback warnings)' },
      { name: 'loop_factory', type: 'Callable | None', defaultValue: 'None', doc: 'Optional custom loop factory (Python 3.12+)' }
    ],
    returns: 'The return value `T` of the `main` coroutine',
    throws: '`RuntimeError` if called when another asyncio event loop is already running in the same thread',
    example: 'result = asyncio.run(main())',
    docsUrl: 'https://docs.python.org/3/library/asyncio-runner.html#asyncio.run'
  },
  'asyncio.gather': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'def asyncio.gather(*aws: Awaitable[Any], return_exceptions: bool = False) -> Future[list[Any]]',
    doc: 'Runs multiple awaitables concurrently and returns a list of their results in the exact order they were passed.',
    params: [
      { name: '*aws', type: 'Awaitable[Any]', doc: 'Coroutines, Tasks, or Futures to schedule concurrently' },
      { name: 'return_exceptions', type: 'bool', defaultValue: 'False', doc: 'If `True`, exceptions are returned as items in the result list instead of raising immediately' }
    ],
    returns: '`list` of results aligned with `*aws`',
    example: 'user, prefs = await asyncio.gather(get_user(uid), get_prefs(uid))',
    docsUrl: 'https://docs.python.org/3/library/asyncio-task.html#asyncio.gather'
  },
  'asyncio.create_task': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'def asyncio.create_task(coro: Coroutine[Any, Any, T], *, name: str | None = None, context: Context | None = None) -> Task[T]',
    doc: 'Wraps a coroutine in a `Task` and schedules its execution immediately on the running event loop.',
    params: [
      { name: 'coro', type: 'Coroutine[..., T]', doc: 'Coroutine to schedule in the background' },
      { name: 'name', type: 'str | None', defaultValue: 'None', doc: 'Optional human-readable task name for debugging' }
    ],
    returns: '`asyncio.Task[T]` handle (await, cancel, or inspect result; callers must retain a strong reference until completion)',
    docsUrl: 'https://docs.python.org/3/library/asyncio-task.html#asyncio.create_task'
  },
  'asyncio.TaskGroup': {
    chip: 'class', kind: 'class', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'class asyncio.TaskGroup',
    doc: 'Structured concurrency async context manager (Python 3.11+). Waits for all tasks created with `tg.create_task(...)` on exit and cancels remaining tasks if any raises an error.',
    throws: '`ExceptionGroup` if one or more child tasks fail',
    example: 'async with asyncio.TaskGroup() as tg:\n    a = tg.create_task(step_one())\n    b = tg.create_task(step_two())',
    docsUrl: 'https://docs.python.org/3/library/asyncio-task.html#task-groups'
  },
  'asyncio.sleep': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'async def asyncio.sleep(delay: float, result: T = None) -> T',
    doc: 'Suspends the current coroutine for `delay` seconds without blocking the event loop. `await asyncio.sleep(0)` yields control to other scheduled tasks.',
    params: [
      { name: 'delay', type: 'float', doc: 'Duration in seconds' },
      { name: 'result', type: 'T', defaultValue: 'None', doc: 'Optional value returned when sleep completes' }
    ],
    docsUrl: 'https://docs.python.org/3/library/asyncio-task.html#asyncio.sleep'
  },
  'asyncio.wait_for': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'async def asyncio.wait_for(aw: Awaitable[T], timeout: float | None) -> T',
    doc: 'Waits for `aw` to complete within `timeout` seconds, cancelling the task and raising `TimeoutError` if the deadline expires.',
    params: [
      { name: 'aw', type: 'Awaitable[T]', doc: 'Coroutine or Task to await' },
      { name: 'timeout', type: 'float | None', doc: 'Maximum wait seconds (`None` disables timeout)' }
    ],
    throws: '`TimeoutError` (alias `asyncio.TimeoutError`) if the timeout elapses',
    docsUrl: 'https://docs.python.org/3/library/asyncio-task.html#asyncio.wait_for'
  },
  'asyncio.timeout': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'def asyncio.timeout(delay: float | None) -> Timeout',
    doc: 'Async context manager (Python 3.11+) that cancels its body and raises `TimeoutError` if execution exceeds `delay` seconds.',
    example: 'async with asyncio.timeout(10):\n    data = await fetch_stream()',
    docsUrl: 'https://docs.python.org/3/library/asyncio-task.html#timeouts'
  },
  'asyncio.to_thread': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'async def asyncio.to_thread(func: Callable[P, R], *args: P.args, **kwargs: P.kwargs) -> R',
    doc: 'Asynchronously executes a synchronous/blocking function in the default thread pool executor without stalling the event loop.',
    example: 'raw = await asyncio.to_thread(Path("huge.json").read_text, encoding="utf-8")',
    docsUrl: 'https://docs.python.org/3/library/asyncio-task.html#asyncio.to_thread'
  },
  'asyncio.Queue': {
    chip: 'class', kind: 'class', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'class asyncio.Queue[T](maxsize: int = 0)',
    doc: 'Async FIFO queue for producer/consumer pipelines (`await q.put(item)`, `item = await q.get()`, `q.task_done()`, `await q.join()`).',
    params: [{ name: 'maxsize', type: 'int', defaultValue: '0', doc: 'Upper bound on items (`0` = unbounded)' }],
    docsUrl: 'https://docs.python.org/3/library/asyncio-queue.html'
  },
  'asyncio.Lock': {
    chip: 'class', kind: 'class', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'class asyncio.Lock',
    doc: 'Mutual exclusion lock for asyncio tasks (not thread-safe). Acquire with `async with lock:`.',
    docsUrl: 'https://docs.python.org/3/library/asyncio-sync.html#asyncio.Lock'
  },
  'asyncio.Semaphore': {
    chip: 'class', kind: 'class', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'class asyncio.Semaphore(value: int = 1)',
    doc: 'Limits how many coroutines may enter a critical section simultaneously (ideal for rate-limiting concurrent HTTP requests).',
    example: 'sem = asyncio.Semaphore(8)\nasync with sem:\n    await fetch(url)',
    docsUrl: 'https://docs.python.org/3/library/asyncio-sync.html#asyncio.Semaphore'
  },
  'asyncio.Event': {
    chip: 'class', kind: 'class', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'class asyncio.Event',
    doc: 'Synchronization flag allowing multiple tasks to `await event.wait()` until another task calls `event.set()`.',
    docsUrl: 'https://docs.python.org/3/library/asyncio-sync.html#asyncio.Event'
  },
  'asyncio.create_subprocess_exec': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · asyncio', moduleName: 'asyncio',
    sig: 'async def asyncio.create_subprocess_exec(program, *args, stdin=None, stdout=None, stderr=None, **kwds) -> Process',
    doc: 'Asynchronously launches a child process without shell interpolation and returns an `asyncio.subprocess.Process` handle.',
    docsUrl: 'https://docs.python.org/3/library/asyncio-subprocess.html'
  },
  os: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'os',
    sig: '(module) os',
    doc: 'Portable operating system interface exposing process environment variables (`os.environ`), filesystem and descriptor operations, directory traversal, and child-process management across POSIX and Windows.',
    exports: [
      { name: 'environ', target: 'os.environ', kind: 'variable', signature: 'os._Environ[str]', summary: 'Mutable mapping of current process environment variables' },
      { name: 'getenv', target: 'os.getenv', kind: 'function', signature: '(key: str, default: str | None = None) -> str | None', summary: 'Return environment variable value or default' },
      { name: 'path', target: 'os.path', kind: 'module', signature: 'module posixpath | ntpath', summary: 'OS-specific pathname manipulation functions' },
      { name: 'getcwd', target: 'os.getcwd', kind: 'function', signature: '() -> str', summary: 'Return current working directory path' },
      { name: 'makedirs', target: 'os.makedirs', kind: 'function', signature: '(name, mode=0o777, exist_ok=False) -> None', summary: 'Create directory and intermediate parents' },
      { name: 'walk', target: 'os.walk', kind: 'function', signature: '(top, topdown=True, ...) -> Iterator[...]', summary: 'Recursively yield directory tree tuples' },
      { name: 'listdir', target: 'os.listdir', kind: 'function', signature: '(path=".") -> list[str]', summary: 'List entry names in a directory' },
      { name: 'cpu_count', target: 'os.cpu_count', kind: 'function', signature: '() -> int | None', summary: 'Return number of logical CPUs' }
    ],
    example: 'import os\ntoken = os.getenv("API_TOKEN", "")\nos.makedirs("build/out", exist_ok=True)',
    docsUrl: 'https://docs.python.org/3/library/os.html'
  },
  'os.environ': {
    chip: 'var', kind: 'variable', origin: 'Python stdlib · os', moduleName: 'os',
    sig: '(variable) os.environ: os._Environ[str]',
    doc: 'Process-wide `MutableMapping[str, str]` representing the current environment variables. Mutations update the OS environment directly and are inherited by child processes.',
    exports: [
      { name: 'get', target: 'os.environ.get', kind: 'method', signature: '(key: str, default: _T = None) -> str | _T', summary: 'Return value for key if present, else default' },
      { name: 'pop', target: 'os.environ.pop', kind: 'method', signature: '(key: str, default: _T = ...) -> str | _T', summary: 'Remove key from environment and return its value' },
      { name: 'setdefault', target: 'os.environ.setdefault', kind: 'method', signature: '(key: str, default: str) -> str', summary: 'Insert key with default if absent and return value' },
      { name: 'update', target: 'os.environ.update', kind: 'method', signature: '(m: Mapping[str, str], **kwargs: str) -> None', summary: 'Update environment with key/value pairs' },
      { name: 'keys', target: 'os.environ.keys', kind: 'method', signature: '() -> KeysView[str]', summary: 'Return view of environment variable names' },
      { name: 'items', target: 'os.environ.items', kind: 'method', signature: '() -> ItemsView[str, str]', summary: 'Return view of (name, value) pairs' },
      { name: 'copy', target: 'os.environ.copy', kind: 'method', signature: '() -> dict[str, str]', summary: 'Return a shallow dict copy of the environment' }
    ],
    docsUrl: 'https://docs.python.org/3/library/os.html#os.environ'
  },
  'os.getcwd': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os', moduleName: 'os',
    sig: 'def os.getcwd() -> str',
    doc: 'Returns a string representing the current working directory of the process.'
  },
  'os.listdir': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os', moduleName: 'os',
    sig: 'def os.listdir(path: StrOrBytesPath = ".") -> list[str]',
    doc: 'Returns a list of entry names in the directory given by `path`, excluding `.` and `..`.'
  },
  'os.cpu_count': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os', moduleName: 'os',
    sig: 'def os.cpu_count() -> int | None',
    doc: 'Returns the number of logical CPUs in the system, or `None` if undetermined.'
  },
  'os.getenv': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os', moduleName: 'os',
    sig: 'def os.getenv(key: str, default: str | None = None) -> str | None',
    doc: 'Returns the value of environment variable `key` if present, otherwise returns `default`.',
    params: [
      { name: 'key', type: 'str', doc: 'Environment variable name' },
      { name: 'default', type: 'str | None', defaultValue: 'None', doc: 'Fallback value if unset' }
    ]
  },
  'os.makedirs': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os', moduleName: 'os',
    sig: 'def os.makedirs(name: StrOrBytesPath, mode: int = 0o777, exist_ok: bool = False) -> None',
    doc: 'Recursive directory creation function (`mkdir -p`). Pass `exist_ok=True` to avoid raising `FileExistsError`.'
  },
  'os.walk': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os', moduleName: 'os',
    sig: 'def os.walk(top: PathLike, topdown: bool = True, followlinks: bool = False) -> Iterator[tuple[str, list[str], list[str]]]',
    doc: 'Recursively yields `(dirpath, dirnames, filenames)` tuples for every directory in the tree rooted at `top`.'
  },
  'os.path': {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib · os', moduleName: 'os.path',
    sig: '(module) os.path',
    doc: 'Platform-specific pathname manipulation module (`posixpath` on Unix/macOS, `ntpath` on Windows) for joining, splitting, normalizing, and querying filesystem paths.',
    exports: [
      { name: 'join', target: 'os.path.join', kind: 'function', signature: '(path, *paths) -> str', summary: 'Join path components intelligently' },
      { name: 'dirname', target: 'os.path.dirname', kind: 'function', signature: '(p) -> str', summary: 'Return directory component of path' },
      { name: 'basename', target: 'os.path.basename', kind: 'function', signature: '(p) -> str', summary: 'Return final path component' },
      { name: 'abspath', target: 'os.path.abspath', kind: 'function', signature: '(path) -> str', summary: 'Return normalized absolutized path' },
      { name: 'exists', target: 'os.path.exists', kind: 'function', signature: '(path) -> bool', summary: 'Return True if path refers to existing entry' },
      { name: 'isfile', target: 'os.path.isfile', kind: 'function', signature: '(path) -> bool', summary: 'Return True if path is an existing regular file' },
      { name: 'isdir', target: 'os.path.isdir', kind: 'function', signature: '(path) -> bool', summary: 'Return True if path is an existing directory' },
      { name: 'splitext', target: 'os.path.splitext', kind: 'function', signature: '(p) -> tuple[str, str]', summary: 'Split pathname into (root, ext) pair' }
    ],
    docsUrl: 'https://docs.python.org/3/library/os.path.html'
  },
  'os.path.join': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.join(path: str, *paths: str) -> str',
    doc: 'Joins one or more path segments using the OS directory separator. If a subsequent segment is absolute, all previous segments are discarded.',
    params: [
      { name: 'path', type: 'StrOrBytesPath', doc: 'Base path segment' },
      { name: '*paths', type: 'StrOrBytesPath', doc: 'Additional segments to append' }
    ],
    returns: '`str` — Combined pathname',
    docsUrl: 'https://docs.python.org/3/library/os.path.html#os.path.join'
  },
  'os.path.dirname': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.dirname(p: StrOrBytesPath) -> str',
    doc: 'Returns the directory name of pathname `p` (the first element of `os.path.split(p)`).',
    params: [{ name: 'p', type: 'StrOrBytesPath', doc: 'Input filesystem path' }],
    returns: '`str` — Parent directory component',
    docsUrl: 'https://docs.python.org/3/library/os.path.html#os.path.dirname'
  },
  'os.path.basename': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.basename(p: StrOrBytesPath) -> str',
    doc: 'Returns the final component of pathname `p` (the second element of `os.path.split(p)`).',
    params: [{ name: 'p', type: 'StrOrBytesPath', doc: 'Input filesystem path' }],
    returns: '`str` — Base filename or empty string if `p` ends with a separator',
    docsUrl: 'https://docs.python.org/3/library/os.path.html#os.path.basename'
  },
  'os.path.abspath': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.abspath(path: StrOrBytesPath) -> str',
    doc: 'Returns a normalized absolutized version of pathname `path` relative to `os.getcwd()`.',
    returns: '`str` — Absolute normalized path'
  },
  'os.path.realpath': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.realpath(path: StrOrBytesPath, *, strict: bool = False) -> str',
    doc: 'Returns the canonical path of the specified filename, eliminating any symbolic links encountered in the path.',
    returns: '`str` — Canonical resolved path'
  },
  'os.path.normpath': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.normpath(path: StrOrBytesPath) -> str',
    doc: 'Normalizes a pathname by collapsing redundant separators and up-level references (`A//B`, `A/./B`, `A/foo/../B`).',
    returns: '`str` — Normalized path'
  },
  'os.path.relpath': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.relpath(path: StrOrBytesPath, start: StrOrBytesPath | None = None) -> str',
    doc: 'Returns a relative filepath to `path` from the current directory or from optional `start` directory.',
    returns: '`str` — Relative path'
  },
  'os.path.exists': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.exists(path: FileDescriptorOrPath) -> bool',
    doc: 'Returns `True` if `path` refers to an existing path or open file descriptor; returns `False` for broken symbolic links.',
    returns: '`bool`'
  },
  'os.path.isfile': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.isfile(path: StrOrBytesPath) -> bool',
    doc: 'Returns `True` if `path` is an existing regular file (follows symbolic links).',
    returns: '`bool`'
  },
  'os.path.isdir': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.isdir(s: StrOrBytesPath) -> bool',
    doc: 'Returns `True` if `s` is an existing directory (follows symbolic links).',
    returns: '`bool`'
  },
  'os.path.isabs': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.isabs(s: StrOrBytesPath) -> bool',
    doc: 'Returns `True` if `s` is an absolute pathname.',
    returns: '`bool`'
  },
  'os.path.split': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.split(p: StrOrBytesPath) -> tuple[str, str]',
    doc: 'Splits pathname `p` into a pair `(head, tail)` where `tail` is the last path component and `head` is everything leading up to it.',
    returns: '`tuple[str, str]`'
  },
  'os.path.splitext': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.splitext(p: StrOrBytesPath) -> tuple[str, str]',
    doc: 'Splits pathname `p` into `(root, ext)` such that `root + ext == p` and `ext` begins with `.` or is empty.',
    returns: '`tuple[str, str]`'
  },
  'os.path.expanduser': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.expanduser(path: StrOrBytesPath) -> str',
    doc: 'Replaces a leading `~` or `~user` component with the corresponding user home directory path.',
    returns: '`str`'
  },
  'os.path.expandvars': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.expandvars(path: StrOrBytesPath) -> str',
    doc: 'Expands environment variable substrings of the form `$name`, `${name}`, or `%name%` (on Windows).',
    returns: '`str`'
  },
  'os.path.getsize': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · os.path', moduleName: 'os.path',
    sig: 'def os.path.getsize(filename: StrOrBytesPath) -> int',
    doc: 'Returns the size, in bytes, of `filename`.',
    throws: '`OSError` if the file does not exist or is inaccessible',
    returns: '`int`'
  },
  'urllib.parse.urljoin': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · urllib.parse', moduleName: 'urllib.parse',
    sig: 'def urllib.parse.urljoin(base: str, url: str, allow_fragments: bool = True) -> str',
    doc: 'Constructs a full ("absolute") URL by combining a base URL (`base`) with another URL (`url`) according to RFC 3986 resolution rules.',
    params: [
      { name: 'base', type: 'str', doc: 'Base absolute URL' },
      { name: 'url', type: 'str', doc: 'Relative or absolute URL to resolve against `base`' },
      { name: 'allow_fragments', type: 'bool', defaultValue: 'True', doc: 'Whether to preserve `#fragment` identifiers' }
    ],
    returns: '`str` — Resolved URL',
    docsUrl: 'https://docs.python.org/3/library/urllib.parse.html#urllib.parse.urljoin'
  },
  'urllib.parse.urlparse': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · urllib.parse', moduleName: 'urllib.parse',
    sig: 'def urllib.parse.urlparse(urlstring: str, scheme: str = "", allow_fragments: bool = True) -> ParseResult',
    doc: 'Parses a URL into six components: `(scheme, netloc, path, params, query, fragment)`.',
    returns: '`urllib.parse.ParseResult`'
  },
  'urllib.parse.urlencode': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · urllib.parse', moduleName: 'urllib.parse',
    sig: 'def urllib.parse.urlencode(query: Mapping | Sequence[tuple], doseq: bool = False) -> str',
    doc: 'Converts a mapping object or sequence of two-element tuples into a percent-encoded URL query string.',
    returns: '`str`'
  },
  'urllib.parse.quote': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · urllib.parse', moduleName: 'urllib.parse',
    sig: 'def urllib.parse.quote(string: str, safe: str = "/", encoding: str | None = None) -> str',
    doc: 'Replaces special characters in `string` using the `%xx` percent-encoding escape; characters in `safe` are left unencoded.',
    returns: '`str`'
  },
  'urllib.parse.parse_qs': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · urllib.parse', moduleName: 'urllib.parse',
    sig: 'def urllib.parse.parse_qs(qs: str, keep_blank_values: bool = False, strict_parsing: bool = False) -> dict[str, list[str]]',
    doc: 'Parses a URL query string and returns a dictionary mapping each parameter name to a list of decoded values.',
    returns: '`dict[str, list[str]]`'
  },
  sys: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'sys',
    sig: 'module sys',
    doc: 'Access to Python interpreter runtime state, CLI arguments, import search path, standard streams, and exit handling.',
    exports: [
      { name: 'argv', target: 'sys.argv', kind: 'variable' },
      { name: 'exit', target: 'sys.exit', kind: 'function' },
      { name: 'path', kind: 'variable' },
      { name: 'stdin', kind: 'variable' },
      { name: 'stdout', kind: 'variable' },
      { name: 'stderr', kind: 'variable' },
      { name: 'platform', kind: 'variable' },
      { name: 'version_info', kind: 'variable' }
    ],
    example: 'import sys\nif sys.version_info < (3, 11):\n    sys.exit("Python 3.11+ required")',
    docsUrl: 'https://docs.python.org/3/library/sys.html'
  },
  'sys.argv': { chip: 'var', kind: 'variable', origin: 'Python stdlib · sys', moduleName: 'sys', sig: 'sys.argv: list[str]', doc: 'Command-line arguments passed to the Python script (`sys.argv[0]` is the script path).' },
  'sys.exit': { chip: 'fn', kind: 'function', origin: 'Python stdlib · sys', moduleName: 'sys', sig: 'def sys.exit(status: int | str | None = None) -> NoReturn', doc: 'Exits the interpreter by raising `SystemExit` (`0` = success, non-zero int or error string = failure).' },
  pathlib: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'pathlib',
    sig: 'module pathlib',
    doc: 'Object-oriented filesystem paths with clean `/` joining, encoding-aware file I/O, globbing, and cross-platform semantics.',
    exports: [
      { name: 'Path', target: 'Path', kind: 'class' },
      { name: 'PurePath', kind: 'class' },
      { name: 'PurePosixPath', kind: 'class' },
      { name: 'PureWindowsPath', kind: 'class' }
    ],
    example: 'from pathlib import Path\nfor f in Path("src").rglob("*.py"):\n    print(f.name, f.stat().st_size)',
    docsUrl: 'https://docs.python.org/3/library/pathlib.html'
  },
  Path: {
    chip: 'class', kind: 'class', origin: 'Python stdlib · pathlib', moduleName: 'pathlib',
    sig: 'class pathlib.Path(*pathsegments: str | PathLike)',
    doc: 'Concrete OS-appropriate filesystem path supporting `/` composition, `.read_text()`, `.write_text()`, `.exists()`, `.mkdir(parents=True, exist_ok=True)`, `.glob()`, and `.resolve()`.',
    exports: [
      { name: 'read_text', kind: 'method' },
      { name: 'write_text', kind: 'method' },
      { name: 'mkdir', kind: 'method' },
      { name: 'glob', kind: 'method' },
      { name: 'rglob', kind: 'method' },
      { name: 'resolve', kind: 'method' }
    ],
    example: 'cfg = (Path(__file__).parent / "config.toml").read_text(encoding="utf-8")',
    docsUrl: 'https://docs.python.org/3/library/pathlib.html#pathlib.Path'
  },
  'pathlib.Path': {
    chip: 'class', kind: 'class', origin: 'Python stdlib · pathlib', moduleName: 'pathlib',
    sig: 'class pathlib.Path(*pathsegments: str | PathLike)',
    doc: 'Concrete OS-appropriate filesystem path supporting `/` composition, `.read_text()`, `.write_text()`, `.exists()`, `.mkdir()`, and `.rglob()`.',
    example: 'p = Path(__file__).parent / "config.toml"',
    docsUrl: 'https://docs.python.org/3/library/pathlib.html#pathlib.Path'
  },
  typing: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'typing',
    sig: 'module typing',
    doc: 'Runtime support for Python static type hints: generics, protocols, typed dicts, literals, callables, overloads, and structural typing.',
    exports: [
      { name: 'Any', target: 'Any', kind: 'type' },
      { name: 'Optional', target: 'Optional', kind: 'type' },
      { name: 'Callable', target: 'Callable', kind: 'type' },
      { name: 'Literal', target: 'Literal', kind: 'type' },
      { name: 'TypedDict', target: 'TypedDict', kind: 'class' },
      { name: 'Protocol', target: 'Protocol', kind: 'class' },
      { name: 'TypeVar', kind: 'class' },
      { name: 'Annotated', kind: 'type' },
      { name: 'Final', kind: 'type' }
    ],
    docsUrl: 'https://docs.python.org/3/library/typing.html'
  },
  Optional: { chip: 'type', kind: 'type', origin: 'Python stdlib · typing', moduleName: 'typing', sig: 'Optional[T]  # equivalent to T | None', doc: 'Type annotation indicating a value of type `T` or `None`.' },
  Any: { chip: 'type', kind: 'type', origin: 'Python stdlib · typing', moduleName: 'typing', sig: 'typing.Any', doc: 'Special dynamic type compatible with every type in static type checkers (disables type checking for that value).' },
  Callable: { chip: 'type', kind: 'type', origin: 'collections.abc / typing', moduleName: 'typing', sig: 'Callable[[Arg1, Arg2], ReturnType]', doc: 'Type annotation for functions and callable objects.' },
  Literal: { chip: 'type', kind: 'type', origin: 'Python stdlib · typing', moduleName: 'typing', sig: "Literal['read', 'write'] | Literal[1, 2]", doc: 'Constrains a parameter or variable to specific literal values.' },
  TypedDict: { chip: 'class', kind: 'class', origin: 'Python stdlib · typing', moduleName: 'typing', sig: 'class MyDict(TypedDict, total=True): ...', doc: 'Declares a dictionary type with a fixed set of string keys and distinct per-key value types.' },
  Protocol: { chip: 'class', kind: 'class', origin: 'Python stdlib · typing', moduleName: 'typing', sig: 'class SupportsClose(Protocol): def close(self) -> None: ...', doc: 'Structural subtyping ("static duck typing") base class checked without explicit inheritance.' },
  dataclasses: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'dataclasses',
    sig: 'module dataclasses',
    doc: 'Generates boilerplate special methods (`__init__`, `__repr__`, `__eq__`, ordering, immutability, `__slots__`) from class field annotations.',
    exports: [
      { name: 'dataclass', target: '@dataclass', kind: 'decorator' },
      { name: 'field', target: 'dataclasses.field', kind: 'function' },
      { name: 'asdict', kind: 'function' },
      { name: 'replace', kind: 'function' },
      { name: 'fields', kind: 'function' }
    ],
    example: 'from dataclasses import dataclass, field\n\n@dataclass(slots=True)\nclass Point:\n    x: float\n    y: float\n    tags: list[str] = field(default_factory=list)',
    docsUrl: 'https://docs.python.org/3/library/dataclasses.html'
  },
  'dataclasses.field': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · dataclasses', moduleName: 'dataclasses',
    sig: 'def field(*, default=MISSING, default_factory=MISSING, init=True, repr=True, compare=True, kw_only=MISSING)',
    doc: 'Customizes individual `@dataclass` field behavior. Always use `default_factory=list` / `dict` instead of mutable default values!'
  },
  json: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'json',
    sig: 'module json',
    doc: 'RFC 8259 JSON encoder and decoder supporting strings (`loads`/`dumps`) and file streams (`load`/`dump`).',
    exports: [
      { name: 'loads', target: 'json.loads', kind: 'function' },
      { name: 'dumps', target: 'json.dumps', kind: 'function' },
      { name: 'load', kind: 'function' },
      { name: 'dump', kind: 'function' },
      { name: 'JSONDecodeError', kind: 'class' }
    ],
    example: 'import json\ndata = json.loads(raw_text)\nout = json.dumps(data, indent=2, ensure_ascii=False)',
    docsUrl: 'https://docs.python.org/3/library/json.html'
  },
  'json.loads': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · json', moduleName: 'json',
    sig: 'def json.loads(s: str | bytes, *, object_hook=None, parse_float=None) -> Any',
    doc: 'Deserializes a JSON string or UTF-8 bytes into Python dicts, lists, strings, ints, floats, bools, or `None`.',
    throws: '`json.JSONDecodeError` on malformed JSON input'
  },
  'json.dumps': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · json', moduleName: 'json',
    sig: 'def json.dumps(obj: Any, *, indent: int | str | None = None, ensure_ascii: bool = True, sort_keys: bool = False, default=None) -> str',
    doc: 'Serializes a Python object to a JSON string. Pass `ensure_ascii=False` to preserve UTF-8/CJK characters directly.'
  },
  re: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 're',
    sig: 'module re',
    doc: 'Regular expression matching, searching, splitting, and substitution (`search`, `match`, `fullmatch`, `findall`, `finditer`, `sub`, `compile`).',
    exports: [
      { name: 'search', target: 're.search', kind: 'function' },
      { name: 'match', kind: 'function' },
      { name: 'fullmatch', kind: 'function' },
      { name: 'findall', kind: 'function' },
      { name: 'sub', target: 're.sub', kind: 'function' },
      { name: 'compile', target: 're.compile', kind: 'function' }
    ],
    example: 'import re\nm = re.search(r"v(?P<major>\\d+)\\.(?P<minor>\\d+)", text)',
    docsUrl: 'https://docs.python.org/3/library/re.html'
  },
  're.search': { chip: 'fn', kind: 'function', origin: 'Python stdlib · re', moduleName: 're', sig: 'def re.search(pattern: str, string: str, flags: int = 0) -> re.Match[str] | None', doc: 'Scans through `string` looking for the first location where `pattern` produces a match.' },
  're.sub': { chip: 'fn', kind: 'function', origin: 'Python stdlib · re', moduleName: 're', sig: 'def re.sub(pattern: str, repl: str | Callable, string: str, count: int = 0, flags: int = 0) -> str', doc: 'Replaces leftmost non-overlapping occurrences of `pattern` in `string` with `repl`.' },
  're.compile': { chip: 'fn', kind: 'function', origin: 'Python stdlib · re', moduleName: 're', sig: 'def re.compile(pattern: str, flags: int = 0) -> re.Pattern[str]', doc: 'Compiles a regex pattern into a reusable `Pattern` object for repeated matching.' },
  subprocess: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'subprocess',
    sig: 'module subprocess',
    doc: 'Spawns new processes, connects to their stdin/stdout/stderr pipes, and obtains their return codes.',
    exports: [
      { name: 'run', target: 'subprocess.run', kind: 'function' },
      { name: 'Popen', kind: 'class' },
      { name: 'CompletedProcess', kind: 'class' },
      { name: 'CalledProcessError', kind: 'class' },
      { name: 'PIPE', kind: 'constant' }
    ],
    example: 'import subprocess\nres = subprocess.run(["git", "status", "-sb"], capture_output=True, text=True, check=True)',
    docsUrl: 'https://docs.python.org/3/library/subprocess.html'
  },
  'subprocess.run': {
    chip: 'fn', kind: 'function', origin: 'Python stdlib · subprocess', moduleName: 'subprocess',
    sig: 'def subprocess.run(args: Sequence[str], *, capture_output: bool = False, text: bool = False, timeout: float | None = None, check: bool = False, cwd=None) -> CompletedProcess',
    doc: 'Recommended high-level API to execute a command, wait for completion, and return a `CompletedProcess` instance.',
    params: [
      { name: 'args', type: 'Sequence[str]', doc: 'Executable and arguments list (e.g. `["python", "-V"]`)' },
      { name: 'capture_output', type: 'bool', defaultValue: 'False', doc: 'Capture both stdout and stderr' },
      { name: 'text', type: 'bool', defaultValue: 'False', doc: 'Decode streams as `str` instead of `bytes`' },
      { name: 'check', type: 'bool', defaultValue: 'False', doc: 'Raise `CalledProcessError` if exit code is non-zero' }
    ],
    throws: '`CalledProcessError` when `check=True` and exit code != 0; `TimeoutExpired` on timeout'
  },
  collections: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'collections',
    sig: 'module collections',
    doc: 'High-performance specialized container datatypes complementing built-in `dict`, `list`, `set`, and `tuple`.',
    exports: [
      { name: 'defaultdict', target: 'collections.defaultdict', kind: 'class' },
      { name: 'Counter', target: 'collections.Counter', kind: 'class' },
      { name: 'deque', target: 'collections.deque', kind: 'class' },
      { name: 'namedtuple', kind: 'function' },
      { name: 'OrderedDict', kind: 'class' },
      { name: 'ChainMap', kind: 'class' }
    ],
    docsUrl: 'https://docs.python.org/3/library/collections.html'
  },
  'collections.defaultdict': { chip: 'class', kind: 'class', origin: 'Python stdlib · collections', moduleName: 'collections', sig: 'class defaultdict[K, V](default_factory: Callable[[], V] | None = None)', doc: 'Dict subclass that calls `default_factory()` automatically to supply missing keys (e.g. `defaultdict(list)`).' },
  'collections.Counter': { chip: 'class', kind: 'class', origin: 'Python stdlib · collections', moduleName: 'collections', sig: 'class Counter[T](iterable=None)', doc: 'Dict subclass for counting hashable objects with `.most_common(n)` and multiset arithmetic (`+`, `-`, `&`, `|`).' },
  'collections.deque': { chip: 'class', kind: 'class', origin: 'Python stdlib · collections', moduleName: 'collections', sig: 'class deque[T](iterable=(), maxlen: int | None = None)', doc: 'Double-ended queue with O(1) `append`, `appendleft`, `pop`, `popleft`, and optional fixed-size ring buffer (`maxlen`).' },
  itertools: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'itertools',
    sig: 'module itertools',
    doc: 'Memory-efficient iterator building blocks (`chain`, `islice`, `groupby`, `product`, `combinations`, `permutations`, `batched`, `accumulate`, `cycle`).',
    exports: [
      { name: 'chain', kind: 'function' },
      { name: 'islice', kind: 'function' },
      { name: 'groupby', kind: 'function' },
      { name: 'product', kind: 'function' },
      { name: 'batched', kind: 'function' }
    ],
    docsUrl: 'https://docs.python.org/3/library/itertools.html'
  },
  functools: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'functools',
    sig: 'module functools',
    doc: 'Higher-order functions and callable utilities (`lru_cache`, `cache`, `partial`, `wraps`, `reduce`, `singledispatch`, `cached_property`).',
    exports: [
      { name: 'lru_cache', target: '@lru_cache', kind: 'decorator' },
      { name: 'cache', target: '@cache', kind: 'decorator' },
      { name: 'wraps', target: '@wraps', kind: 'decorator' },
      { name: 'partial', kind: 'class' },
      { name: 'reduce', kind: 'function' },
      { name: 'cached_property', kind: 'decorator' }
    ],
    docsUrl: 'https://docs.python.org/3/library/functools.html'
  },
  logging: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'logging',
    sig: 'module logging',
    doc: 'Flexible hierarchical event logging framework with log levels (`DEBUG`..`CRITICAL`), handlers, formatters, and filters.',
    exports: [
      { name: 'getLogger', target: 'logging.getLogger', kind: 'function' },
      { name: 'basicConfig', kind: 'function' },
      { name: 'Logger', kind: 'class' },
      { name: 'StreamHandler', kind: 'class' }
    ],
    example: 'import logging\nlog = logging.getLogger(__name__)\nlog.info("Loaded %d records", count)',
    docsUrl: 'https://docs.python.org/3/library/logging.html'
  },
  'logging.getLogger': { chip: 'fn', kind: 'function', origin: 'Python stdlib · logging', moduleName: 'logging', sig: 'def logging.getLogger(name: str | None = None) -> Logger', doc: 'Returns a named logger instance (conventionally `logging.getLogger(__name__)`).' },
  datetime: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'datetime',
    sig: 'module datetime',
    doc: 'Date, time, timestamp, duration, and timezone classes (`datetime`, `date`, `time`, `timedelta`, `timezone`, `UTC`).',
    exports: [
      { name: 'datetime', kind: 'class' },
      { name: 'date', kind: 'class' },
      { name: 'timedelta', kind: 'class' },
      { name: 'timezone', kind: 'class' },
      { name: 'UTC', kind: 'constant' }
    ],
    docsUrl: 'https://docs.python.org/3/library/datetime.html'
  },
  threading: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'threading',
    sig: 'module threading',
    doc: 'Thread-based concurrency and synchronization primitives (`Thread`, `Lock`, `RLock`, `Event`, `Condition`, `Semaphore`, `local`).',
    docsUrl: 'https://docs.python.org/3/library/threading.html'
  },
  multiprocessing: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'multiprocessing',
    sig: 'module multiprocessing',
    doc: 'Process-based parallelism bypassing the GIL (`Process`, `Pool`, `Queue`, `Pipe`, `Manager`, `shared_memory`). Under `spawn` start methods, guard entry points with `if __name__ == "__main__":`.',
    docsUrl: 'https://docs.python.org/3/library/multiprocessing.html'
  },
  'concurrent.futures': {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'concurrent.futures',
    sig: 'module concurrent.futures',
    doc: 'High-level interface for asynchronously executing callables across thread pools (`ThreadPoolExecutor`) or process pools (`ProcessPoolExecutor`).',
    exports: [
      { name: 'ThreadPoolExecutor', kind: 'class' },
      { name: 'ProcessPoolExecutor', kind: 'class' },
      { name: 'Future', kind: 'class' },
      { name: 'as_completed', kind: 'function' }
    ],
    example: 'with ThreadPoolExecutor(max_workers=4) as pool:\n    results = list(pool.map(fetch, urls))',
    docsUrl: 'https://docs.python.org/3/library/concurrent.futures.html'
  },
  http: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'http', sig: 'module http', doc: 'HTTP protocol package containing `HTTPStatus`, `HTTPMethod`, `http.client`, `http.server`, and `http.cookies`.', docsUrl: 'https://docs.python.org/3/library/http.html' },
  urllib: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'urllib', sig: 'module urllib', doc: 'URL handling package (`urllib.request`, `urllib.parse`, `urllib.error`).', docsUrl: 'https://docs.python.org/3/library/urllib.html' },
  'urllib.parse': { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'urllib.parse', sig: 'module urllib.parse', doc: 'URL splitting, joining, and percent-encoding (`urlparse`, `urljoin`, `urlencode`, `quote`, `parse_qs`).', docsUrl: 'https://docs.python.org/3/library/urllib.parse.html' },
  'urllib.request': { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'urllib.request', sig: 'module urllib.request', doc: 'Extensible library for opening URLs (`urlopen`, `Request`).', docsUrl: 'https://docs.python.org/3/library/urllib.request.html' },
  sqlite3: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'sqlite3',
    sig: 'module sqlite3',
    doc: 'Built-in DB-API 2.0 interface for embedded SQLite databases (`connect`, `Row`, `Cursor`).',
    example: 'with sqlite3.connect("app.db") as con:\n    rows = con.execute("SELECT id, name FROM users WHERE active = ?", (1,)).fetchall()',
    docsUrl: 'https://docs.python.org/3/library/sqlite3.html'
  },
  shutil: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'shutil', sig: 'module shutil', doc: 'High-level file/directory operations (`copy2`, `copytree`, `rmtree`, `move`, `which`, `disk_usage`, `make_archive`).', docsUrl: 'https://docs.python.org/3/library/shutil.html' },
  tempfile: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'tempfile', sig: 'module tempfile', doc: 'Creates secure temporary files and directories (`TemporaryDirectory`, `NamedTemporaryFile`, `SpooledTemporaryFile`, `gettempdir`).', docsUrl: 'https://docs.python.org/3/library/tempfile.html' },
  contextlib: {
    chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'contextlib',
    sig: 'module contextlib',
    doc: 'Utilities for `with` and `async with` context managers (`@contextmanager`, `@asynccontextmanager`, `suppress`, `ExitStack`, `AsyncExitStack`, `closing`).',
    docsUrl: 'https://docs.python.org/3/library/contextlib.html'
  },
  enum: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'enum', sig: 'module enum', doc: 'Symbolic enumeration types (`Enum`, `IntEnum`, `StrEnum`, `Flag`, `IntFlag`, `auto`).', docsUrl: 'https://docs.python.org/3/library/enum.html' },
  abc: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'abc', sig: 'module abc', doc: 'Abstract Base Classes infrastructure (`ABC`, `ABCMeta`, `@abstractmethod`).', docsUrl: 'https://docs.python.org/3/library/abc.html' },
  argparse: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'argparse', sig: 'module argparse', doc: 'Built-in command-line option, argument, and subcommand parser (`ArgumentParser`).', docsUrl: 'https://docs.python.org/3/library/argparse.html' },
  socket: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'socket', sig: 'module socket', doc: 'Low-level BSD networking interface for TCP/UDP/Unix sockets and DNS resolution.', docsUrl: 'https://docs.python.org/3/library/socket.html' },
  ssl: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'ssl', sig: 'module ssl', doc: 'TLS/SSL wrapper for socket objects and X.509 certificate verification (`create_default_context`).', docsUrl: 'https://docs.python.org/3/library/ssl.html' },
  hashlib: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'hashlib', sig: 'module hashlib', doc: 'Secure cryptographic hashes and message digests (`sha256`, `sha512`, `blake2b`, `file_digest`, `scrypt`).', example: 'digest = hashlib.sha256(data).hexdigest()', docsUrl: 'https://docs.python.org/3/library/hashlib.html' },
  csv: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'csv', sig: 'module csv', doc: 'CSV reader and writer (`reader`, `writer`, `DictReader`, `DictWriter`). Pass `newline=""` to `open()`.', docsUrl: 'https://docs.python.org/3/library/csv.html' },
  io: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'io', sig: 'module io', doc: 'Core streaming I/O classes (`StringIO`, `BytesIO`, `BufferedReader`, `TextIOWrapper`).', docsUrl: 'https://docs.python.org/3/library/io.html' },
  time: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'time', sig: 'module time', doc: 'Time access and benchmarking (`sleep`, `perf_counter`, `monotonic`, `time`, `strftime`). Use `perf_counter()` for durations.', docsUrl: 'https://docs.python.org/3/library/time.html' },
  inspect: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'inspect', sig: 'module inspect', doc: 'Live object introspection (`signature`, `getsource`, `getdoc`, `getmembers`, `iscoroutinefunction`, `currentframe`).', docsUrl: 'https://docs.python.org/3/library/inspect.html' },
  importlib: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'importlib', sig: 'module importlib', doc: 'Programmatic module importing, package metadata (`importlib.metadata.version`), and bundled resource access (`importlib.resources`).', docsUrl: 'https://docs.python.org/3/library/importlib.html' },
  unittest: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'unittest', sig: 'module unittest', doc: 'Built-in xUnit test framework (`TestCase`, `IsolatedAsyncioTestCase`, `unittest.mock.patch`, `MagicMock`).', docsUrl: 'https://docs.python.org/3/library/unittest.html' },
  pytest: {
    chip: 'module', kind: 'namespace', origin: 'PyPI · pytest', moduleName: 'pytest',
    sig: 'module pytest',
    doc: 'Python testing framework featuring plain `assert` introspection, composable `@pytest.fixture` dependency injection, `@pytest.mark.parametrize`, and `pytest.raises`.',
    exports: [
      { name: 'fixture', kind: 'decorator' },
      { name: 'mark', kind: 'namespace' },
      { name: 'raises', kind: 'function' },
      { name: 'approx', kind: 'function' }
    ],
    example: '@pytest.mark.parametrize("a,b,want", [(1, 2, 3), (4, 5, 9)])\ndef test_add(a, b, want):\n    assert a + b == want',
    docsUrl: 'https://docs.pytest.org/en/stable/'
  },
  math: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'math', sig: 'module math', doc: 'C-backed mathematical functions (`sqrt`, `floor`, `ceil`, `isclose`, `log`, `gcd`, `inf`, `nan`, `pi`).', docsUrl: 'https://docs.python.org/3/library/math.html' },
  random: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'random', sig: 'module random', doc: 'Pseudo-random number generators (`choice`, `sample`, `shuffle`, `randint`, `uniform`). Use `secrets` for cryptographic tokens!', docsUrl: 'https://docs.python.org/3/library/random.html' },
  secrets: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'secrets', sig: 'module secrets', doc: 'Cryptographically strong random numbers suitable for passwords, tokens, and session keys (`token_urlsafe`, `compare_digest`).', docsUrl: 'https://docs.python.org/3/library/secrets.html' },
  uuid: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'uuid', sig: 'module uuid', doc: 'RFC 4122 UUID generation (`uuid4()`, `uuid5()`, `UUID`).', docsUrl: 'https://docs.python.org/3/library/uuid.html' },
  tomllib: { chip: 'module', kind: 'namespace', origin: 'Python stdlib (3.11+)', moduleName: 'tomllib', sig: 'module tomllib', doc: 'Built-in read-only TOML 1.0 parser (`loads`, `load`). Note: open files in binary `"rb"` mode for `tomllib.load`.', docsUrl: 'https://docs.python.org/3/library/tomllib.html' },
  configparser: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'configparser', sig: 'module configparser', doc: 'Reads and writes Windows INI-style `[section]` configuration files (`ConfigParser`).', docsUrl: 'https://docs.python.org/3/library/configparser.html' },
  base64: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'base64', sig: 'module base64', doc: 'Base64, URL-safe Base64, Base32, and Base16 encoding/decoding (`b64encode`, `b64decode`, `urlsafe_b64encode`).', docsUrl: 'https://docs.python.org/3/library/base64.html' },
  zipfile: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'zipfile', sig: 'module zipfile', doc: 'Reads, writes, and extracts ZIP archives (`ZipFile`, `ZIP_DEFLATED`).', docsUrl: 'https://docs.python.org/3/library/zipfile.html' },
  tarfile: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'tarfile', sig: 'module tarfile', doc: 'Reads and writes tar/gzip/bzip2/lzma archives (`tarfile.open`). Pass `filter="data"` to `extractall()` on Python 3.12+.', docsUrl: 'https://docs.python.org/3/library/tarfile.html' },
  glob: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'glob', sig: 'module glob', doc: 'Unix-style pathname glob expansion (`glob`, `iglob`, `escape`).', docsUrl: 'https://docs.python.org/3/library/glob.html' },
  traceback: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'traceback', sig: 'module traceback', doc: 'Extracts, formats, and prints Python stack traces (`format_exc`, `print_exc`).', docsUrl: 'https://docs.python.org/3/library/traceback.html' },
  copy: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'copy', sig: 'module copy', doc: 'Shallow (`copy.copy`) and recursive deep (`copy.deepcopy`) object copy operations.', docsUrl: 'https://docs.python.org/3/library/copy.html' },
  struct: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'struct', sig: 'module struct', doc: 'Packs and unpacks Python values to/from C binary structs (`pack`, `unpack`, `calcsize`).', docsUrl: 'https://docs.python.org/3/library/struct.html' },
  textwrap: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'textwrap', sig: 'module textwrap', doc: 'Text wrapping, indentation, and `textwrap.dedent()` for clean multi-line strings.', docsUrl: 'https://docs.python.org/3/library/textwrap.html' },
  signal: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'signal', sig: 'module signal', doc: 'Asynchronous POSIX/OS signal handlers (`SIGINT`, `SIGTERM`).', docsUrl: 'https://docs.python.org/3/library/signal.html' },
  platform: { chip: 'module', kind: 'namespace', origin: 'Python stdlib', moduleName: 'platform', sig: 'module platform', doc: 'Identifies OS, architecture, and Python implementation (`system()`, `machine()`, `python_version()`).', docsUrl: 'https://docs.python.org/3/library/platform.html' },

  // Python Built-in Types & Functions
  str: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class str(object="")', doc: 'Immutable Unicode text sequence supporting slicing, f-strings, `.split()`, `.join()`, `.strip()`, and `.removeprefix()`.', docsUrl: 'https://docs.python.org/3/library/stdtypes.html#str' },
  int: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class int(x=0, base=10)', doc: 'Arbitrary-precision signed integer type.' },
  float: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class float(x=0.0)', doc: 'Double-precision IEEE 754 floating-point number.' },
  bool: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class bool(x=False)', doc: 'Boolean type (`True` or `False`), subclass of `int`.' },
  list: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class list[T](iterable=())', doc: 'Mutable ordered sequence supporting indexing, slicing, `.append()`, `.extend()`, and comprehensions.' },
  dict: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class dict[K, V](mapping)', doc: 'Insertion-ordered mutable hash map (`d.get(k, default)`, `d.items()`, `d.keys()`, merge `d1 | d2`).' },
  tuple: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class tuple[T, ...](iterable=())', doc: 'Immutable, hashable (when elements are hashable) ordered sequence.' },
  set: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class set[T](iterable=())', doc: 'Mutable unordered collection of unique hashable elements supporting union `|`, intersection `&`, difference `-`.' },
  bytes: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class bytes(source)', doc: 'Immutable sequence of 8-bit integers (`0..255`).' },
  print: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def print(*values, sep=" ", end="\\n", file=sys.stdout, flush=False) -> None', doc: 'Prints objects to the text stream `file` (defaults to stdout).' },
  input: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def input(prompt="") -> str', doc: 'Reads a line from stdin, strips the trailing newline, and returns it as a string.' },
  len: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def len(obj: Sized) -> int', doc: 'Returns the number of items in a container or sequence.' },
  range: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class range(start, stop[, step])', doc: 'Immutable, memory-efficient arithmetic integer sequence commonly used in `for` loops.' },
  enumerate: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def enumerate(iterable, start=0) -> Iterator[tuple[int, T]]', doc: 'Yields `(index, item)` pairs while iterating over `iterable`.' },
  zip: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def zip(*iterables, strict=False)', doc: 'Aggregates elements from multiple iterables into parallel tuples (pass `strict=True` to catch length mismatches).' },
  isinstance: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def isinstance(obj, class_or_tuple) -> bool', doc: 'Returns `True` if `obj` is an instance of the specified class or any subclass/type in the union.' },
  open: {
    chip: 'fn', kind: 'function', origin: 'Python Built-in',
    sig: 'def open(file, mode="r", buffering=-1, encoding=None, errors=None, newline=None)',
    doc: 'Opens a file and returns a file object. Always use inside a `with` statement and specify `encoding="utf-8"` for text files.',
    example: 'with open("notes.txt", encoding="utf-8") as fh:\n    content = fh.read()',
    docsUrl: 'https://docs.python.org/3/library/functions.html#open'
  },
  sorted: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def sorted(iterable, *, key=None, reverse=False) -> list[T]', doc: 'Returns a new sorted list from the items in `iterable` (Timsort, stable).' },
  any: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def any(iterable) -> bool', doc: 'Returns `True` if any element of `iterable` is truthy (short-circuits).' },
  all: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def all(iterable) -> bool', doc: 'Returns `True` if all elements of `iterable` are truthy (or `iterable` is empty).' },
  Exception: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class Exception(BaseException)', doc: 'Base class for all standard non-system-exiting runtime exceptions.' }
}

const GO_STDLIB: Record<string, StdlibEntry> = {
  // Go Built-ins
  error: { chip: 'interface', kind: 'interface', origin: 'Go Built-in', sig: 'type error interface { Error() string }', doc: 'Built-in interface representing an error condition (`nil` indicates success).' },
  make: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func make(t Type, size ...IntegerType) Type', doc: 'Allocates and initializes a slice, map, or channel (not a pointer).' },
  append: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func append(slice []T, elems ...T) []T', doc: 'Appends elements to the end of a slice, reallocating if capacity is exceeded.' },
  len: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func len(v Type) int', doc: 'Returns the length of a slice, array, string (bytes), map, or buffered channel.' },
  cap: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func cap(v Type) int', doc: 'Returns the capacity of a slice, array, or channel.' },
  delete: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func delete(m map[K]V, key K)', doc: 'Deletes the entry with key `key` from map `m` (safe no-op if missing or `m == nil`).' },
  close: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func close(c chan<- T)', doc: 'Closes a channel, signaling receivers that no more values will be sent.' },
  panic: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func panic(v any)', doc: 'Stops normal execution of the current goroutine and runs deferred functions.' },
  recover: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func recover() any', doc: 'Regains control of a panicking goroutine when called directly inside a `defer` function.' },

  // Go Standard Library Packages & Key APIs
  fmt: {
    chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'fmt',
    sig: 'package fmt',
    doc: 'Formatted I/O with verbs analogous to C `printf`/`scanf` plus `%v`, `%+v`, `%#v`, `%T`, and `%w` error wrapping.',
    exports: [
      { name: 'Println', target: 'fmt.Println', kind: 'function' },
      { name: 'Printf', target: 'fmt.Printf', kind: 'function' },
      { name: 'Sprintf', target: 'fmt.Sprintf', kind: 'function' },
      { name: 'Errorf', target: 'fmt.Errorf', kind: 'function' }
    ],
    example: 'return fmt.Errorf("load config %q: %w", path, err)',
    docsUrl: 'https://pkg.go.dev/fmt'
  },
  'fmt.Println': { chip: 'fn', kind: 'function', origin: 'Go stdlib · fmt', moduleName: 'fmt', sig: 'func fmt.Println(a ...any) (n int, err error)', doc: 'Formats operands with spaces between them and writes to stdout with a trailing newline.' },
  'fmt.Printf': { chip: 'fn', kind: 'function', origin: 'Go stdlib · fmt', moduleName: 'fmt', sig: 'func fmt.Printf(format string, a ...any) (n int, err error)', doc: 'Formats according to a format specifier and writes to standard output.' },
  'fmt.Sprintf': { chip: 'fn', kind: 'function', origin: 'Go stdlib · fmt', moduleName: 'fmt', sig: 'func fmt.Sprintf(format string, a ...any) string', doc: 'Formats according to a format specifier and returns the resulting string.' },
  'fmt.Errorf': { chip: 'fn', kind: 'function', origin: 'Go stdlib · fmt', moduleName: 'fmt', sig: 'func fmt.Errorf(format string, a ...any) error', doc: 'Formats an error message; use `%w` to wrap underlying errors for `errors.Is` / `errors.As`.' },
  os: {
    chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'os',
    sig: 'package os',
    doc: 'Platform-independent OS functionality: file I/O (`ReadFile`, `WriteFile`, `Open`), environment (`Getenv`, `LookupEnv`), args, and process control.',
    exports: [
      { name: 'ReadFile', target: 'os.ReadFile', kind: 'function' },
      { name: 'WriteFile', target: 'os.WriteFile', kind: 'function' },
      { name: 'Open', kind: 'function' },
      { name: 'Getenv', kind: 'function' }
    ],
    docsUrl: 'https://pkg.go.dev/os'
  },
  'os.ReadFile': { chip: 'fn', kind: 'function', origin: 'Go stdlib · os', moduleName: 'os', sig: 'func os.ReadFile(name string) ([]byte, error)', doc: 'Reads the named file and returns its entire contents as a byte slice.' },
  'os.WriteFile': { chip: 'fn', kind: 'function', origin: 'Go stdlib · os', moduleName: 'os', sig: 'func os.WriteFile(name string, data []byte, perm fs.FileMode) error', doc: 'Writes `data` to the named file, creating it with permissions `perm` (e.g. `0o644`) if needed.' },
  io: {
    chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'io',
    sig: 'package io',
    doc: 'Basic I/O interfaces (`Reader`, `Writer`, `Closer`, `ReadCloser`) and streaming helpers (`Copy`, `ReadAll`, `LimitReader`, `EOF`).',
    exports: [
      { name: 'Reader', kind: 'interface' },
      { name: 'Writer', kind: 'interface' },
      { name: 'Copy', kind: 'function' },
      { name: 'ReadAll', kind: 'function' }
    ],
    docsUrl: 'https://pkg.go.dev/io'
  },
  'net/http': {
    chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'net/http',
    sig: 'import "net/http"',
    doc: 'Production-ready HTTP/1.1 & HTTP/2 client and server implementation (`ListenAndServe`, `NewServeMux`, `Handler`, `Client`, `Request`, `ResponseWriter`).',
    exports: [
      { name: 'ListenAndServe', target: 'http.ListenAndServe', kind: 'function' },
      { name: 'HandleFunc', target: 'http.HandleFunc', kind: 'function' },
      { name: 'NewServeMux', kind: 'function' },
      { name: 'Client', kind: 'struct' },
      { name: 'Server', kind: 'struct' }
    ],
    example: 'mux := http.NewServeMux()\nmux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {\n    w.Write([]byte("ok"))\n})\nhttp.ListenAndServe(":8080", mux)',
    docsUrl: 'https://pkg.go.dev/net/http'
  },
  'http.ListenAndServe': { chip: 'fn', kind: 'function', origin: 'Go stdlib · net/http', moduleName: 'net/http', sig: 'func http.ListenAndServe(addr string, handler http.Handler) error', doc: 'Listens on TCP address `addr` and serves incoming HTTP requests with `handler` (`nil` uses `DefaultServeMux`).' },
  'http.HandleFunc': { chip: 'fn', kind: 'function', origin: 'Go stdlib · net/http', moduleName: 'net/http', sig: 'func http.HandleFunc(pattern string, handler func(http.ResponseWriter, *http.Request))', doc: 'Registers a handler function for the given URL pattern on `DefaultServeMux`.' },
  context: {
    chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'context',
    sig: 'package context',
    doc: 'Carries deadlines, cancellation signals, and request-scoped values across API boundaries and goroutines.',
    exports: [
      { name: 'Background', target: 'context.Background', kind: 'function' },
      { name: 'WithCancel', target: 'context.WithCancel', kind: 'function' },
      { name: 'WithTimeout', target: 'context.WithTimeout', kind: 'function' },
      { name: 'WithValue', kind: 'function' }
    ],
    example: 'ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)\ndefer cancel()',
    docsUrl: 'https://pkg.go.dev/context'
  },
  'context.Background': { chip: 'fn', kind: 'function', origin: 'Go stdlib · context', moduleName: 'context', sig: 'func context.Background() context.Context', doc: 'Returns a non-nil, empty root `Context` (never canceled, no deadline) for `main`, init, and tests.' },
  'context.WithCancel': { chip: 'fn', kind: 'function', origin: 'Go stdlib · context', moduleName: 'context', sig: 'func context.WithCancel(parent Context) (ctx Context, cancel CancelFunc)', doc: 'Returns a derived context with a new `Done` channel closed when `cancel()` is called or `parent` is canceled.' },
  'context.WithTimeout': { chip: 'fn', kind: 'function', origin: 'Go stdlib · context', moduleName: 'context', sig: 'func context.WithTimeout(parent Context, timeout time.Duration) (Context, CancelFunc)', doc: 'Returns a derived context automatically canceled after `timeout` elapses (always `defer cancel()`).' },
  sync: {
    chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'sync',
    sig: 'package sync',
    doc: 'Low-level synchronization primitives (`Mutex`, `RWMutex`, `WaitGroup`, `Once`, `OnceFunc`, `Pool`, `Map`).',
    exports: [
      { name: 'Mutex', kind: 'struct' },
      { name: 'RWMutex', kind: 'struct' },
      { name: 'WaitGroup', kind: 'struct' },
      { name: 'Once', kind: 'struct' }
    ],
    docsUrl: 'https://pkg.go.dev/sync'
  },
  'encoding/json': {
    chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'encoding/json',
    sig: 'import "encoding/json"',
    doc: 'JSON encoding and decoding using struct field tags (`json:"name,omitempty"`): `Marshal`, `MarshalIndent`, `Unmarshal`, `NewDecoder`, `NewEncoder`.',
    exports: [
      { name: 'Marshal', target: 'json.Marshal', kind: 'function' },
      { name: 'Unmarshal', target: 'json.Unmarshal', kind: 'function' },
      { name: 'NewDecoder', kind: 'function' },
      { name: 'NewEncoder', kind: 'function' }
    ],
    docsUrl: 'https://pkg.go.dev/encoding/json'
  },
  'json.Marshal': { chip: 'fn', kind: 'function', origin: 'Go stdlib · encoding/json', moduleName: 'encoding/json', sig: 'func json.Marshal(v any) ([]byte, error)', doc: 'Returns the UTF-8 JSON encoding of `v` (only exported struct fields are serialized).' },
  'json.Unmarshal': { chip: 'fn', kind: 'function', origin: 'Go stdlib · encoding/json', moduleName: 'encoding/json', sig: 'func json.Unmarshal(data []byte, v any) error', doc: 'Parses JSON-encoded `data` and stores the result in the pointer value `v`.' },
  strings: { chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'strings', sig: 'package strings', doc: 'UTF-8 string utilities (`Contains`, `HasPrefix`, `Split`, `Join`, `TrimSpace`, `ReplaceAll`, `Builder`, `Cut`).', docsUrl: 'https://pkg.go.dev/strings' },
  bytes: { chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'bytes', sig: 'package bytes', doc: 'Byte-slice manipulation functions and `bytes.Buffer` / `bytes.Reader`.', docsUrl: 'https://pkg.go.dev/bytes' },
  strconv: { chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'strconv', sig: 'package strconv', doc: 'Conversions to and from string representations of basic types (`Atoi`, `Itoa`, `ParseInt`, `ParseFloat`, `FormatBool`).', docsUrl: 'https://pkg.go.dev/strconv' },
  time: { chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'time', sig: 'package time', doc: 'Measuring and displaying time (`Now`, `Since`, `Sleep`, `Duration`, `Ticker`, `Timer`, `RFC3339`).', docsUrl: 'https://pkg.go.dev/time' },
  errors: { chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'errors', sig: 'package errors', doc: 'Error creation and inspection (`New`, `Is`, `As`, `Join`, `Unwrap`).', docsUrl: 'https://pkg.go.dev/errors' },
  'path/filepath': { chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'path/filepath', sig: 'import "path/filepath"', doc: 'OS-aware file path manipulation (`Join`, `Clean`, `Abs`, `Dir`, `Base`, `Ext`, `WalkDir`).', docsUrl: 'https://pkg.go.dev/path/filepath' },
  'log/slog': { chip: 'package', kind: 'namespace', origin: 'Go stdlib (1.21+)', moduleName: 'log/slog', sig: 'import "log/slog"', doc: 'Structured, leveled logging with text and JSON handlers (`slog.Info`, `slog.Error`, `slog.With`).', docsUrl: 'https://pkg.go.dev/log/slog' },
  slices: { chip: 'package', kind: 'namespace', origin: 'Go stdlib (1.21+)', moduleName: 'slices', sig: 'package slices', doc: 'Generic slice algorithms (`Sort`, `Contains`, `Index`, `Clone`, `Compact`, `Equal`, `BinarySearch`).', docsUrl: 'https://pkg.go.dev/slices' },
  testing: { chip: 'package', kind: 'namespace', origin: 'Go stdlib', moduleName: 'testing', sig: 'package testing', doc: 'Automated testing and benchmarking support (`*testing.T`, `*testing.B`, `*testing.F`).', docsUrl: 'https://pkg.go.dev/testing' }
}

const CSS_STDLIB: Record<string, StdlibEntry> = {
  // CSS Functions
  var: { chip: 'fn', kind: 'function', origin: 'CSS Values', sig: 'var(--custom-property[, fallback])', doc: 'Substitutes the value of a CSS custom property, optionally falling back to a default if unset.', docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/CSS/var' },
  calc: { chip: 'fn', kind: 'function', origin: 'CSS Math', sig: 'calc(expression)', doc: 'Performs mathematical calculations (`+`, `-`, `*`, `/`) mixing CSS units like `100% - 24px`.', docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/CSS/calc' },
  clamp: { chip: 'fn', kind: 'function', origin: 'CSS Math', sig: 'clamp(min, preferred, max)', doc: 'Clamps a fluid value between a minimum and maximum bound.', docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/CSS/clamp' },
  'color-mix': { chip: 'fn', kind: 'function', origin: 'CSS Color 5', sig: 'color-mix(in <colorspace>, <color1> [<p1>], <color2> [<p2>])', doc: 'Blends two colors in the specified color space (e.g. `in srgb`, `in oklch`).', docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/color-mix' },
  minmax: { chip: 'fn', kind: 'function', origin: 'CSS Grid', sig: 'minmax(min, max)', doc: 'Defines a Grid track size range greater than or equal to `min` and less than or equal to `max`.' },
  repeat: { chip: 'fn', kind: 'function', origin: 'CSS Grid', sig: 'repeat(count | auto-fill | auto-fit, track-list)', doc: 'Repeats a CSS Grid track pattern.' },
  oklch: { chip: 'fn', kind: 'function', origin: 'CSS Color 4', sig: 'oklch(L C H [/ alpha])', doc: 'Perceptually uniform color space using Lightness (`0%–100%`), Chroma, and Hue angle.' },
  // Core CSS Properties
  display: { chip: 'prop', kind: 'property', origin: 'CSS Layout', sig: 'display: block | inline | flex | grid | inline-flex | contents | none', doc: 'Sets whether an element is treated as a block or inline box and defines the layout algorithm (`flex`, `grid`) used for its children.', docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/CSS/display' },
  position: { chip: 'prop', kind: 'property', origin: 'CSS Layout', sig: 'position: static | relative | absolute | fixed | sticky', doc: 'Controls how an element is positioned in a document and whether `top`/`right`/`bottom`/`left` offsets apply.', docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/CSS/position' },
  'backdrop-filter': { chip: 'prop', kind: 'property', origin: 'CSS Filter Effects 2', sig: 'backdrop-filter: blur(22px) saturate(1.42)', doc: 'Applies graphical effects such as frosted blur or color shifting to the area behind a translucent element.', docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/CSS/backdrop-filter' },
  'grid-template-columns': { chip: 'prop', kind: 'property', origin: 'CSS Grid', sig: 'grid-template-columns: repeat(auto-fit, minmax(220px, 1fr))', doc: 'Defines the line names and track sizing functions of CSS Grid columns.', docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/CSS/grid-template-columns' },
  'justify-content': { chip: 'prop', kind: 'property', origin: 'CSS Box Alignment', sig: 'justify-content: flex-start | center | space-between | space-evenly', doc: 'Distributes space between and around content items along the main axis of a flex or grid container.' },
  'align-items': { chip: 'prop', kind: 'property', origin: 'CSS Box Alignment', sig: 'align-items: stretch | center | flex-start | flex-end | baseline', doc: 'Aligns flex or grid items along the cross axis.' },
  gap: { chip: 'prop', kind: 'property', origin: 'CSS Box Alignment', sig: 'gap: <row-gap> [<column-gap>]', doc: 'Shorthand setting the gutters between rows and columns in Flex, Grid, and multi-column layouts.' },
  transition: { chip: 'prop', kind: 'property', origin: 'CSS Transitions', sig: 'transition: <property> <duration> <timing-function> [<delay>]', doc: 'Animates smooth state changes between CSS property values.' },
  contain: { chip: 'prop', kind: 'property', origin: 'CSS Containment', sig: 'contain: none | strict | content | size | inline-size | layout | style | paint', doc: 'Indicates that an element and its subtree are independent from the rest of the document for layout/paint optimization.' },
  'overflow-wrap': { chip: 'prop', kind: 'property', origin: 'CSS Text', sig: 'overflow-wrap: normal | break-word | anywhere', doc: 'Specifies whether the browser may break lines inside an otherwise unbreakable string to prevent overflow.' }
}

const SQL_STDLIB: Record<string, StdlibEntry> = {
  count: { chip: 'fn', kind: 'function', origin: 'SQL Aggregate', sig: 'COUNT(* | [DISTINCT] expr) -> BIGINT', doc: 'Returns the number of input rows (`COUNT(*)` counts all rows including NULLs; `COUNT(col)` ignores NULLs).' },
  sum: { chip: 'fn', kind: 'function', origin: 'SQL Aggregate', sig: 'SUM([DISTINCT] expr) -> NUMERIC', doc: 'Computes the sum of non-NULL numeric values across the group.' },
  avg: { chip: 'fn', kind: 'function', origin: 'SQL Aggregate', sig: 'AVG([DISTINCT] expr) -> NUMERIC', doc: 'Computes the arithmetic mean of non-NULL numeric values across the group.' },
  coalesce: { chip: 'fn', kind: 'function', origin: 'SQL Conditional', sig: 'COALESCE(val1, val2, ..., fallback)', doc: 'Returns the first non-NULL argument from left to right.', example: "SELECT COALESCE(nickname, full_name, 'Guest') FROM users;" },
  nullif: { chip: 'fn', kind: 'function', origin: 'SQL Conditional', sig: 'NULLIF(a, b)', doc: 'Returns `NULL` if `a = b`, otherwise returns `a` (commonly used to prevent division by zero: `x / NULLIF(y, 0)`).' },
  cast: { chip: 'fn', kind: 'function', origin: 'SQL Conversion', sig: 'CAST(expr AS target_type)', doc: 'Converts an expression from one SQL data type to another.' },
  row_number: { chip: 'fn', kind: 'function', origin: 'SQL Window Function', sig: 'ROW_NUMBER() OVER ([PARTITION BY ...] ORDER BY ...)', doc: 'Assigns a unique sequential 1-based integer to each row within its window partition.', example: 'SELECT *, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC) AS rn FROM events' },
  rank: { chip: 'fn', kind: 'function', origin: 'SQL Window Function', sig: 'RANK() OVER ([PARTITION BY ...] ORDER BY ...)', doc: 'Assigns a rank to each row with gaps for ties (`1, 2, 2, 4`). Use `DENSE_RANK()` for no gaps.' },
  lag: { chip: 'fn', kind: 'function', origin: 'SQL Window Function', sig: 'LAG(expr [, offset [, default]]) OVER (...)', doc: 'Accesses a column value from a preceding row in the same window partition without a self-join.' },
  lead: { chip: 'fn', kind: 'function', origin: 'SQL Window Function', sig: 'LEAD(expr [, offset [, default]]) OVER (...)', doc: 'Accesses a column value from a subsequent row in the same window partition.' },
  explain: { chip: 'clause', kind: 'keyword', origin: 'SQL Diagnostics', sig: 'EXPLAIN [ANALYZE] query', doc: 'Displays the query planner execution plan (add `ANALYZE` in Postgres to measure actual runtime and row counts).' },
  pragma: { chip: 'clause', kind: 'keyword', origin: 'SQLite', sig: 'PRAGMA name [= value]', doc: 'Queries or modifies SQLite database runtime settings (`PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`).' },
  returning: { chip: 'clause', kind: 'keyword', origin: 'SQL DML (PG / SQLite)', sig: 'INSERT/UPDATE/DELETE ... RETURNING * | cols', doc: 'Returns modified or generated columns (such as autoincrement IDs) directly from a write statement.' }
}

const CFAMILY_STDLIB: Record<string, StdlibEntry> = {
  '<stdio.h>': { chip: 'header', kind: 'namespace', origin: 'C Standard Library', sig: '#include <stdio.h>', doc: 'Standard C buffered I/O (`printf`, `snprintf`, `fprintf`, `fopen`, `fread`, `fwrite`, `fclose`).' },
  '<stdlib.h>': { chip: 'header', kind: 'namespace', origin: 'C Standard Library', sig: '#include <stdlib.h>', doc: 'General utilities: heap allocation (`malloc`, `calloc`, `realloc`, `free`), conversions (`strtol`), sorting (`qsort`), and `exit`.' },
  '<string.h>': { chip: 'header', kind: 'namespace', origin: 'C Standard Library', sig: '#include <string.h>', doc: 'Null-terminated string and raw memory operations (`memcpy`, `memmove`, `memset`, `strlen`, `strcmp`, `strncmp`).' },
  '<stdint.h>': { chip: 'header', kind: 'namespace', origin: 'C99 Standard Library', sig: '#include <stdint.h>', doc: 'Fixed-width integer types (`int8_t`, `uint8_t`, `int32_t`, `uint64_t`, `uintptr_t`, `size_t`).' },
  '<vector>': { chip: 'header', kind: 'namespace', origin: 'C++ STL', sig: '#include <vector>', doc: 'Contiguous dynamic array container `std::vector<T>` with amortized O(1) `push_back`/`emplace_back`.' },
  '<string>': { chip: 'header', kind: 'namespace', origin: 'C++ STL', sig: '#include <string>', doc: 'Owned mutable string class `std::string` and numeric conversion helpers (`std::to_string`, `std::stoi`).' },
  '<memory>': { chip: 'header', kind: 'namespace', origin: 'C++ STL', sig: '#include <memory>', doc: 'RAII smart pointers (`std::unique_ptr`, `std::shared_ptr`, `std::weak_ptr`, `std::make_unique`, `std::make_shared`).' },
  '<unordered_map>': { chip: 'header', kind: 'namespace', origin: 'C++ STL', sig: '#include <unordered_map>', doc: 'Hash-table associative container `std::unordered_map<K, V>` with O(1) average lookup.' },
  '<algorithm>': { chip: 'header', kind: 'namespace', origin: 'C++ STL', sig: '#include <algorithm>', doc: 'Generic range/iterator algorithms (`std::sort`, `std::find_if`, `std::transform`, `std::lower_bound`, `std::clamp`).' },
  '<optional>': { chip: 'header', kind: 'namespace', origin: 'C++17 STL', sig: '#include <optional>', doc: 'Nullable value wrapper `std::optional<T>` representing an optional present value or `std::nullopt`.' },
  '<filesystem>': { chip: 'header', kind: 'namespace', origin: 'C++17 STL', sig: '#include <filesystem>', doc: 'Portable filesystem paths and operations (`std::filesystem::path`, `exists`, `directory_iterator`).' },
  '<chrono>': { chip: 'header', kind: 'namespace', origin: 'C++11 STL', sig: '#include <chrono>', doc: 'Type-safe clocks (`steady_clock`, `system_clock`), durations (`milliseconds`), and time points.' },
  'std::vector': { chip: 'class', kind: 'class', origin: 'C++ STL · <vector>', sig: 'template<class T, class Allocator = std::allocator<T>> class std::vector', doc: 'Sequence container encapsulating contiguous dynamic arrays. Prefer `.reserve(n)` when final size is known.' },
  'std::unique_ptr': { chip: 'class', kind: 'class', origin: 'C++ STL · <memory>', sig: 'template<class T, class Deleter = std::default_delete<T>> class std::unique_ptr', doc: 'Exclusive-ownership zero-overhead RAII smart pointer (create with `std::make_unique<T>(...)`).' },
  'std::shared_ptr': { chip: 'class', kind: 'class', origin: 'C++ STL · <memory>', sig: 'template<class T> class std::shared_ptr', doc: 'Reference-counted shared-ownership smart pointer (prefer `std::make_shared<T>(...)` for single allocation).' },
  'std::string_view': { chip: 'class', kind: 'class', origin: 'C++17 STL · <string_view>', sig: 'class std::string_view', doc: 'Non-owning lightweight `(ptr, len)` view over contiguous character data without heap allocation.' },
  'std::optional': { chip: 'class', kind: 'class', origin: 'C++17 STL · <optional>', sig: 'template<class T> class std::optional', doc: 'Manages an optional contained value (`has_value()`, `value_or(default)`).' },
  snprintf: { chip: 'fn', kind: 'function', origin: 'C99 · <stdio.h>', sig: 'int snprintf(char *buf, size_t size, const char *fmt, ...)', doc: 'Bounds-checked formatted string write into `buf` (always null-terminates when `size > 0`). Safer than `sprintf`.' },
  malloc: { chip: 'fn', kind: 'function', origin: 'C · <stdlib.h>', sig: 'void *malloc(size_t size)', doc: 'Allocates `size` bytes of uninitialized heap memory (returns `NULL` on failure; release with `free()`).' }
}

const DOCKERFILE_STDLIB: Record<string, StdlibEntry> = {
  FROM: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'FROM [--platform=<platform>] <image>[:<tag>] [AS <name>]', doc: 'Initializes a new build stage and sets the base image for subsequent instructions. Use `AS builder` for multi-stage builds.', example: 'FROM node:22-alpine AS builder', docsUrl: 'https://docs.docker.com/reference/dockerfile/#from' },
  RUN: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'RUN [--mount=type=cache,...] <command> | ["exec", "arg1"]', doc: 'Executes commands in a new image layer on top of the current stage and commits the resulting filesystem diff.', docsUrl: 'https://docs.docker.com/reference/dockerfile/#run' },
  COPY: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'COPY [--from=<stage>] [--chown=<user>:<group>] <src>... <dest>', doc: 'Copies files or directories from the build context (or an earlier `--from=` stage) into the image filesystem.', docsUrl: 'https://docs.docker.com/reference/dockerfile/#copy' },
  ADD: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'ADD [--checksum=...] <src>... <dest>', doc: 'Copies files, remote URLs, or auto-extracts local tar archives. Prefer `COPY` unless auto-extraction is explicitly needed.' },
  WORKDIR: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'WORKDIR /path/to/workdir', doc: 'Sets the working directory (creating it if absent) for subsequent `RUN`, `CMD`, `ENTRYPOINT`, `COPY`, and `ADD` instructions.' },
  ENV: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'ENV <key>=<value> ...', doc: 'Sets persistent environment variables available both during image build and in running containers.' },
  ARG: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'ARG <name>[=<default value>]', doc: 'Defines a build-time variable (`docker build --build-arg`). Not persisted into final container environment.' },
  CMD: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'CMD ["executable", "param1", "param2"]', doc: 'Provides default command/arguments for an executing container (exec JSON form avoids spawning `/bin/sh` so SIGTERM reaches PID 1).' },
  ENTRYPOINT: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'ENTRYPOINT ["executable", "param1"]', doc: 'Configures the container executable; `CMD` arguments are appended to it.' },
  EXPOSE: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'EXPOSE <port>[/tcp|/udp]', doc: 'Documents the network port(s) the container listens on at runtime (publish with `-p`).' },
  USER: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'USER <user>[:<group>]', doc: 'Sets the non-root username or UID used for subsequent `RUN`, `CMD`, and `ENTRYPOINT` instructions.' },
  HEALTHCHECK: { chip: 'instruction', kind: 'keyword', origin: 'Dockerfile', sig: 'HEALTHCHECK [--interval=30s] [--timeout=5s] CMD <command>', doc: 'Tells the container runtime how to test whether the container process is still healthy.' }
}

const YAML_STDLIB: Record<string, StdlibEntry> = {
  on: { chip: 'key', kind: 'config-key', origin: 'GitHub Actions', sig: 'on: push | pull_request | workflow_dispatch | schedule', doc: 'Defines the event trigger(s) that start a GitHub Actions workflow.', docsUrl: 'https://docs.github.com/en/actions/using-workflows/workflow-syntax-for-github-actions#on' },
  jobs: { chip: 'key', kind: 'config-key', origin: 'GitHub Actions', sig: 'jobs:\n  <job_id>:\n    runs-on: ubuntu-latest', doc: 'Groups one or more jobs that run in parallel by default unless linked with `needs:`.' },
  'runs-on': { chip: 'key', kind: 'config-key', origin: 'GitHub Actions', sig: 'runs-on: ubuntu-latest | windows-latest | macos-latest', doc: 'Specifies the runner machine image or self-hosted runner labels for the job.' },
  steps: { chip: 'key', kind: 'config-key', origin: 'GitHub Actions', sig: 'steps:\n  - uses: actions/checkout@v4\n  - run: npm test', doc: 'Ordered sequence of shell commands (`run:`) and reusable actions (`uses:`) executed in the job.' },
  uses: { chip: 'key', kind: 'config-key', origin: 'GitHub Actions', sig: 'uses: owner/repo@v4 | ./.github/actions/local', doc: 'Selects an action or reusable workflow to run as part of a step (pin to a full commit SHA for supply-chain security).' },
  with: { chip: 'key', kind: 'config-key', origin: 'GitHub Actions', sig: 'with:\n  node-version: 22', doc: 'Map of input parameters passed to the action referenced by `uses:`.' },
  permissions: { chip: 'key', kind: 'config-key', origin: 'GitHub Actions', sig: 'permissions:\n  contents: read', doc: 'Restricts the `GITHUB_TOKEN` scopes granted to the workflow or job (principle of least privilege).' },
  concurrency: { chip: 'key', kind: 'config-key', origin: 'GitHub Actions', sig: 'concurrency:\n  group: ${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: true', doc: 'Ensures only a single workflow run or job in the same concurrency group executes at a time.' },
  strategy: { chip: 'key', kind: 'config-key', origin: 'GitHub Actions', sig: 'strategy:\n  fail-fast: false\n  matrix: ...', doc: 'Configures a build matrix across OSes, language versions, or target architectures.' },
  needs: { chip: 'key', kind: 'config-key', origin: 'GitHub Actions', sig: 'needs: [lint, test]', doc: 'Identifies jobs that must complete successfully before this job starts.' }
}

const TOML_INI_STDLIB: Record<string, StdlibEntry> = {
  package: { chip: 'section', kind: 'namespace', origin: 'Cargo.toml', sig: '[package]', doc: 'Defines Rust crate metadata (`name`, `version`, `edition`, `license`, `description`, `rust-version`).', docsUrl: 'https://doc.rust-lang.org/cargo/reference/manifest.html' },
  dependencies: { chip: 'section', kind: 'namespace', origin: 'Cargo.toml / pyproject.toml', sig: '[dependencies]', doc: 'Declares runtime package dependencies and version requirements.' },
  'dev-dependencies': { chip: 'section', kind: 'namespace', origin: 'Cargo.toml', sig: '[dev-dependencies]', doc: 'Declares dependencies used only for tests, examples, and benchmarks.' },
  workspace: { chip: 'section', kind: 'namespace', origin: 'Cargo.toml', sig: '[workspace]\nmembers = ["crates/*"]', doc: 'Defines a multi-crate Cargo workspace sharing one `Cargo.lock` and target directory.' },
  'profile.release': { chip: 'section', kind: 'namespace', origin: 'Cargo.toml', sig: '[profile.release]\nlto = true\npanic = "unwind"', doc: 'Configures compiler optimization level (`opt-level`), LTO, `codegen-units`, debug symbols, and `panic` strategy for release builds.' },
  project: { chip: 'section', kind: 'namespace', origin: 'pyproject.toml (PEP 621)', sig: '[project]', doc: 'Standard Python project metadata (`name`, `version`, `requires-python`, `dependencies`, `scripts`).', docsUrl: 'https://packaging.python.org/en/latest/guides/writing-pyproject-toml/' },
  'build-system': { chip: 'section', kind: 'namespace', origin: 'pyproject.toml (PEP 518)', sig: '[build-system]\nrequires = ["hatchling"]\nbuild-backend = "hatchling.build"', doc: 'Specifies the isolated PEP 517 build backend and build-time dependencies.' },
  '.ShellClassInfo': { chip: 'section', kind: 'namespace', origin: 'Windows desktop.ini', sig: '[.ShellClassInfo]', doc: 'Windows Explorer folder customization section (`IconResource`, `LocalizedResourceName`, `InfoTip`, `ConfirmFileOp`).' },
  LocalizedResourceName: { chip: 'key', kind: 'config-key', origin: 'Windows desktop.ini', sig: 'LocalizedResourceName=@%SystemRoot%\\system32\\shell32.dll,-21770', doc: 'Points Windows Explorer to a localized folder display name stored in a system DLL resource.' },
  IconResource: { chip: 'key', kind: 'config-key', origin: 'Windows desktop.ini', sig: 'IconResource=%SystemRoot%\\system32\\imageres.dll,-183', doc: 'Specifies the icon file and resource index displayed for the folder in Windows Explorer.' },
  edition: { chip: 'key', kind: 'config-key', origin: 'Cargo.toml', sig: 'edition = "2021" | "2024"', doc: 'Selects the Rust language edition governing syntax and prelude defaults for the crate.' },
  panic: { chip: 'key', kind: 'config-key', origin: 'Cargo.toml', sig: 'panic = "unwind" | "abort"', doc: 'Controls whether panics unwind stack frames (allowing `catch_unwind` and worker-thread recovery) or abort the process immediately.' }
}

// ── 7. Decorators, Attributes & Rust Macros ──────────────────────────────────

const DECORATORS_AND_MACROS: Record<string, StdlibEntry> = {
  // Python decorators
  '@dataclass': { chip: 'decorator', kind: 'decorator', origin: 'Python stdlib · dataclasses', moduleName: 'dataclasses', sig: '@dataclass(*, init=True, repr=True, eq=True, frozen=False, slots=False)', doc: 'Automatically generates `__init__`, `__repr__`, `__eq__`, and optional ordering/immutability methods from class type annotations.', docsUrl: 'https://docs.python.org/3/library/dataclasses.html#dataclasses.dataclass' },
  '@property': { chip: 'decorator', kind: 'decorator', origin: 'Python Built-in', sig: '@property', doc: 'Turns a method into a read-only managed attribute (pair with `@name.setter` for writes).' },
  '@staticmethod': { chip: 'decorator', kind: 'decorator', origin: 'Python Built-in', sig: '@staticmethod', doc: 'Defines a method inside a class that receives neither `self` nor `cls`.' },
  '@classmethod': { chip: 'decorator', kind: 'decorator', origin: 'Python Built-in', sig: '@classmethod', doc: 'Defines a method that receives the class `cls` as its first argument (commonly used for alternate constructors).' },
  '@abstractmethod': { chip: 'decorator', kind: 'decorator', origin: 'Python stdlib · abc', moduleName: 'abc', sig: '@abc.abstractmethod', doc: 'Marks a method on an `ABC` base class as abstract; concrete subclasses must implement it.' },
  '@lru_cache': { chip: 'decorator', kind: 'decorator', origin: 'Python stdlib · functools', moduleName: 'functools', sig: '@functools.lru_cache(maxsize=128, typed=False)', doc: 'Memoizes function return values in a Least-Recently-Used cache keyed by arguments.' },
  '@cache': { chip: 'decorator', kind: 'decorator', origin: 'Python stdlib · functools', moduleName: 'functools', sig: '@functools.cache', doc: 'Lightweight unbounded memoization cache (equivalent to `@lru_cache(maxsize=None)`, Python 3.9+).' },
  '@wraps': { chip: 'decorator', kind: 'decorator', origin: 'Python stdlib · functools', moduleName: 'functools', sig: '@functools.wraps(wrapped)', doc: 'Copies `__name__`, `__doc__`, and metadata from the wrapped function onto a decorator wrapper.' },
  '@contextmanager': { chip: 'decorator', kind: 'decorator', origin: 'Python stdlib · contextlib', moduleName: 'contextlib', sig: '@contextlib.contextmanager', doc: 'Converts a single-`yield` generator function into a `with`-statement context manager.' },
  '@asynccontextmanager': { chip: 'decorator', kind: 'decorator', origin: 'Python stdlib · contextlib', moduleName: 'contextlib', sig: '@contextlib.asynccontextmanager', doc: 'Converts an async generator function into an `async with` context manager.' },
  '@override': { chip: 'decorator', kind: 'decorator', origin: 'Python stdlib · typing (PEP 698)', moduleName: 'typing', sig: '@typing.override', doc: 'Signals to static type checkers that a method is intended to override a base-class method.' },
  '@final': { chip: 'decorator', kind: 'decorator', origin: 'Python stdlib · typing', moduleName: 'typing', sig: '@typing.final', doc: 'Indicates a class should not be subclassed or a method should not be overridden.' },
  '@overload': { chip: 'decorator', kind: 'decorator', origin: 'Python stdlib · typing', moduleName: 'typing', sig: '@typing.overload', doc: 'Declares an additional type-checking signature overload for a function implemented once below.' },

  // Rust attributes
  '#[derive]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[derive(Debug, Clone, PartialEq, Eq, ...)]', doc: 'Automatically generates standard or proc-macro trait implementations for a struct or enum.' },
  '#[allow]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[allow(lint_name)]', doc: 'Suppresses the specified compiler or Clippy lint warning on the annotated item or scope.' },
  '#[warn]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[warn(lint_name)]', doc: 'Emits a compiler warning when the specified lint triggers.' },
  '#[deny]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[deny(lint_name)]', doc: 'Promotes the specified lint to a hard compilation error.' },
  '#[cfg]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[cfg(predicate)]', doc: 'Conditionally compiles the annotated item based on target OS, architecture, features, or `test` mode.', example: '#[cfg(target_os = "windows")]' },
  '#[cfg_attr]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[cfg_attr(predicate, attr)]', doc: 'Conditionally applies `attr` only when configuration `predicate` holds.' },
  '#[test]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[test]', doc: 'Marks a function as a unit test executed by `cargo test`.' },
  '#[ignore]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[ignore = "reason"]', doc: 'Skips a `#[test]` by default unless `cargo test -- --ignored` is passed.' },
  '#[should_panic]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[should_panic(expected = "msg")]', doc: 'Marks a `#[test]` as passing only when it panics (optionally matching a substring).' },
  '#[inline]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[inline] | #[inline(always)] | #[inline(never)]', doc: 'Hints to LLVM whether to inline the function across call sites and crates.' },
  '#[deprecated]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[deprecated(since = "x.y.z", note = "use ...")]', doc: 'Marks an item as deprecated and triggers warnings at call sites.' },
  '#[must_use]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[must_use = "message"]', doc: 'Warns if a returned value of this function or type is silently discarded.' },
  '#[repr]': { chip: 'attr', kind: 'decorator', origin: 'Rust Attribute', sig: '#[repr(C | transparent | u8 | ...)]', doc: 'Controls the in-memory layout and ABI alignment of a struct or enum.' },
  '#[serde]': { chip: 'attr', kind: 'decorator', origin: 'serde', sig: '#[serde(rename_all = "camelCase", default, skip_serializing_if = ...)]', doc: 'Configures Serde serialization and deserialization behavior on types and fields.' },
  '#[tokio::main]': { chip: 'attr', kind: 'decorator', origin: 'tokio', sig: '#[tokio::main]', doc: 'Marks an `async fn main()` entry point and initializes the Tokio async runtime.' },
  '#[tokio::test]': { chip: 'attr', kind: 'decorator', origin: 'tokio', sig: '#[tokio::test]', doc: 'Marks an `async fn` as a Tokio-backed asynchronous unit test.' },

  // Rust built-in macros
  'println!': { chip: 'macro', kind: 'macro', origin: 'std::println', sig: 'println!("format {}", args...)', doc: 'Prints formatted text to standard output with a trailing newline.' },
  'eprintln!': { chip: 'macro', kind: 'macro', origin: 'std::eprintln', sig: 'eprintln!("format {}", args...)', doc: 'Prints formatted text to standard error with a trailing newline.' },
  'print!': { chip: 'macro', kind: 'macro', origin: 'std::print', sig: 'print!("format {}", args...)', doc: 'Prints formatted text to standard output without a trailing newline.' },
  'format!': { chip: 'macro', kind: 'macro', origin: 'std::format', sig: 'format!("format {}", args...) -> String', doc: 'Creates a heap-allocated `String` using interpolation of runtime expressions.' },
  'vec!': { chip: 'macro', kind: 'macro', origin: 'std::vec', sig: 'vec![a, b, c] | vec![val; len]', doc: 'Constructs a `Vec<T>` from explicit elements or a repeated value.' },
  'todo!': { chip: 'macro', kind: 'macro', origin: 'core::todo', sig: 'todo!([message]) -> !', doc: 'Indicates unfinished code; typechecks as `!` (never) and panics at runtime if reached.' },
  'unimplemented!': { chip: 'macro', kind: 'macro', origin: 'core::unimplemented', sig: 'unimplemented!([message]) -> !', doc: 'Indicates unimplemented code by panicking with `"not implemented"`.' },
  'unreachable!': { chip: 'macro', kind: 'macro', origin: 'core::unreachable', sig: 'unreachable!([message]) -> !', doc: 'Asserts a code branch is logically impossible to reach; panics if entered.' },
  'panic!': { chip: 'macro', kind: 'macro', origin: 'std::panic', sig: 'panic!("msg {}", args...) -> !', doc: 'Aborts the current thread with a formatted panic message and unwinds the stack.' },
  'assert!': { chip: 'macro', kind: 'macro', origin: 'core::assert', sig: 'assert!(cond[, "msg", ...])', doc: 'Panics at runtime if boolean expression `cond` evaluates to `false`.' },
  'assert_eq!': { chip: 'macro', kind: 'macro', origin: 'core::assert_eq', sig: 'assert_eq!(left, right[, "msg", ...])', doc: 'Asserts that two expressions are equal (`==`) and prints both values via `Debug` on failure.' },
  'assert_ne!': { chip: 'macro', kind: 'macro', origin: 'core::assert_ne', sig: 'assert_ne!(left, right[, "msg", ...])', doc: 'Asserts that two expressions are NOT equal (`!=`).' },
  'dbg!': { chip: 'macro', kind: 'macro', origin: 'std::dbg', sig: 'dbg!(expr) -> T', doc: 'Prints file, line, source expression, and `Debug` value to stderr, then returns ownership of `expr`.' },
  'matches!': { chip: 'macro', kind: 'macro', origin: 'core::matches', sig: 'matches!(expr, Pattern [if guard]) -> bool', doc: 'Returns `true` if `expr` matches the given pattern (and optional guard).' },
  'include_str!': { chip: 'macro', kind: 'macro', origin: 'core::include_str', sig: "include_str!(\"path\") -> &'static str", doc: "Embeds a UTF-8 file into the compiled binary at compile time as a `&'static str`." },
  'include_bytes!': { chip: 'macro', kind: 'macro', origin: 'core::include_bytes', sig: "include_bytes!(\"path\") -> &'static [u8; N]", doc: 'Embeds a file into the compiled binary at compile time as a static byte array.' },
  'env!': { chip: 'macro', kind: 'macro', origin: 'core::env', sig: "env!(\"VAR_NAME\") -> &'static str", doc: 'Inspects an environment variable at compile time (fails compilation if unset).' },
  'cfg!': { chip: 'macro', kind: 'macro', origin: 'core::cfg', sig: 'cfg!(predicate) -> bool', doc: 'Evaluates a compile-time configuration predicate to a boolean literal.' },
  'write!': { chip: 'macro', kind: 'macro', origin: 'core::write', sig: 'write!(dst, "format {}", args...) -> Result<(), Error>', doc: 'Writes formatted data into a buffer (`fmt::Write` or `io::Write`).' },
  'writeln!': { chip: 'macro', kind: 'macro', origin: 'core::writeln', sig: 'writeln!(dst, "format {}", args...) -> Result<(), Error>', doc: 'Writes formatted data with a trailing newline into a writer.' }
}

// ── Public Lookup Functions ──────────────────────────────────────────────────

function lookupStdlibMap(
  fam: LangFamily,
  candidates: readonly string[]
): { key: string; entry: StdlibEntry } | null {
  const stdMap =
    fam === 'jsts'
      ? JSTS_STDLIB
      : fam === 'rust'
        ? RUST_STDLIB
        : fam === 'python'
          ? PYTHON_STDLIB
          : fam === 'go'
            ? GO_STDLIB
            : fam === 'css'
              ? CSS_STDLIB
              : fam === 'sql'
                ? SQL_STDLIB
                : fam === 'cfamily'
                  ? CFAMILY_STDLIB
                  : fam === 'dockerfile'
                    ? DOCKERFILE_STDLIB
                    : fam === 'yaml'
                      ? YAML_STDLIB
                      : fam === 'toml' || fam === 'ini'
                        ? TOML_INI_STDLIB
                        : null
  if (!stdMap) return null

  const caseInsensitive = fam === 'sql' || fam === 'css' || fam === 'dockerfile'
  for (const cand of candidates) {
    if (!cand) continue
    if (stdMap[cand]) return { key: cand, entry: stdMap[cand] }
    if (fam === 'jsts' && cand.startsWith('node:')) {
      const stripped = cand.slice(5)
      if (stdMap[stripped]) return { key: cand, entry: stdMap[stripped] }
    }
    if (fam === 'cfamily') {
      const angled = cand.startsWith('<') ? cand : `<${cand}>`
      if (stdMap[angled]) return { key: angled, entry: stdMap[angled] }
    }
    if (caseInsensitive) {
      const key = fam === 'dockerfile' ? cand.toUpperCase() : cand.toLowerCase()
      if (stdMap[key]) return { key, entry: stdMap[key] }
    }
  }
  return null
}

export function lookupBuiltinMember(
  langId: string,
  moduleName: string,
  memberName: string
): BuiltinHoverInfo | null {
  const fam = toLangFamily(langId)
  const sep = fam === 'rust' || fam === 'cfamily' ? '::' : '.'
  const cleanMod = moduleName.replace(/^node:/, '')
  const shortMod = cleanMod.includes('/') ? cleanMod.split('/').pop()! : cleanMod
  return lookupBuiltinHover(langId, memberName, {
    moduleName: cleanMod,
    qualifiedName: `${shortMod}${sep}${memberName}`
  })
}

export function lookupBuiltinHover(
  langId: string,
  word: string,
  opts?: {
    tokenCategory?: string
    lineText?: string
    inCondition?: boolean
    moduleName?: string
    qualifiedName?: string
  }
): BuiltinHoverInfo | null {
  const raw = (word || '').trim()
  if (!raw) return null
  const fam = toLangFamily(langId)
  const lower = raw.toLowerCase()

  // 1. PowerShell
  if (fam === 'powershell') {
    const provHit = PS_PROVIDERS[lower]
    if (provHit) {
      return makeDef({
        name: raw,
        kindChip: 'provider',
        symbolKind: 'namespace',
        originLabel: `PowerShell ${provHit[0]}`,
        signature: `${raw}\\...`,
        docSummary: provHit[1],
        exampleCode: provHit[2],
        docsUrl: 'https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_providers'
      })
    }

    // Dynamic `$env:NAME`
    const envM = /^\$env:([A-Za-z0-9_().-]+)$/i.exec(raw)
    if (envM) {
      const envName = envM[1]
      const known = COMMON_ENV_DESCRIPTIONS[envName.toUpperCase()]
      return makeVar(
        `$env:${envName}`,
        'PowerShell Environment',
        'string',
        known
          ? `${known} Accessed via the PowerShell \`Env:\` drive.`
          : `Process environment variable \`${envName}\` accessed through PowerShell's \`Env:\` provider.`,
        {
          kindChip: 'env',
          signature: `$env:${envName}: string`,
          exampleCode: `$val = $env:${envName}`
        }
      )
    }

    // Automatic / preference variables (`$PSScriptRoot`, `$_`, `$?`, etc.)
    const psVarKey = lower.startsWith('$') ? lower : `$${lower}`
    const autoHit = PS_AUTO_VARS[psVarKey]
    if (autoHit && (raw.startsWith('$') || opts?.tokenCategory === 'env-var')) {
      return makeVar(
        raw.startsWith('$') ? raw : `$${raw}`,
        'PowerShell Automatic Variable',
        autoHit[0],
        autoHit[1],
        { kindChip: 'auto var', exampleCode: autoHit[2] }
      )
    }

    // PowerShell dash operators (`-eq`, `-match`, `-replace`, ...)
    const opHit = PS_OPERATORS[lower]
    if (opHit) {
      return makeDef({
        name: lower,
        kindChip: 'operator',
        symbolKind: 'operator',
        originLabel: `PowerShell ${opHit[0]} Operator`,
        signature: `<lhs> ${lower} <rhs>`,
        docSummary: opHit[1],
        exampleCode: opHit[2]
      })
    }

    // Core cmdlets & aliases
    const cmdHit = PS_CMDLETS_MAP.get(lower)
    if (cmdHit) return cmdHit
    const aliasHit = PS_ALIASES_MAP.get(lower)
    if (aliasHit) return aliasHit
  }

  // 2. Windows CMD / Batch
  if (fam === 'bat') {
    // Dynamic `%~dp0` / `%~nx1` / `%%~fni` modifier decoder
    if (raw.includes('~') && raw.startsWith('%')) {
      const decoded = decodeBatchModifier(raw)
      if (decoded) return decoded
    }

    // `%VAR%` / `!VAR!` dynamic & environment variables
    const strippedVar = raw.replace(/^[%!]|[%!]$/g, '').split(':')[0]
    if (raw.startsWith('%') || raw.startsWith('!') || opts?.tokenCategory === 'env-var') {
      const upper = strippedVar.toUpperCase()
      const dynHit = BATCH_DYNAMIC_VARS[upper]
      if (dynHit) {
        return makeVar(
          `%${upper}%`,
          'CMD Dynamic Variable',
          dynHit[0],
          dynHit[1],
          { kindChip: 'env' }
        )
      }
      const envDesc = COMMON_ENV_DESCRIPTIONS[upper]
      if (envDesc) {
        return makeVar(
          `%${upper}%`,
          'Windows Environment Variable',
          'string',
          envDesc,
          { kindChip: 'env' }
        )
      }
    }

    // Batch commands
    const batCmd = BATCH_COMMANDS_SPEC[lower]
    if (batCmd) {
      return makeDef({
        name: lower,
        kindChip: 'command',
        symbolKind: 'function',
        originLabel: 'CMD / Batch Built-in',
        signature: batCmd[0],
        docSummary: batCmd[1],
        exampleCode: batCmd[2],
        deprecated: batCmd[3] ? 'Removed in Windows 11 24H2+; use PowerShell Get-CimInstance' : undefined,
        docsUrl: `https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/${lower}`
      })
    }
  }

  // 3. VBScript / WSF
  if (fam === 'vbscript') {
    const objHit = VBS_OBJECTS_AND_CONSTS[lower]
    if (objHit) {
      const isVar = objHit[0] === 'const' || objHit[0] === 'property' || objHit[0] === 'object'
      return {
        name: raw,
        cardType: isVar ? 'variable' : 'definition',
        kindChip: objHit[0],
        symbolKind: objHit[0] === 'method' ? 'method' : 'variable',
        originLabel: 'VBScript / WSH Built-in',
        signature: objHit[1],
        typeBadge: objHit[0] === 'const' ? 'Constant' : undefined,
        docSummary: objHit[2],
        isBuiltin: true
      }
    }
    const fnHit = VBS_FUNCTIONS_SPEC[lower]
    if (fnHit) {
      return makeDef({
        name: fnHit[0].split('(')[0],
        kindChip: 'builtin',
        symbolKind: 'function',
        originLabel: 'VBScript Built-in',
        signature: fnHit[0],
        docSummary: fnHit[1],
        returnsDoc: fnHit[2],
        exampleCode: fnHit[3]
      })
    }
  }

  // 4. Bash / Shell (special params, expansions, test flags, builtins, AND POSIX CLI tools!)
  if (fam === 'shell') {
    if (raw.startsWith('${') && raw.endsWith('}')) {
      const decoded = decodeShellExpansion(raw)
      if (decoded) return decoded
    }

    const shVarKey = lower.startsWith('$') ? lower : `$${lower}`
    if (raw.startsWith('$')) {
      if (/^\$[1-9]$/.test(raw)) {
        return makeVar(
          raw,
          'Shell Positional Parameter',
          'string',
          `Positional argument #${raw[1]} passed to the current script or function. Quote as \`"${raw}"\` to prevent word splitting.`,
          { kindChip: 'param' }
        )
      }
      const spHit = SHELL_SPECIAL_PARAMS[shVarKey]
      if (spHit) {
        return makeVar(raw, 'Shell Special Parameter', spHit[0], spHit[1], { kindChip: 'special' })
      }
      const envHit = COMMON_ENV_DESCRIPTIONS[raw.slice(1).toUpperCase()]
      if (envHit) {
        return makeVar(raw, 'Shell Environment Variable', 'string', envHit, { kindChip: 'env' })
      }
    }

    const inTestCtx =
      opts?.tokenCategory === 'cmdlet-flag' ||
      opts?.inCondition ||
      (opts?.lineText ? /[\[\]]|\btest\b/.test(opts.lineText) : false)
    if (inTestCtx && SHELL_TEST_FLAGS[raw]) {
      return makeDef({
        name: raw,
        kindChip: 'test flag',
        symbolKind: 'operator',
        originLabel: 'POSIX / Bash Test Operator',
        signature: `[ ${raw} ... ]`,
        docSummary: SHELL_TEST_FLAGS[raw]
      })
    }

    const shBuiltin = SHELL_BUILTINS[raw]
    if (shBuiltin) {
      return makeDef({
        name: raw,
        kindChip: 'builtin',
        symbolKind: 'function',
        originLabel: 'Shell Built-in',
        signature: shBuiltin[0],
        docSummary: shBuiltin[1],
        exampleCode: shBuiltin[2]
      })
    }

    const cliHit = POSIX_CLI_TOOLS[raw]
    if (cliHit) {
      return stdlibToInfo(raw, cliHit)
    }
  }

  // 5. Decorators / Rust Attributes / Rust Macros
  const decDirect =
    DECORATORS_AND_MACROS[raw] ??
    DECORATORS_AND_MACROS[raw.replace(/^#!/, '#')] ??
    (opts?.qualifiedName ? DECORATORS_AND_MACROS[opts.qualifiedName] : undefined)
  if (decDirect) {
    return stdlibToInfo(raw, decDirect)
  }

  // 6. Qualified & Unqualified Per-Language Built-in Types, Utility Types & Core Stdlib
  const stdCandidates: string[] = []
  if (opts?.qualifiedName) {
    stdCandidates.push(opts.qualifiedName)
    if (opts.qualifiedName.startsWith('node:')) {
      stdCandidates.push(opts.qualifiedName.slice(5))
    }
  }
  if (opts?.moduleName) {
    const cleanMod = opts.moduleName.replace(/^node:/, '')
    const sep = fam === 'rust' || fam === 'cfamily' ? '::' : '.'
    const slashParts = cleanMod.includes('/') ? cleanMod.split('/').filter(Boolean) : []
    const lastSeg = slashParts.length > 0 ? slashParts[slashParts.length - 1] : cleanMod
    const firstSeg = slashParts.length > 0 ? slashParts[0] : cleanMod
    if (raw !== cleanMod && raw !== lastSeg) {
      stdCandidates.push(`${cleanMod}${sep}${raw}`)
      if (firstSeg !== cleanMod) stdCandidates.push(`${firstSeg}${sep}${raw}`)
      if (lastSeg !== cleanMod && lastSeg !== firstSeg) stdCandidates.push(`${lastSeg}${sep}${raw}`)
    }
  }
  stdCandidates.push(raw)
  if (raw.startsWith('node:')) stdCandidates.push(raw.slice(5))

  const stdHit = lookupStdlibMap(fam, stdCandidates)
  if (stdHit) {
    return stdlibToInfo(stdHit.key, stdHit.entry)
  }

  // 7. Language Keywords (per-language tailored overrides first, then universal fallback)
  const langKwTable = LANG_KEYWORD_OVERRIDES[fam]
  const langKwHit =
    langKwTable?.[raw] ??
    (fam === 'sql' || fam === 'vbscript' || fam === 'powershell' || fam === 'bat'
      ? langKwTable?.[lower]
      : undefined)
  if (langKwHit) {
    return makeDef({
      name: raw,
      kindChip: 'keyword',
      symbolKind: 'keyword',
      originLabel: `${LANG_DISPLAY[fam]} Keyword`,
      signature: langKwHit[0],
      docSummary: langKwHit[1],
      exampleCode: langKwHit[2]
    })
  }

  const commonKw =
    COMMON_KEYWORDS[raw] ??
    (fam === 'vbscript' || fam === 'powershell' || fam === 'sql' ? COMMON_KEYWORDS[lower] : undefined)
  if (commonKw) {
    return makeDef({
      name: raw,
      kindChip: 'keyword',
      symbolKind: 'keyword',
      originLabel: `${LANG_DISPLAY[fam]} Keyword`,
      signature: commonKw[0],
      docSummary: commonKw[1]
    })
  }

  return null
}

// ── 8. Deep Standard Type & Multi-Hop Chained Member Reference Catalog ───────

interface TypeMethodSpec {
  sig: string
  doc: string
  kind?: 'method' | 'property' | 'function'
  params?: BuiltinHoverParam[]
  returns?: string
  throws?: string
  returnType?: string
  docsUrl?: string
}

const PYTHON_MAPPING_METHODS: Record<string, TypeMethodSpec> = {
  pop: {
    sig: '(method) def pop(key: _KT, default: _T = ...) -> _VT | _T',
    doc: 'Removes the specified key from the mapping and returns its associated value. If `key` is absent, returns `default` when provided; otherwise raises `KeyError`.',
    params: [
      { name: 'key', type: '_KT', doc: 'Key to remove from the mapping' },
      { name: 'default', type: '_T', defaultValue: '...', doc: 'Fallback value returned when `key` is not present' }
    ],
    returns: 'Removed value associated with `key`, or `default` if absent',
    throws: '`KeyError` if `key` is not in the mapping and `default` is not provided',
    docsUrl: 'https://docs.python.org/3/library/stdtypes.html#dict.pop'
  },
  get: {
    sig: '(method) def get(key: _KT, default: _T = None) -> _VT | _T',
    doc: 'Returns the value for `key` if present in the mapping, otherwise returns `default` (`None` if omitted) without raising `KeyError`.',
    params: [
      { name: 'key', type: '_KT', doc: 'Key to look up' },
      { name: 'default', type: '_T', defaultValue: 'None', doc: 'Value returned when `key` is absent' }
    ],
    returns: 'Mapped value or `default`',
    docsUrl: 'https://docs.python.org/3/library/stdtypes.html#dict.get'
  },
  setdefault: {
    sig: '(method) def setdefault(key: _KT, default: _VT = None) -> _VT',
    doc: 'If `key` is in the mapping, returns its value. Otherwise inserts `key` with value `default` and returns `default`.',
    params: [
      { name: 'key', type: '_KT', doc: 'Key to look up or insert' },
      { name: 'default', type: '_VT', defaultValue: 'None', doc: 'Value inserted when `key` is missing' }
    ],
    returns: 'Existing or newly inserted value for `key`'
  },
  update: {
    sig: '(method) def update(m: Mapping[_KT, _VT] | Iterable[tuple[_KT, _VT]], **kwargs: _VT) -> None',
    doc: 'Updates the mapping in place with key/value pairs from `m` and/or keyword arguments, overwriting existing keys.',
    returns: '`None`'
  },
  keys: {
    sig: '(method) def keys() -> KeysView[_KT]',
    doc: 'Returns a dynamic view object displaying all keys in the mapping.',
    returns: '`KeysView[_KT]`'
  },
  values: {
    sig: '(method) def values() -> ValuesView[_VT]',
    doc: 'Returns a dynamic view object displaying all values in the mapping.',
    returns: '`ValuesView[_VT]`'
  },
  items: {
    sig: '(method) def items() -> ItemsView[_KT, _VT]',
    doc: 'Returns a dynamic view object of `(key, value)` tuple pairs in the mapping.',
    returns: '`ItemsView[_KT, _VT]`'
  },
  clear: {
    sig: '(method) def clear() -> None',
    doc: 'Removes all entries from the mapping in place.',
    returns: '`None`'
  },
  copy: {
    sig: '(method) def copy() -> dict[_KT, _VT]',
    doc: 'Returns a shallow `dict` copy of the mapping.',
    returns: '`dict[_KT, _VT]`',
    returnType: 'dict'
  },
  popitem: {
    sig: '(method) def popitem() -> tuple[_KT, _VT]',
    doc: 'Removes and returns the last inserted `(key, value)` pair (LIFO order in Python 3.7+).',
    throws: '`KeyError` if the mapping is empty',
    returns: '`tuple[_KT, _VT]`'
  },
  fromkeys: {
    sig: '(classmethod) def fromkeys(iterable: Iterable[_KT], value: _VT = None) -> dict[_KT, _VT]',
    doc: 'Creates a new dictionary with keys drawn from `iterable` and every value initialized to `value`.',
    returns: '`dict[_KT, _VT]`',
    returnType: 'dict'
  }
}

const PYTHON_ENVIRON_METHODS: Record<string, TypeMethodSpec> = {
  ...PYTHON_MAPPING_METHODS,
  pop: {
    sig: '(method) def pop(key: str, default: _T = ...) -> str | _T',
    doc: 'Removes environment variable `key` from `os.environ` (unsetting it in the OS process environment) and returns its previous string value. If `key` is absent, returns `default` when provided; otherwise raises `KeyError`.',
    params: [
      { name: 'key', type: 'str', doc: 'Environment variable name to unset and remove' },
      { name: 'default', type: '_T', defaultValue: '...', doc: 'Fallback value returned when `key` is not set' }
    ],
    returns: '`str | _T` — Previous environment variable value, or `default` if unset',
    throws: '`KeyError` if `key` is not present in `os.environ` and `default` is not provided',
    returnType: 'str',
    docsUrl: 'https://docs.python.org/3/library/stdtypes.html#dict.pop'
  },
  get: {
    sig: '(method) def get(key: str, default: _T = None) -> str | _T',
    doc: 'Returns the string value of environment variable `key` if set, otherwise returns `default` (`None` if omitted).',
    params: [
      { name: 'key', type: 'str', doc: 'Environment variable name' },
      { name: 'default', type: '_T', defaultValue: 'None', doc: 'Fallback value when unset' }
    ],
    returns: '`str | _T`',
    returnType: 'str',
    docsUrl: 'https://docs.python.org/3/library/os.html#os.environ'
  },
  setdefault: {
    sig: '(method) def setdefault(key: str, default: str) -> str',
    doc: 'Returns the current value of environment variable `key` if present; otherwise sets it in the OS environment to `default` and returns `default`.',
    params: [
      { name: 'key', type: 'str', doc: 'Environment variable name' },
      { name: 'default', type: 'str', doc: 'Value assigned when `key` is unset' }
    ],
    returns: '`str`',
    returnType: 'str'
  },
  update: {
    sig: '(method) def update(m: Mapping[str, str] | Iterable[tuple[str, str]], **kwargs: str) -> None',
    doc: 'Updates the process environment with string key/value pairs from `m` and/or keyword arguments.',
    returns: '`None`'
  },
  copy: {
    sig: '(method) def copy() -> dict[str, str]',
    doc: 'Returns a detached shallow `dict[str, str]` snapshot of the current process environment.',
    returns: '`dict[str, str]`',
    returnType: 'dict'
  }
}

const PYTHON_TYPE_METHODS: Record<string, { origin: string; docsBase?: string; methods: Record<string, TypeMethodSpec> }> = {
  'os._Environ': {
    origin: 'Python stdlib · os.environ (MutableMapping)',
    docsBase: 'https://docs.python.org/3/library/os.html#os.environ',
    methods: PYTHON_ENVIRON_METHODS
  },
  dict: {
    origin: 'Python Built-in · dict',
    docsBase: 'https://docs.python.org/3/library/stdtypes.html#mapping-types-dict',
    methods: PYTHON_MAPPING_METHODS
  },
  MutableMapping: {
    origin: 'Python stdlib · collections.abc.MutableMapping',
    docsBase: 'https://docs.python.org/3/library/collections.abc.html#collections.abc.MutableMapping',
    methods: PYTHON_MAPPING_METHODS
  },
  Mapping: {
    origin: 'Python stdlib · collections.abc.Mapping',
    docsBase: 'https://docs.python.org/3/library/collections.abc.html#collections.abc.Mapping',
    methods: {
      get: PYTHON_MAPPING_METHODS.get,
      keys: PYTHON_MAPPING_METHODS.keys,
      values: PYTHON_MAPPING_METHODS.values,
      items: PYTHON_MAPPING_METHODS.items
    }
  },
  list: {
    origin: 'Python Built-in · list',
    docsBase: 'https://docs.python.org/3/library/stdtypes.html#list',
    methods: {
      append: { sig: '(method) def append(object: _T) -> None', doc: 'Appends `object` to the end of the list in place in amortized O(1) time.', params: [{ name: 'object', type: '_T', doc: 'Element to append' }], returns: '`None`' },
      extend: { sig: '(method) def extend(iterable: Iterable[_T]) -> None', doc: 'Extends the list in place by appending all elements from `iterable`.', returns: '`None`' },
      insert: { sig: '(method) def insert(index: int, object: _T) -> None', doc: 'Inserts `object` before position `index`.', returns: '`None`' },
      pop: { sig: '(method) def pop(index: int = -1) -> _T', doc: 'Removes and returns the item at `index` (defaults to the last element).', params: [{ name: 'index', type: 'int', defaultValue: '-1', doc: 'Zero-based position to remove' }], throws: '`IndexError` if the list is empty or `index` is out of range', returns: 'Removed element `_T`' },
      remove: { sig: '(method) def remove(value: _T) -> None', doc: 'Removes the first occurrence of `value` from the list in place.', throws: '`ValueError` if `value` is not present', returns: '`None`' },
      clear: { sig: '(method) def clear() -> None', doc: 'Removes all elements from the list in place.', returns: '`None`' },
      index: { sig: '(method) def index(value: _T, start: int = 0, stop: int = sys.maxsize) -> int', doc: 'Returns the zero-based index of the first element equal to `value`.', throws: '`ValueError` if `value` is not present', returns: '`int`' },
      count: { sig: '(method) def count(value: _T) -> int', doc: 'Returns the number of occurrences of `value` in the list.', returns: '`int`' },
      sort: { sig: '(method) def sort(*, key: Callable[[_T], Any] | None = None, reverse: bool = False) -> None', doc: 'Sorts the list in place using Timsort (guaranteed stable).', returns: '`None`' },
      reverse: { sig: '(method) def reverse() -> None', doc: 'Reverses the elements of the list in place.', returns: '`None`' },
      copy: { sig: '(method) def copy() -> list[_T]', doc: 'Returns a shallow copy of the list.', returns: '`list[_T]`', returnType: 'list' }
    }
  },
  Sequence: {
    origin: 'Python stdlib · collections.abc.Sequence',
    methods: {
      index: { sig: '(method) def index(value: Any, start: int = 0, stop: int = ...) -> int', doc: 'Returns the first index where `value` occurs in the sequence.', throws: '`ValueError` if absent', returns: '`int`' },
      count: { sig: '(method) def count(value: Any) -> int', doc: 'Returns the number of occurrences of `value` in the sequence.', returns: '`int`' }
    }
  },
  set: {
    origin: 'Python Built-in · set',
    docsBase: 'https://docs.python.org/3/library/stdtypes.html#set',
    methods: {
      add: { sig: '(method) def add(element: _T) -> None', doc: 'Adds `element` to the set if not already present.', returns: '`None`' },
      remove: { sig: '(method) def remove(element: _T) -> None', doc: 'Removes `element` from the set.', throws: '`KeyError` if `element` is not in the set', returns: '`None`' },
      discard: { sig: '(method) def discard(element: _T) -> None', doc: 'Removes `element` from the set if present; no-op if absent.', returns: '`None`' },
      pop: { sig: '(method) def pop() -> _T', doc: 'Removes and returns an arbitrary element from the set.', throws: '`KeyError` if the set is empty', returns: 'Removed element `_T`' },
      clear: { sig: '(method) def clear() -> None', doc: 'Removes all elements from the set.', returns: '`None`' },
      update: { sig: '(method) def update(*others: Iterable[_T]) -> None', doc: 'Adds all elements from the given iterables into the set in place.', returns: '`None`' },
      union: { sig: '(method) def union(*others: Iterable[_T]) -> set[_T]', doc: 'Returns a new set containing elements from this set and all `others`.', returns: '`set[_T]`', returnType: 'set' },
      intersection: { sig: '(method) def intersection(*others: Iterable[Any]) -> set[_T]', doc: 'Returns a new set with elements common to this set and all `others`.', returns: '`set[_T]`', returnType: 'set' },
      difference: { sig: '(method) def difference(*others: Iterable[Any]) -> set[_T]', doc: 'Returns a new set with elements in this set that are not in `others`.', returns: '`set[_T]`', returnType: 'set' },
      issubset: { sig: '(method) def issubset(other: Iterable[Any]) -> bool', doc: 'Tests whether every element in this set is contained in `other`.', returns: '`bool`' },
      issuperset: { sig: '(method) def issuperset(other: Iterable[Any]) -> bool', doc: 'Tests whether every element in `other` is contained in this set.', returns: '`bool`' }
    }
  },
  str: {
    origin: 'Python Built-in · str',
    docsBase: 'https://docs.python.org/3/library/stdtypes.html#string-methods',
    methods: {
      split: { sig: '(method) def split(sep: str | None = None, maxsplit: int = -1) -> list[str]', doc: 'Returns a list of substrings split by `sep`. When `sep` is `None`, splits on runs of arbitrary whitespace and discards empty outer segments.', params: [{ name: 'sep', type: 'str | None', defaultValue: 'None', doc: 'Delimiter string (`None` splits on whitespace)' }, { name: 'maxsplit', type: 'int', defaultValue: '-1', doc: 'Maximum number of splits (`-1` = unlimited)' }], returns: '`list[str]`', returnType: 'list' },
      rsplit: { sig: '(method) def rsplit(sep: str | None = None, maxsplit: int = -1) -> list[str]', doc: 'Splits the string starting from the right end.', returns: '`list[str]`', returnType: 'list' },
      splitlines: { sig: '(method) def splitlines(keepends: bool = False) -> list[str]', doc: 'Splits the string at line boundaries (`\\n`, `\\r\\n`, `\\r`, etc.).', returns: '`list[str]`', returnType: 'list' },
      join: { sig: '(method) def join(iterable: Iterable[str]) -> str', doc: 'Concatenates strings in `iterable` using this string as the separator.', params: [{ name: 'iterable', type: 'Iterable[str]', doc: 'Sequence of strings to concatenate' }], returns: '`str`', returnType: 'str' },
      strip: { sig: '(method) def strip(chars: str | None = None) -> str', doc: 'Returns a copy of the string with leading and trailing characters in `chars` (whitespace by default) removed.', returns: '`str`', returnType: 'str' },
      lstrip: { sig: '(method) def lstrip(chars: str | None = None) -> str', doc: 'Returns a copy with leading characters in `chars` (whitespace by default) removed.', returns: '`str`', returnType: 'str' },
      rstrip: { sig: '(method) def rstrip(chars: str | None = None) -> str', doc: 'Returns a copy with trailing characters in `chars` (whitespace by default) removed.', returns: '`str`', returnType: 'str' },
      replace: { sig: '(method) def replace(old: str, new: str, count: int = -1) -> str', doc: 'Returns a copy with occurrences of substring `old` replaced by `new`.', returns: '`str`', returnType: 'str' },
      startswith: { sig: '(method) def startswith(prefix: str | tuple[str, ...], start: int = ..., end: int = ...) -> bool', doc: 'Returns `True` if the string starts with `prefix` (or any entry of a tuple of prefixes).', returns: '`bool`' },
      endswith: { sig: '(method) def endswith(suffix: str | tuple[str, ...], start: int = ..., end: int = ...) -> bool', doc: 'Returns `True` if the string ends with `suffix` (or any entry of a tuple of suffixes).', returns: '`bool`' },
      find: { sig: '(method) def find(sub: str, start: int = ..., end: int = ...) -> int', doc: 'Returns the lowest index where substring `sub` is found, or `-1` if absent.', returns: '`int`' },
      index: { sig: '(method) def index(sub: str, start: int = ..., end: int = ...) -> int', doc: 'Like `find()`, but raises `ValueError` when substring `sub` is not found.', throws: '`ValueError` if not found', returns: '`int`' },
      format: { sig: '(method) def format(*args: Any, **kwargs: Any) -> str', doc: 'Performs string formatting using `{}` replacement fields.', returns: '`str`', returnType: 'str' },
      encode: { sig: '(method) def encode(encoding: str = "utf-8", errors: str = "strict") -> bytes', doc: 'Encodes the string into `bytes` using the specified codec.', returns: '`bytes`', returnType: 'bytes' },
      lower: { sig: '(method) def lower() -> str', doc: 'Returns a copy of the string converted to lowercase.', returns: '`str`', returnType: 'str' },
      upper: { sig: '(method) def upper() -> str', doc: 'Returns a copy of the string converted to uppercase.', returns: '`str`', returnType: 'str' },
      removeprefix: { sig: '(method) def removeprefix(prefix: str) -> str', doc: 'If the string starts with `prefix`, returns `string[len(prefix):]`; otherwise returns a copy unchanged (Python 3.9+).', returns: '`str`', returnType: 'str' },
      removesuffix: { sig: '(method) def removesuffix(suffix: str) -> str', doc: 'If the string ends with non-empty `suffix`, returns `string[:-len(suffix)]`; otherwise returns a copy unchanged (Python 3.9+).', returns: '`str`', returnType: 'str' },
      partition: { sig: '(method) def partition(sep: str) -> tuple[str, str, str]', doc: 'Splits the string at the first occurrence of `sep` and returns `(head, sep, tail)`.', returns: '`tuple[str, str, str]`' }
    }
  },
  bytes: {
    origin: 'Python Built-in · bytes',
    docsBase: 'https://docs.python.org/3/library/stdtypes.html#bytes',
    methods: {
      decode: { sig: '(method) def decode(encoding: str = "utf-8", errors: str = "strict") -> str', doc: 'Decodes the byte sequence into a Unicode `str` using the specified codec.', params: [{ name: 'encoding', type: 'str', defaultValue: '"utf-8"', doc: 'Character encoding name' }, { name: 'errors', type: 'str', defaultValue: '"strict"', doc: 'Error handler (`strict`, `ignore`, `replace`)' }], throws: '`UnicodeDecodeError` when invalid byte sequences are encountered under `strict` mode', returns: '`str`', returnType: 'str' },
      hex: { sig: '(method) def hex(sep: str | bytes = ..., bytes_per_sep: int = 1) -> str', doc: 'Returns a hexadecimal string representation of the byte sequence.', returns: '`str`', returnType: 'str' },
      fromhex: { sig: '(classmethod) def fromhex(string: str) -> bytes', doc: 'Constructs a `bytes` object from a string containing hexadecimal digit pairs.', returns: '`bytes`', returnType: 'bytes' },
      split: { sig: '(method) def split(sep: bytes | None = None, maxsplit: int = -1) -> list[bytes]', doc: 'Splits the bytes object using delimiter `sep`.', returns: '`list[bytes]`', returnType: 'list' },
      strip: { sig: '(method) def strip(bytes: bytes | None = None) -> bytes', doc: 'Returns a copy with leading and trailing specified bytes removed.', returns: '`bytes`', returnType: 'bytes' },
      replace: { sig: '(method) def replace(old: bytes, new: bytes, count: int = -1) -> bytes', doc: 'Returns a copy with occurrences of `old` replaced by `new`.', returns: '`bytes`', returnType: 'bytes' }
    }
  },
  Path: {
    origin: 'Python stdlib · pathlib.Path',
    docsBase: 'https://docs.python.org/3/library/pathlib.html',
    methods: {
      read_text: { sig: '(method) def read_text(encoding: str | None = None, errors: str | None = None, newline: str | None = None) -> str', doc: 'Opens the pointed-to file in text mode, reads its full contents as a `str`, and closes the file.', params: [{ name: 'encoding', type: 'str | None', defaultValue: 'None', doc: 'Text encoding (e.g. `"utf-8"`)' }, { name: 'errors', type: 'str | None', defaultValue: 'None', doc: 'Decoding error handling scheme' }], returns: '`str` — Decoded file contents', throws: '`FileNotFoundError` / `OSError` if the file cannot be read', returnType: 'str' },
      write_text: { sig: '(method) def write_text(data: str, encoding: str | None = None, errors: str | None = None, newline: str | None = None) -> int', doc: 'Opens the file in text mode, writes `data` (truncating any existing file), closes it, and returns the number of characters written.', params: [{ name: 'data', type: 'str', doc: 'Text content to write' }, { name: 'encoding', type: 'str | None', defaultValue: 'None', doc: 'Output character encoding' }], returns: '`int` — Character count written' },
      read_bytes: { sig: '(method) def read_bytes() -> bytes', doc: 'Returns the raw binary contents of the file as a `bytes` object.', returns: '`bytes`', returnType: 'bytes' },
      write_bytes: { sig: '(method) def write_bytes(data: ReadableBuffer) -> int', doc: 'Opens the file in binary mode, writes `data`, closes it, and returns the number of bytes written.', returns: '`int`' },
      exists: { sig: '(method) def exists(*, follow_symlinks: bool = True) -> bool', doc: 'Returns `True` if the path points to an existing file or directory.', returns: '`bool`' },
      is_file: { sig: '(method) def is_file(*, follow_symlinks: bool = True) -> bool', doc: 'Returns `True` if the path points to a regular file.', returns: '`bool`' },
      is_dir: { sig: '(method) def is_dir(*, follow_symlinks: bool = True) -> bool', doc: 'Returns `True` if the path points to a directory.', returns: '`bool`' },
      mkdir: { sig: '(method) def mkdir(mode: int = 0o777, parents: bool = False, exist_ok: bool = False) -> None', doc: 'Creates a new directory at this path. Pass `parents=True, exist_ok=True` for `mkdir -p` semantics.', returns: '`None`' },
      unlink: { sig: '(method) def unlink(missing_ok: bool = False) -> None', doc: 'Removes this file or symbolic link.', throws: '`FileNotFoundError` unless `missing_ok=True`', returns: '`None`' },
      rmdir: { sig: '(method) def rmdir() -> None', doc: 'Removes this directory (must be empty).', returns: '`None`' },
      rename: { sig: '(method) def rename(target: str | PathLike) -> Path', doc: 'Renames this file or directory to `target` and returns a new `Path` pointing to `target`.', returns: '`Path`', returnType: 'Path' },
      replace: { sig: '(method) def replace(target: str | PathLike) -> Path', doc: 'Atomically renames this file or directory to `target`, replacing any existing file at `target`.', returns: '`Path`', returnType: 'Path' },
      resolve: { sig: '(method) def resolve(strict: bool = False) -> Path', doc: 'Resolves the path to an absolute canonical path, resolving symlinks and removing `..` components.', returns: '`Path`', returnType: 'Path' },
      relative_to: { sig: '(method) def relative_to(other: str | PathLike, *, walk_up: bool = False) -> Path', doc: 'Computes a version of this path relative to `other`.', throws: '`ValueError` if not relative and `walk_up=False`', returns: '`Path`', returnType: 'Path' },
      with_name: { sig: '(method) def with_name(name: str) -> Path', doc: 'Returns a new path with the final component (`name`) replaced.', returns: '`Path`', returnType: 'Path' },
      with_suffix: { sig: '(method) def with_suffix(suffix: str) -> Path', doc: 'Returns a new path with the file extension replaced by `suffix` (e.g. `".json"` or `""`).', returns: '`Path`', returnType: 'Path' },
      glob: { sig: '(method) def glob(pattern: str, *, case_sensitive: bool | None = None) -> Iterator[Path]', doc: 'Yields all matching `Path` entries in this directory matching the relative glob `pattern`.', returns: '`Iterator[Path]`' },
      rglob: { sig: '(method) def rglob(pattern: str, *, case_sensitive: bool | None = None) -> Iterator[Path]', doc: 'Recursively globs `pattern` across this directory and all subdirectories (equivalent to `glob("**/" + pattern)`).', returns: '`Iterator[Path]`' },
      iterdir: { sig: '(method) def iterdir() -> Iterator[Path]', doc: 'Yields `Path` objects for each entry in the directory.', returns: '`Iterator[Path]`' },
      stat: { sig: '(method) def stat(*, follow_symlinks: bool = True) -> os.stat_result', doc: 'Returns an `os.stat_result` containing file size, permissions, and timestamps.', returns: '`os.stat_result`' },
      open: { sig: '(method) def open(mode: str = "r", buffering: int = -1, encoding: str | None = None, ...) -> IO[Any]', doc: 'Opens the file pointed to by this path, matching the built-in `open()` signature.', returns: '`TextIO | BinaryIO`', returnType: 'TextIO' },
      cwd: { sig: '(classmethod) def cwd() -> Path', doc: 'Returns a new `Path` representing the current working directory.', returns: '`Path`', returnType: 'Path' },
      home: { sig: '(classmethod) def home() -> Path', doc: 'Returns a new `Path` representing the current user home directory.', returns: '`Path`', returnType: 'Path' },
      parent: { kind: 'property', sig: '(property) parent: Path', doc: 'The logical parent directory of this path.', returns: '`Path`', returnType: 'Path' },
      parents: { kind: 'property', sig: '(property) parents: Sequence[Path]', doc: 'Immutable sequence providing indexed access to logical ancestor directories.', returns: '`Sequence[Path]`' },
      name: { kind: 'property', sig: '(property) name: str', doc: 'The final path component (filename including suffix), excluding drive and root.', returns: '`str`', returnType: 'str' },
      stem: { kind: 'property', sig: '(property) stem: str', doc: 'The final path component without its last file suffix.', returns: '`str`', returnType: 'str' },
      suffix: { kind: 'property', sig: '(property) suffix: str', doc: 'The file extension of the final component, including the leading dot (e.g. `".py"`).', returns: '`str`', returnType: 'str' },
      parts: { kind: 'property', sig: '(property) parts: tuple[str, ...]', doc: 'Tuple providing access to the individual components of the path.', returns: '`tuple[str, ...]`' }
    }
  },
  TextIO: {
    origin: 'Python stdlib · io.TextIOBase',
    docsBase: 'https://docs.python.org/3/library/io.html#io.TextIOBase',
    methods: {
      read: { sig: '(method) def read(size: int | None = -1) -> str', doc: 'Reads and returns at most `size` characters from the stream as a single `str` (or until EOF if negative/None).', returns: '`str`', returnType: 'str' },
      readline: { sig: '(method) def readline(size: int = -1) -> str', doc: 'Reads until newline or EOF and returns a single line string (empty string at EOF).', returns: '`str`', returnType: 'str' },
      readlines: { sig: '(method) def readlines(hint: int = -1) -> list[str]', doc: 'Reads and returns a list of lines from the stream.', returns: '`list[str]`', returnType: 'list' },
      write: { sig: '(method) def write(s: str) -> int', doc: 'Writes string `s` to the stream and returns the number of characters written.', params: [{ name: 's', type: 'str', doc: 'Text to write to the stream' }], returns: '`int`' },
      writelines: { sig: '(method) def writelines(lines: Iterable[str]) -> None', doc: 'Writes an iterable of strings to the stream without automatically inserting line separators.', returns: '`None`' },
      flush: { sig: '(method) def flush() -> None', doc: 'Flushes the write buffers of the stream if applicable.', returns: '`None`' },
      close: { sig: '(method) def close() -> None', doc: 'Flushes and closes the stream (idempotent if already closed).', returns: '`None`' },
      seek: { sig: '(method) def seek(offset: int, whence: int = 0) -> int', doc: 'Changes the stream position to the given offset and returns the new absolute position.', returns: '`int`' },
      tell: { sig: '(method) def tell() -> int', doc: 'Returns the current opaque stream position cookie.', returns: '`int`' },
      isatty: { sig: '(method) def isatty() -> bool', doc: 'Returns `True` if the stream is interactive (connected to a terminal/TTY device).', returns: '`bool`' }
    }
  },
  're.Pattern': {
    origin: 'Python stdlib · re.Pattern',
    docsBase: 'https://docs.python.org/3/library/re.html#regular-expression-objects',
    methods: {
      search: { sig: '(method) def search(string: str, pos: int = 0, endpos: int = sys.maxsize) -> re.Match[str] | None', doc: 'Scans `string` looking for the first location matching this compiled regex.', returns: '`re.Match[str] | None`' },
      match: { sig: '(method) def match(string: str, pos: int = 0, endpos: int = sys.maxsize) -> re.Match[str] | None', doc: 'Matches this compiled regex anchored at `pos` (start of `string` by default).', returns: '`re.Match[str] | None`' },
      fullmatch: { sig: '(method) def fullmatch(string: str, pos: int = 0, endpos: int = sys.maxsize) -> re.Match[str] | None', doc: 'Matches only if the entire slice `string[pos:endpos]` matches the pattern.', returns: '`re.Match[str] | None`' },
      findall: { sig: '(method) def findall(string: str, pos: int = 0, endpos: int = sys.maxsize) -> list[Any]', doc: 'Returns all non-overlapping matches of the pattern in `string` as a list.', returns: '`list[str | tuple[str, ...]]`', returnType: 'list' },
      finditer: { sig: '(method) def finditer(string: str, pos: int = 0, endpos: int = sys.maxsize) -> Iterator[re.Match[str]]', doc: 'Yields `Match` objects over all non-overlapping matches in `string`.', returns: '`Iterator[re.Match[str]]`' },
      sub: { sig: '(method) def sub(repl: str | Callable[[re.Match[str]], str], string: str, count: int = 0) -> str', doc: 'Replaces leftmost non-overlapping occurrences of the pattern in `string` with `repl`.', returns: '`str`', returnType: 'str' },
      split: { sig: '(method) def split(string: str, maxsplit: int = 0) -> list[str | None]', doc: 'Splits `string` by occurrences of the pattern.', returns: '`list[str | None]`', returnType: 'list' }
    }
  },
  datetime: {
    origin: 'Python stdlib · datetime.datetime',
    docsBase: 'https://docs.python.org/3/library/datetime.html#datetime-objects',
    methods: {
      now: { sig: '(classmethod) def now(tz: tzinfo | None = None) -> datetime', doc: 'Returns the current date and time; pass `tz=timezone.utc` for an aware UTC timestamp.', returns: '`datetime`', returnType: 'datetime' },
      fromtimestamp: { sig: '(classmethod) def fromtimestamp(timestamp: float, tz: tzinfo | None = None) -> datetime', doc: 'Converts a POSIX epoch timestamp into a `datetime` object.', returns: '`datetime`', returnType: 'datetime' },
      fromisoformat: { sig: '(classmethod) def fromisoformat(date_string: str) -> datetime', doc: 'Parses an ISO 8601 date/time string into a `datetime` object.', returns: '`datetime`', returnType: 'datetime' },
      isoformat: { sig: '(method) def isoformat(sep: str = "T", timespec: str = "auto") -> str', doc: 'Returns the date and time formatted in ISO 8601 notation.', returns: '`str`', returnType: 'str' },
      strftime: { sig: '(method) def strftime(format: str) -> str', doc: 'Formats the date and time using `strftime` format codes (e.g. `"%Y-%m-%d %H:%M:%S"`).', returns: '`str`', returnType: 'str' },
      strptime: { sig: '(classmethod) def strptime(date_string: str, format: str) -> datetime', doc: 'Parses `date_string` according to explicit `format` directives.', returns: '`datetime`', returnType: 'datetime' },
      timestamp: { sig: '(method) def timestamp() -> float', doc: 'Returns the POSIX timestamp (seconds since 1970-01-01T00:00:00Z).', returns: '`float`' },
      astimezone: { sig: '(method) def astimezone(tz: tzinfo | None = None) -> datetime', doc: 'Returns a `datetime` adjusted to target timezone `tz`.', returns: '`datetime`', returnType: 'datetime' }
    }
  },
  Task: {
    origin: 'Python stdlib · asyncio.Task',
    docsBase: 'https://docs.python.org/3/library/asyncio-task.html#task-object',
    methods: {
      cancel: { sig: '(method) def cancel(msg: Any = None) -> bool', doc: 'Requests cancellation of the task by scheduling `CancelledError` on the next event-loop tick.', returns: '`bool` — `True` if cancellation was scheduled' },
      cancelled: { sig: '(method) def cancelled() -> bool', doc: 'Returns `True` if the task was cancelled.', returns: '`bool`' },
      done: { sig: '(method) def done() -> bool', doc: 'Returns `True` if the task has finished (returned a result, raised an exception, or was cancelled).', returns: '`bool`' },
      result: { sig: '(method) def result() -> _T', doc: 'Returns the result of a completed task, or re-raises its exception.', throws: '`InvalidStateError` if not done; `CancelledError` if cancelled', returns: 'Task result `_T`' },
      exception: { sig: '(method) def exception() -> BaseException | None', doc: 'Returns the exception raised by the task, or `None` if it succeeded.', returns: '`BaseException | None`' },
      add_done_callback: { sig: '(method) def add_done_callback(callback: Callable[[Task[_T]], object], *, context: Context | None = None) -> None', doc: 'Registers a callback invoked when the task completes.', returns: '`None`' },
      get_name: { sig: '(method) def get_name() -> str', doc: 'Returns the diagnostic name assigned to the task.', returns: '`str`', returnType: 'str' }
    }
  },
  Future: {
    origin: 'Python stdlib · asyncio.Future',
    docsBase: 'https://docs.python.org/3/library/asyncio-future.html#future-object',
    methods: {
      cancel: { sig: '(method) def cancel(msg: Any = None) -> bool', doc: 'Cancels the Future and schedules callbacks.', returns: '`bool`' },
      done: { sig: '(method) def done() -> bool', doc: 'Returns `True` if the Future has a result, exception, or was cancelled.', returns: '`bool`' },
      result: { sig: '(method) def result() -> _T', doc: 'Returns the Future result or re-raises its exception.', returns: '`_T`' },
      set_result: { sig: '(method) def set_result(result: _T) -> None', doc: 'Marks the Future as done and sets its result value.', returns: '`None`' },
      set_exception: { sig: '(method) def set_exception(exception: type | BaseException) -> None', doc: 'Marks the Future as done and sets an exception.', returns: '`None`' }
    }
  }
}

const PYTHON_ATTR_RETURN_TYPES: Record<string, string> = {
  'os.environ': 'os._Environ',
  'os.environb': 'os._Environ',
  'os.getenv': 'str',
  'os.getcwd': 'str',
  'os.path.join': 'str',
  'os.path.dirname': 'str',
  'os.path.basename': 'str',
  'os.path.abspath': 'str',
  'os.path.realpath': 'str',
  'os.path.normpath': 'str',
  'os.path.relpath': 'str',
  'sys.argv': 'list',
  'sys.path': 'list',
  'sys.modules': 'dict',
  'sys.stdin': 'TextIO',
  'sys.stdout': 'TextIO',
  'sys.stderr': 'TextIO',
  'pathlib.Path': 'Path',
  Path: 'Path',
  're.compile': 're.Pattern',
  open: 'TextIO',
  'datetime.datetime': 'datetime',
  'datetime.now': 'datetime',
  'asyncio.create_task': 'Task',
  'asyncio.Task': 'Task',
  'asyncio.Future': 'Future',
  dict: 'dict',
  list: 'list',
  set: 'set',
  str: 'str',
  bytes: 'bytes'
}

const JSTS_TYPE_METHODS: Record<string, { origin: string; docsBase?: string; methods: Record<string, TypeMethodSpec> }> = {
  Array: {
    origin: 'ES Standard Library · Array',
    docsBase: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array',
    methods: {
      map: { sig: '(method) map<U>(callbackfn: (value: T, index: number, array: T[]) => U): U[]', doc: 'Creates a new array populated with the results of calling `callbackfn` on every element.', returns: '`U[]`', returnType: 'Array' },
      filter: { sig: '(method) filter(predicate: (value: T, index: number, array: T[]) => unknown): T[]', doc: 'Creates a shallow copy containing only elements for which `predicate` returns truthy.', returns: '`T[]`', returnType: 'Array' },
      reduce: { sig: '(method) reduce<U>(callbackfn: (acc: U, value: T, index: number, array: T[]) => U, initialValue: U): U', doc: 'Reduces array elements left-to-right into a single accumulated value.', returns: '`U`' },
      forEach: { sig: '(method) forEach(callbackfn: (value: T, index: number, array: T[]) => void): void', doc: 'Executes `callbackfn` once for each element in ascending index order.', returns: '`void`' },
      find: { sig: '(method) find(predicate: (value: T, index: number, obj: T[]) => unknown): T | undefined', doc: 'Returns the first element satisfying `predicate`, or `undefined` if none match.', returns: '`T | undefined`' },
      findIndex: { sig: '(method) findIndex(predicate: (value: T, index: number, obj: T[]) => unknown): number', doc: 'Returns the index of the first element satisfying `predicate`, or `-1` if none match.', returns: '`number`' },
      some: { sig: '(method) some(predicate: (value: T, index: number, array: T[]) => unknown): boolean', doc: 'Returns `true` if at least one element satisfies `predicate` (short-circuits).', returns: '`boolean`' },
      every: { sig: '(method) every(predicate: (value: T, index: number, array: T[]) => unknown): boolean', doc: 'Returns `true` if all elements satisfy `predicate` (short-circuits on first falsy result).', returns: '`boolean`' },
      includes: { sig: '(method) includes(searchElement: T, fromIndex?: number): boolean', doc: 'Determines whether the array includes `searchElement` using SameValueZero equality.', returns: '`boolean`' },
      flatMap: { sig: '(method) flatMap<U>(callback: (value: T, index: number, array: T[]) => U | readonly U[]): U[]', doc: 'Maps each element via `callback` and flattens the result by one level.', returns: '`U[]`', returnType: 'Array' },
      slice: { sig: '(method) slice(start?: number, end?: number): T[]', doc: 'Returns a shallow copy of a subrange from `start` (inclusive) to `end` (exclusive).', returns: '`T[]`', returnType: 'Array' },
      splice: { sig: '(method) splice(start: number, deleteCount?: number, ...items: T[]): T[]', doc: 'Mutates the array in place by removing and/or inserting elements, returning the removed elements.', returns: '`T[]`', returnType: 'Array' },
      push: { sig: '(method) push(...items: T[]): number', doc: 'Appends one or more elements to the end of the array and returns its new length.', returns: '`number`' },
      pop: { sig: '(method) pop(): T | undefined', doc: 'Removes and returns the last element of the array, or `undefined` if empty.', returns: '`T | undefined`' },
      join: { sig: '(method) join(separator?: string): string', doc: 'Concatenates all elements into a string separated by `separator` (defaults to `","`).', returns: '`string`', returnType: 'String' },
      sort: { sig: '(method) sort(compareFn?: (a: T, b: T) => number): this', doc: 'Sorts elements in place (default compares UTF-16 code units; pass `compareFn` for numeric sorting).', returns: '`this`', returnType: 'Array' },
      from: { sig: '(static) Array.from<T>(iterable: Iterable<T> | ArrayLike<T>): T[]', doc: 'Creates a new shallow-copied `Array` from an iterable or array-like object.', returns: '`T[]`', returnType: 'Array' },
      isArray: { sig: '(static) Array.isArray(arg: unknown): arg is any[]', doc: 'Returns `true` if `arg` is an `Array` instance (works across realms).', returns: '`boolean`' }
    }
  },
  Object: {
    origin: 'ES Standard Library · Object',
    docsBase: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object',
    methods: {
      entries: { sig: '(static) Object.entries<T>(o: { [s: string]: T } | ArrayLike<T>): [string, T][]', doc: 'Returns an array of a given object\'s own enumerable string-keyed `[key, value]` pairs.', params: [{ name: 'o', type: 'object', doc: 'Object whose own enumerable entries are returned' }], returns: '`[string, T][]`', returnType: 'Array' },
      keys: { sig: '(static) Object.keys(o: object): string[]', doc: 'Returns an array of a given object\'s own enumerable string-keyed property names.', returns: '`string[]`', returnType: 'Array' },
      values: { sig: '(static) Object.values<T>(o: { [s: string]: T } | ArrayLike<T>): T[]', doc: 'Returns an array of a given object\'s own enumerable string-keyed property values.', returns: '`T[]`', returnType: 'Array' },
      fromEntries: { sig: '(static) Object.fromEntries<T>(entries: Iterable<readonly [PropertyKey, T]>): Record<string, T>', doc: 'Transforms an iterable of `[key, value]` pairs into a plain object.', returns: '`Record<string, T>`' },
      assign: { sig: '(static) Object.assign<T, U>(target: T, ...sources: U[]): T & U', doc: 'Copies all enumerable own properties from one or more source objects onto `target` and returns `target`.', returns: '`T & U`' },
      freeze: { sig: '(static) Object.freeze<T>(o: T): Readonly<T>', doc: 'Shallowly freezes an object so properties cannot be added, removed, or reconfigured.', returns: '`Readonly<T>`' },
      hasOwn: { sig: '(static) Object.hasOwn(o: object, v: PropertyKey): boolean', doc: 'Returns `true` if `o` has property `v` as its own (non-inherited) property (ES2022).', returns: '`boolean`' }
    }
  },
  Map: {
    origin: 'ES Standard Library · Map',
    docsBase: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Map',
    methods: {
      get: { sig: '(method) get(key: K): V | undefined', doc: 'Returns the value associated with `key`, or `undefined` if not present.', returns: '`V | undefined`' },
      set: { sig: '(method) set(key: K, value: V): this', doc: 'Adds or updates an entry with the specified `key` and `value`, returning the `Map`.', returns: '`this`', returnType: 'Map' },
      has: { sig: '(method) has(key: K): boolean', doc: 'Returns `true` if an entry with `key` exists in the `Map`.', returns: '`boolean`' },
      delete: { sig: '(method) delete(key: K): boolean', doc: 'Removes the entry for `key`; returns `true` if the entry existed and was removed.', returns: '`boolean`' },
      clear: { sig: '(method) clear(): void', doc: 'Removes all key/value entries from the `Map`.', returns: '`void`' },
      keys: { sig: '(method) keys(): MapIterator<K>', doc: 'Returns an iterator over keys in insertion order.', returns: '`MapIterator<K>`' },
      values: { sig: '(method) values(): MapIterator<V>', doc: 'Returns an iterator over values in insertion order.', returns: '`MapIterator<V>`' },
      entries: { sig: '(method) entries(): MapIterator<[K, V]>', doc: 'Returns an iterator of `[key, value]` pairs in insertion order.', returns: '`MapIterator<[K, V]>`' }
    }
  },
  Set: {
    origin: 'ES Standard Library · Set',
    docsBase: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Set',
    methods: {
      add: { sig: '(method) add(value: T): this', doc: 'Inserts `value` into the `Set` if not already present and returns the `Set`.', returns: '`this`', returnType: 'Set' },
      has: { sig: '(method) has(value: T): boolean', doc: 'Returns `true` if `value` exists in the `Set`.', returns: '`boolean`' },
      delete: { sig: '(method) delete(value: T): boolean', doc: 'Removes `value` from the `Set`; returns `true` if it was present.', returns: '`boolean`' },
      clear: { sig: '(method) clear(): void', doc: 'Removes all values from the `Set`.', returns: '`void`' }
    }
  },
  Promise: {
    origin: 'ES Standard Library · Promise',
    docsBase: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise',
    methods: {
      all: { sig: '(static) Promise.all<T>(values: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>[]>', doc: 'Fulfills when all input promises fulfill, or rejects immediately when any input promise rejects.', returns: '`Promise<Awaited<T>[]>`', returnType: 'Promise' },
      allSettled: { sig: '(static) Promise.allSettled<T>(values: Iterable<T | PromiseLike<T>>): Promise<PromiseSettledResult<Awaited<T>>[]>', doc: 'Waits for all input promises to settle and returns outcome descriptors for each.', returns: '`Promise<PromiseSettledResult<T>[]>`', returnType: 'Promise' },
      race: { sig: '(static) Promise.race<T>(values: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>>', doc: 'Settles with the outcome of the first input promise to settle.', returns: '`Promise<Awaited<T>>`', returnType: 'Promise' },
      any: { sig: '(static) Promise.any<T>(values: Iterable<T | PromiseLike<T>>): Promise<Awaited<T>>', doc: 'Fulfills as soon as any input promise fulfills; rejects with `AggregateError` if all reject.', returns: '`Promise<Awaited<T>>`', returnType: 'Promise' },
      resolve: { sig: '(static) Promise.resolve<T>(value: T | PromiseLike<T>): Promise<Awaited<T>>', doc: 'Returns a `Promise` resolved with `value`.', returns: '`Promise<Awaited<T>>`', returnType: 'Promise' },
      reject: { sig: '(static) Promise.reject<T = never>(reason?: unknown): Promise<T>', doc: 'Returns a `Promise` rejected with `reason`.', returns: '`Promise<T>`', returnType: 'Promise' },
      then: { sig: '(method) then<T1, T2>(onfulfilled?: (v: T) => T1, onrejected?: (r: any) => T2): Promise<T1 | T2>', doc: 'Attaches fulfillment and/or rejection handlers and returns a derived `Promise`.', returns: '`Promise<T1 | T2>`', returnType: 'Promise' },
      catch: { sig: '(method) catch<TResult>(onrejected?: (reason: any) => TResult): Promise<T | TResult>', doc: 'Attaches a rejection handler and returns a derived `Promise`.', returns: '`Promise<T | TResult>`', returnType: 'Promise' },
      finally: { sig: '(method) finally(onfinally?: () => void): Promise<T>', doc: 'Registers a cleanup callback executed once the promise settles regardless of outcome.', returns: '`Promise<T>`', returnType: 'Promise' }
    }
  },
  String: {
    origin: 'ES Standard Library · String',
    docsBase: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/String',
    methods: {
      split: { sig: '(method) split(separator: string | RegExp, limit?: number): string[]', doc: 'Divides the string into an ordered array of substrings at occurrences of `separator`.', returns: '`string[]`', returnType: 'Array' },
      slice: { sig: '(method) slice(start?: number, end?: number): string', doc: 'Extracts a section of the string without modifying the original.', returns: '`string`', returnType: 'String' },
      trim: { sig: '(method) trim(): string', doc: 'Removes whitespace from both ends of the string.', returns: '`string`', returnType: 'String' },
      replace: { sig: '(method) replace(searchValue: string | RegExp, replaceValue: string | Function): string', doc: 'Returns a new string with the first (or `/g` all) matches replaced.', returns: '`string`', returnType: 'String' },
      replaceAll: { sig: '(method) replaceAll(searchValue: string | RegExp, replaceValue: string | Function): string', doc: 'Returns a new string with all occurrences of `searchValue` replaced.', returns: '`string`', returnType: 'String' },
      includes: { sig: '(method) includes(searchString: string, position?: number): boolean', doc: 'Case-sensitive check determining whether `searchString` occurs within the string.', returns: '`boolean`' },
      startsWith: { sig: '(method) startsWith(searchString: string, position?: number): boolean', doc: 'Returns `true` if the string begins with `searchString` at `position`.', returns: '`boolean`' },
      endsWith: { sig: '(method) endsWith(searchString: string, endPosition?: number): boolean', doc: 'Returns `true` if the string ends with `searchString`.', returns: '`boolean`' },
      match: { sig: '(method) match(regexp: string | RegExp): RegExpMatchArray | null', doc: 'Retrieves match results of matching this string against a regular expression.', returns: '`RegExpMatchArray | null`' }
    }
  },
  RegExp: {
    origin: 'ES Standard Library · RegExp',
    methods: {
      test: { sig: '(method) test(string: string): boolean', doc: 'Executes a search for a match between this regular expression and `string`.', returns: '`boolean`' },
      exec: { sig: '(method) exec(string: string): RegExpExecArray | null', doc: 'Executes a search in `string` and returns a result array with capture groups or `null`.', returns: '`RegExpExecArray | null`' }
    }
  },
  URL: {
    origin: 'WHATWG URL API · URL',
    methods: {
      searchParams: { kind: 'property', sig: '(property) readonly searchParams: URLSearchParams', doc: 'Live `URLSearchParams` object providing access to decoded query parameters.', returns: '`URLSearchParams`' },
      pathname: { kind: 'property', sig: '(property) pathname: string', doc: 'Initial `/` followed by the path of the URL.', returns: '`string`', returnType: 'String' },
      hostname: { kind: 'property', sig: '(property) hostname: string', doc: 'Domain name or IP address of the URL without port.', returns: '`string`', returnType: 'String' },
      origin: { kind: 'property', sig: '(property) readonly origin: string', doc: 'Read-only serialization of the URL origin (`scheme://host[:port]`).', returns: '`string`', returnType: 'String' }
    }
  },
  Response: {
    origin: 'Fetch API · Response',
    methods: {
      json: { sig: '(method) json(): Promise<any>', doc: 'Reads the response stream to completion and parses the body text as JSON.', returns: '`Promise<any>`', returnType: 'Promise' },
      text: { sig: '(method) text(): Promise<string>', doc: 'Reads the response stream to completion and decodes it as a UTF-8 string.', returns: '`Promise<string>`', returnType: 'Promise' },
      arrayBuffer: { sig: '(method) arrayBuffer(): Promise<ArrayBuffer>', doc: 'Reads the response body to completion as an `ArrayBuffer`.', returns: '`Promise<ArrayBuffer>`', returnType: 'Promise' },
      ok: { kind: 'property', sig: '(property) readonly ok: boolean', doc: '`true` if HTTP `status` is in the 200–299 range.', returns: '`boolean`' },
      status: { kind: 'property', sig: '(property) readonly status: number', doc: 'HTTP status code of the response (e.g. `200`, `404`).', returns: '`number`' }
    }
  },
  'fs.promises': {
    origin: 'Node.js · node:fs/promises',
    docsBase: 'https://nodejs.org/api/fs.html#promises-api',
    methods: {
      readFile: { sig: 'function readFile(path: PathLike, options?: BufferEncoding | { encoding?: BufferEncoding; signal?: AbortSignal }): Promise<string | Buffer>', doc: 'Asynchronously reads the entire contents of `path`. Resolves to a `string` when `encoding` is specified, otherwise a `Buffer`.', params: [{ name: 'path', type: 'PathLike', doc: 'File path or file URL' }, { name: 'options', type: 'BufferEncoding | object', doc: 'Encoding (e.g. `"utf8"`) or options object' }], returns: '`Promise<string | Buffer>`', returnType: 'Promise' },
      writeFile: { sig: 'function writeFile(file: PathLike, data: string | Uint8Array, options?: WriteFileOptions): Promise<void>', doc: 'Asynchronously writes `data` to `file`, creating or replacing the file.', returns: '`Promise<void>`', returnType: 'Promise' },
      mkdir: { sig: 'function mkdir(path: PathLike, options?: { recursive?: boolean; mode?: Mode }): Promise<string | undefined>', doc: 'Asynchronously creates a directory (and parent directories when `recursive: true`).', returns: '`Promise<string | undefined>`', returnType: 'Promise' },
      readdir: { sig: 'function readdir(path: PathLike, options?: { withFileTypes?: boolean; recursive?: boolean }): Promise<string[] | Dirent[]>', doc: 'Reads the contents of a directory asynchronously.', returns: '`Promise<string[] | Dirent[]>`', returnType: 'Promise' },
      stat: { sig: 'function stat(path: PathLike): Promise<Stats>', doc: 'Retrieves filesystem metadata (`size`, `mtime`, `isFile()`, `isDirectory()`) following symlinks.', returns: '`Promise<Stats>`', returnType: 'Promise' },
      rm: { sig: 'function rm(path: PathLike, options?: { force?: boolean; recursive?: boolean }): Promise<void>', doc: 'Asynchronously removes files and directories.', returns: '`Promise<void>`', returnType: 'Promise' },
      rename: { sig: 'function rename(oldPath: PathLike, newPath: PathLike): Promise<void>', doc: 'Asynchronously renames or moves `oldPath` to `newPath`.', returns: '`Promise<void>`', returnType: 'Promise' },
      copyFile: { sig: 'function copyFile(src: PathLike, dest: PathLike, mode?: number): Promise<void>', doc: 'Asynchronously copies `src` to `dest`.', returns: '`Promise<void>`', returnType: 'Promise' }
    }
  }
}

const RUST_TYPE_METHODS: Record<string, { origin: string; docsBase?: string; methods: Record<string, TypeMethodSpec> }> = {
  Vec: {
    origin: 'std::vec::Vec',
    docsBase: 'https://doc.rust-lang.org/std/vec/struct.Vec.html',
    methods: {
      new: { sig: 'pub const fn new() -> Vec<T>', doc: 'Constructs a new empty `Vec<T>` without allocating until elements are pushed.', returns: '`Vec<T>`', returnType: 'Vec' },
      with_capacity: { sig: 'pub fn with_capacity(capacity: usize) -> Vec<T>', doc: 'Constructs an empty `Vec<T>` with at least the specified pre-allocated capacity.', returns: '`Vec<T>`', returnType: 'Vec' },
      push: { sig: 'pub fn push(&mut self, value: T)', doc: 'Appends an element to the back of the vector in amortized O(1) time.', params: [{ name: 'value', type: 'T', doc: 'Element to append' }] },
      pop: { sig: 'pub fn pop(&mut self) -> Option<T>', doc: 'Removes and returns the last element, or `None` if empty.', returns: '`Option<T>`', returnType: 'Option' },
      len: { sig: 'pub fn len(&self) -> usize', doc: 'Returns the number of elements currently in the vector.', returns: '`usize`' },
      is_empty: { sig: 'pub fn is_empty(&self) -> bool', doc: 'Returns `true` if the vector contains no elements.', returns: '`bool`' },
      iter: { sig: "pub fn iter(&self) -> slice::Iter<'_, T>", doc: 'Returns an iterator yielding shared references `&T` to each element.', returns: '`Iterator<Item = &T>`', returnType: 'Iterator' },
      into_iter: { sig: 'pub fn into_iter(self) -> vec::IntoIter<T>', doc: 'Consumes the vector and returns a by-value owning iterator.', returns: '`Iterator<Item = T>`', returnType: 'Iterator' },
      extend: { sig: 'pub fn extend<I: IntoIterator<Item = T>>(&mut self, iter: I)', doc: 'Extends the vector with the contents of an iterator.' },
      retain: { sig: 'pub fn retain<F: FnMut(&T) -> bool>(&mut self, f: F)', doc: 'Retains only the elements specified by predicate `f` in place.' },
      sort: { sig: 'pub fn sort(&mut self) where T: Ord', doc: 'Sorts the slice in place using a stable O(n log n) algorithm.' },
      get: { sig: 'pub fn get(&self, index: usize) -> Option<&T>', doc: 'Returns a reference to the element at `index`, or `None` if out of bounds.', returns: '`Option<&T>`', returnType: 'Option' },
      contains: { sig: 'pub fn contains(&self, x: &T) -> bool where T: PartialEq', doc: 'Returns `true` if the slice contains an element equal to `x`.', returns: '`bool`' }
    }
  },
  HashMap: {
    origin: 'std::collections::HashMap',
    docsBase: 'https://doc.rust-lang.org/std/collections/struct.HashMap.html',
    methods: {
      new: { sig: 'pub fn new() -> HashMap<K, V>', doc: 'Creates an empty `HashMap` without initial heap allocation.', returns: '`HashMap<K, V>`', returnType: 'HashMap' },
      with_capacity: { sig: 'pub fn with_capacity(capacity: usize) -> HashMap<K, V>', doc: 'Creates an empty `HashMap` with at least the specified capacity.', returns: '`HashMap<K, V>`', returnType: 'HashMap' },
      insert: { sig: 'pub fn insert(&mut self, k: K, v: V) -> Option<V>', doc: 'Inserts a key-value pair into the map. If the key was already present, updates its value and returns the previous value.', params: [{ name: 'k', type: 'K', doc: 'Key to insert' }, { name: 'v', type: 'V', doc: 'Value to associate with `k`' }], returns: '`Option<V>` — Previous value if key existed, else `None`', returnType: 'Option' },
      get: { sig: 'pub fn get<Q: ?Sized>(&self, k: &Q) -> Option<&V> where K: Borrow<Q>, Q: Hash + Eq', doc: 'Returns a shared reference to the value corresponding to the key.', returns: '`Option<&V>`', returnType: 'Option' },
      get_mut: { sig: 'pub fn get_mut<Q: ?Sized>(&mut self, k: &Q) -> Option<&mut V>', doc: 'Returns a mutable reference to the value corresponding to the key.', returns: '`Option<&mut V>`', returnType: 'Option' },
      remove: { sig: 'pub fn remove<Q: ?Sized>(&mut self, k: &Q) -> Option<V>', doc: 'Removes a key from the map, returning the stored value if the key was present.', returns: '`Option<V>`', returnType: 'Option' },
      contains_key: { sig: 'pub fn contains_key<Q: ?Sized>(&self, k: &Q) -> bool', doc: 'Returns `true` if the map contains a value for the specified key.', returns: '`bool`' },
      entry: { sig: "pub fn entry(&mut self, key: K) -> Entry<'_, K, V>", doc: 'Gets the given key\'s corresponding entry in the map for in-place insertion or mutation (`.or_insert(...)`).', returns: "`Entry<'_, K, V>`" },
      iter: { sig: "pub fn iter(&self) -> Iter<'_, K, V>", doc: 'An iterator visiting all key-value pairs in arbitrary order.', returns: '`Iterator<Item = (&K, &V)>`', returnType: 'Iterator' },
      keys: { sig: "pub fn keys(&self) -> Keys<'_, K, V>", doc: 'An iterator visiting all keys in arbitrary order.', returns: '`Iterator<Item = &K>`', returnType: 'Iterator' },
      values: { sig: "pub fn values(&self) -> Values<'_, K, V>", doc: 'An iterator visiting all values in arbitrary order.', returns: '`Iterator<Item = &V>`', returnType: 'Iterator' }
    }
  },
  Option: {
    origin: 'std::option::Option',
    docsBase: 'https://doc.rust-lang.org/std/option/enum.Option.html',
    methods: {
      unwrap: { sig: 'pub const fn unwrap(self) -> T', doc: 'Returns the contained `Some` value, panicking if the value is `None`.', returns: '`T`' },
      unwrap_or: { sig: 'pub fn unwrap_or(self, default: T) -> T', doc: 'Returns the contained `Some` value or the eagerly evaluated `default`.', returns: '`T`' },
      unwrap_or_else: { sig: 'pub fn unwrap_or_else<F: FnOnce() -> T>(self, f: F) -> T', doc: 'Returns the contained `Some` value or computes it lazily from closure `f`.', returns: '`T`' },
      expect: { sig: 'pub fn expect(self, msg: &str) -> T', doc: 'Returns the contained `Some` value, panicking with message `msg` if `None`.', returns: '`T`' },
      map: { sig: 'pub fn map<U, F: FnOnce(T) -> U>(self, f: F) -> Option<U>', doc: 'Maps an `Option<T>` to `Option<U>` by applying `f` to a contained value.', returns: '`Option<U>`', returnType: 'Option' },
      and_then: { sig: 'pub fn and_then<U, F: FnOnce(T) -> Option<U>>(self, f: F) -> Option<U>', doc: 'Returns `None` if the option is `None`, otherwise calls `f` with the wrapped value.', returns: '`Option<U>`', returnType: 'Option' },
      ok_or: { sig: 'pub fn ok_or<E>(self, err: E) -> Result<T, E>', doc: 'Transforms `Option<T>` into `Result<T, E>`, mapping `Some(v)` to `Ok(v)` and `None` to `Err(err)`.', returns: '`Result<T, E>`', returnType: 'Result' },
      as_ref: { sig: 'pub const fn as_ref(&self) -> Option<&T>', doc: 'Converts from `&Option<T>` to `Option<&T>` without moving the inner value.', returns: '`Option<&T>`', returnType: 'Option' },
      is_some: { sig: 'pub const fn is_some(&self) -> bool', doc: 'Returns `true` if the option is a `Some` value.', returns: '`bool`' },
      is_none: { sig: 'pub const fn is_none(&self) -> bool', doc: 'Returns `true` if the option is a `None` value.', returns: '`bool`' }
    }
  },
  Result: {
    origin: 'std::result::Result',
    docsBase: 'https://doc.rust-lang.org/std/result/enum.Result.html',
    methods: {
      unwrap: { sig: 'pub fn unwrap(self) -> T where E: Debug', doc: 'Returns the contained `Ok` value, panicking if the value is `Err`.', returns: '`T`' },
      unwrap_or: { sig: 'pub fn unwrap_or(self, default: T) -> T', doc: 'Returns the contained `Ok` value or `default` on `Err`.', returns: '`T`' },
      expect: { sig: 'pub fn expect(self, msg: &str) -> T where E: Debug', doc: 'Returns the contained `Ok` value, panicking with `msg` and the `Err` debug value otherwise.', returns: '`T`' },
      map: { sig: 'pub fn map<U, F: FnOnce(T) -> U>(self, op: F) -> Result<U, E>', doc: 'Maps `Result<T, E>` to `Result<U, E>` by applying `op` to a contained `Ok` value.', returns: '`Result<U, E>`', returnType: 'Result' },
      map_err: { sig: 'pub fn map_err<F, O: FnOnce(E) -> F>(self, op: O) -> Result<T, F>', doc: 'Maps `Result<T, E>` to `Result<T, F>` by applying `op` to a contained `Err` value.', returns: '`Result<T, F>`', returnType: 'Result' },
      and_then: { sig: 'pub fn and_then<U, F: FnOnce(T) -> Result<U, E>>(self, op: F) -> Result<U, E>', doc: 'Calls `op` if the result is `Ok`, otherwise propagates the `Err` value.', returns: '`Result<U, E>`', returnType: 'Result' },
      ok: { sig: 'pub fn ok(self) -> Option<T>', doc: 'Converts from `Result<T, E>` to `Option<T>`, discarding any error.', returns: '`Option<T>`', returnType: 'Option' },
      is_ok: { sig: 'pub const fn is_ok(&self) -> bool', doc: 'Returns `true` if the result is `Ok`.', returns: '`bool`' },
      is_err: { sig: 'pub const fn is_err(&self) -> bool', doc: 'Returns `true` if the result is `Err`.', returns: '`bool`' }
    }
  },
  String: {
    origin: 'std::string::String',
    docsBase: 'https://doc.rust-lang.org/std/string/struct.String.html',
    methods: {
      new: { sig: 'pub const fn new() -> String', doc: 'Creates a new empty `String` without initial heap allocation.', returns: '`String`', returnType: 'String' },
      from: { sig: 'pub fn from(s: &str) -> String', doc: 'Allocates an owned `String` initialized from a string slice `&str`.', returns: '`String`', returnType: 'String' },
      push_str: { sig: 'pub fn push_str(&mut self, string: &str)', doc: 'Appends a string slice onto the end of this `String`.' },
      as_str: { sig: 'pub fn as_str(&self) -> &str', doc: 'Extracts a string slice containing the entire `String`.', returns: '`&str`' },
      trim: { sig: 'pub fn trim(&self) -> &str', doc: 'Returns a string slice with leading and trailing whitespace removed.', returns: '`&str`' },
      split: { sig: "pub fn split<'a, P: Pattern>(&'a self, pat: P) -> Split<'a, P>", doc: 'Returns an iterator over substrings separated by matches of `pat`.', returns: '`Iterator<Item = &str>`', returnType: 'Iterator' },
      contains: { sig: 'pub fn contains<P: Pattern>(&self, pat: P) -> bool', doc: 'Returns `true` if `pat` matches any sub-slice of this string.', returns: '`bool`' },
      replace: { sig: 'pub fn replace<P: Pattern>(&self, from: P, to: &str) -> String', doc: 'Replaces all matches of pattern `from` with `to`, returning a new `String`.', returns: '`String`', returnType: 'String' }
    }
  },
  Path: {
    origin: 'std::path::Path',
    docsBase: 'https://doc.rust-lang.org/std/path/struct.Path.html',
    methods: {
      new: { sig: 'pub fn new<S: AsRef<OsStr> + ?Sized>(s: &S) -> &Path', doc: 'Directly wraps a string or `OsStr` slice as a `&Path` without allocation.', returns: '`&Path`', returnType: 'Path' },
      join: { sig: 'pub fn join<P: AsRef<Path>>(&self, path: P) -> PathBuf', doc: 'Creates an owned `PathBuf` with `path` adjoined to `self`.', returns: '`PathBuf`', returnType: 'Path' },
      parent: { sig: 'pub fn parent(&self) -> Option<&Path>', doc: 'Returns the `Path` without its final component, or `None` if it terminates in a root or prefix.', returns: '`Option<&Path>`', returnType: 'Option' },
      file_name: { sig: 'pub fn file_name(&self) -> Option<&OsStr>', doc: 'Returns the final component of the `Path`, if there is one.', returns: '`Option<&OsStr>`', returnType: 'Option' },
      extension: { sig: 'pub fn extension(&self) -> Option<&OsStr>', doc: 'Extracts the file extension (without leading dot) of `file_name`, if possible.', returns: '`Option<&OsStr>`', returnType: 'Option' },
      exists: { sig: 'pub fn exists(&self) -> bool', doc: 'Returns `true` if the path points at an existing filesystem entity.', returns: '`bool`' },
      is_file: { sig: 'pub fn is_file(&self) -> bool', doc: 'Returns `true` if the path exists and points to a regular file.', returns: '`bool`' },
      is_dir: { sig: 'pub fn is_dir(&self) -> bool', doc: 'Returns `true` if the path exists and points to a directory.', returns: '`bool`' },
      to_string_lossy: { sig: "pub fn to_string_lossy(&self) -> Cow<'_, str>", doc: 'Converts a `Path` to a `Cow<str>`, replacing invalid UTF-8 sequences with `U+FFFD`.', returns: "`Cow<'_, str>`" }
    }
  },
  Iterator: {
    origin: 'std::iter::Iterator',
    docsBase: 'https://doc.rust-lang.org/std/iter/trait.Iterator.html',
    methods: {
      map: { sig: 'fn map<B, F: FnMut(Self::Item) -> B>(self, f: F) -> Map<Self, F>', doc: 'Lazily transforms each yielded item by applying closure `f`.', returns: '`Map<Self, F>`', returnType: 'Iterator' },
      filter: { sig: 'fn filter<P: FnMut(&Self::Item) -> bool>(self, predicate: P) -> Filter<Self, P>', doc: 'Lazily yields only items for which `predicate` returns `true`.', returns: '`Filter<Self, P>`', returnType: 'Iterator' },
      filter_map: { sig: 'fn filter_map<B, F: FnMut(Self::Item) -> Option<B>>(self, f: F) -> FilterMap<Self, F>', doc: 'Both filters and maps items in a single lazy pass, yielding unwrapped `Some` values.', returns: '`FilterMap<Self, F>`', returnType: 'Iterator' },
      collect: { sig: 'fn collect<B: FromIterator<Self::Item>>(self) -> B', doc: 'Consumes the iterator and collects all elements into target collection `B`.', returns: '`B`' },
      fold: { sig: 'fn fold<B, F: FnMut(B, Self::Item) -> B>(self, init: B, f: F) -> B', doc: 'Folds every element into an accumulator starting from `init`.', returns: '`B`' },
      find: { sig: 'fn find<P: FnMut(&Self::Item) -> bool>(&mut self, predicate: P) -> Option<Self::Item>', doc: 'Returns the first element satisfying `predicate`, or `None`.', returns: '`Option<Self::Item>`', returnType: 'Option' },
      enumerate: { sig: 'fn enumerate(self) -> Enumerate<Self>', doc: 'Yields `(index, item)` pairs starting at index `0`.', returns: '`Enumerate<Self>`', returnType: 'Iterator' },
      any: { sig: 'fn any<F: FnMut(Self::Item) -> bool>(&mut self, f: F) -> bool', doc: 'Tests whether any element of the iterator matches `f` (short-circuits).', returns: '`bool`' },
      all: { sig: 'fn all<F: FnMut(Self::Item) -> bool>(&mut self, f: F) -> bool', doc: 'Tests whether every element of the iterator matches `f` (short-circuits).', returns: '`bool`' }
    }
  }
}

const GO_PACKAGE_METHODS: Record<string, { origin: string; docsBase: string; methods: Record<string, TypeMethodSpec> }> = {
  http: {
    origin: 'Go stdlib · net/http',
    docsBase: 'https://pkg.go.dev/net/http',
    methods: {
      NewRequest: { sig: 'func http.NewRequest(method, url string, body io.Reader) (*http.Request, error)', doc: 'Creates a new outgoing `*http.Request` using `context.Background()`.', params: [{ name: 'method', type: 'string', doc: 'HTTP method (e.g. `"GET"`, `"POST"`)' }, { name: 'url', type: 'string', doc: 'Target request URL' }, { name: 'body', type: 'io.Reader', doc: 'Optional request body stream (`nil` for empty)' }], returns: '`(*http.Request, error)`' },
      NewRequestWithContext: { sig: 'func http.NewRequestWithContext(ctx context.Context, method, url string, body io.Reader) (*http.Request, error)', doc: 'Creates a new `*http.Request` bound to cancellation/deadline context `ctx`.', returns: '`(*http.Request, error)`' },
      Get: { sig: 'func http.Get(url string) (resp *http.Response, err error)', doc: 'Issues an HTTP GET request using `http.DefaultClient`. Caller must close `resp.Body`.', returns: '`(*http.Response, error)`' },
      Post: { sig: 'func http.Post(url, contentType string, body io.Reader) (resp *http.Response, err error)', doc: 'Issues an HTTP POST request to `url` with the specified `contentType` and `body`.', returns: '`(*http.Response, error)`' },
      NewServeMux: { sig: 'func http.NewServeMux() *http.ServeMux', doc: 'Allocates and returns a new HTTP request router (`ServeMux`).', returns: '`*http.ServeMux`' },
      Error: { sig: 'func http.Error(w http.ResponseWriter, error string, code int)', doc: 'Replies to the request with plain-text error message and HTTP status `code`.' },
      Redirect: { sig: 'func http.Redirect(w http.ResponseWriter, r *http.Request, url string, code int)', doc: 'Replies to the request with an HTTP redirect to `url`.' }
    }
  },
  os: {
    origin: 'Go stdlib · os',
    docsBase: 'https://pkg.go.dev/os',
    methods: {
      Open: { sig: 'func os.Open(name string) (*os.File, error)', doc: 'Opens the named file for reading.', returns: '`(*os.File, error)`' },
      Create: { sig: 'func os.Create(name string) (*os.File, error)', doc: 'Creates or truncates the named file for reading and writing.', returns: '`(*os.File, error)`' },
      MkdirAll: { sig: 'func os.MkdirAll(path string, perm fs.FileMode) error', doc: 'Creates a directory named `path` along with any necessary parent directories.', returns: '`error`' },
      Remove: { sig: 'func os.Remove(name string) error', doc: 'Removes the named file or empty directory.', returns: '`error`' },
      RemoveAll: { sig: 'func os.RemoveAll(path string) error', doc: 'Removes `path` and any children it contains.', returns: '`error`' },
      Stat: { sig: 'func os.Stat(name string) (fs.FileInfo, error)', doc: 'Returns a `FileInfo` describing the named file.', returns: '`(fs.FileInfo, error)`' },
      Getenv: { sig: 'func os.Getenv(key string) string', doc: 'Retrieves the value of environment variable `key` (returns `""` if unset).', returns: '`string`' },
      LookupEnv: { sig: 'func os.LookupEnv(key string) (string, bool)', doc: 'Retrieves the value of environment variable `key` and reports whether it is defined.', returns: '`(string, bool)`' },
      Setenv: { sig: 'func os.Setenv(key, value string) error', doc: 'Sets the value of environment variable `key`.', returns: '`error`' },
      Exit: { sig: 'func os.Exit(code int)', doc: 'Causes the current program to exit immediately with status `code` (deferred functions do not run).' }
    }
  },
  io: {
    origin: 'Go stdlib · io',
    docsBase: 'https://pkg.go.dev/io',
    methods: {
      Copy: { sig: 'func io.Copy(dst io.Writer, src io.Reader) (written int64, err error)', doc: 'Copies from `src` to `dst` until EOF on `src` or an error occurs.', returns: '`(int64, error)`' },
      ReadAll: { sig: 'func io.ReadAll(r io.Reader) ([]byte, error)', doc: 'Reads from `r` until an error or EOF and returns all read bytes.', returns: '`([]byte, error)`' },
      WriteString: { sig: 'func io.WriteString(w io.Writer, s string) (n int, err error)', doc: 'Writes the contents of string `s` to writer `w`.', returns: '`(int, error)`' }
    }
  },
  strings: {
    origin: 'Go stdlib · strings',
    docsBase: 'https://pkg.go.dev/strings',
    methods: {
      Contains: { sig: 'func strings.Contains(s, substr string) bool', doc: 'Reports whether `substr` is within `s`.', returns: '`bool`' },
      HasPrefix: { sig: 'func strings.HasPrefix(s, prefix string) bool', doc: 'Reports whether string `s` begins with `prefix`.', returns: '`bool`' },
      HasSuffix: { sig: 'func strings.HasSuffix(s, suffix string) bool', doc: 'Reports whether string `s` ends with `suffix`.', returns: '`bool`' },
      Split: { sig: 'func strings.Split(s, sep string) []string', doc: 'Slices `s` into all substrings separated by `sep`.', returns: '`[]string`' },
      Join: { sig: 'func strings.Join(elems []string, sep string) string', doc: 'Concatenates elements of `elems` into a single string separated by `sep`.', returns: '`string`' },
      TrimSpace: { sig: 'func strings.TrimSpace(s string) string', doc: 'Returns a slice of `s` with all leading and trailing Unicode whitespace removed.', returns: '`string`' },
      ReplaceAll: { sig: 'func strings.ReplaceAll(s, old, new string) string', doc: 'Returns a copy of `s` with all non-overlapping instances of `old` replaced by `new`.', returns: '`string`' },
      Cut: { sig: 'func strings.Cut(s, sep string) (before, after string, found bool)', doc: 'Slices `s` around the first instance of `sep`.', returns: '`(string, string, bool)`' }
    }
  },
  context: {
    origin: 'Go stdlib · context',
    docsBase: 'https://pkg.go.dev/context',
    methods: {
      TODO: { sig: 'func context.TODO() context.Context', doc: 'Returns a non-nil empty `Context` when it is unclear which context to use or none is yet available.', returns: '`context.Context`' },
      WithDeadline: { sig: 'func context.WithDeadline(parent context.Context, d time.Time) (context.Context, context.CancelFunc)', doc: 'Returns a derived context whose deadline is adjusted to be no later than `d`.', returns: '`(context.Context, context.CancelFunc)`' },
      WithValue: { sig: 'func context.WithValue(parent context.Context, key, val any) context.Context', doc: 'Returns a derived context carrying request-scoped key/value association.', returns: '`context.Context`' }
    }
  },
  sync: {
    origin: 'Go stdlib · sync',
    docsBase: 'https://pkg.go.dev/sync',
    methods: {
      OnceFunc: { sig: 'func sync.OnceFunc(f func()) func()', doc: 'Returns a function that invokes `f` only once across concurrent callers (Go 1.21+).', returns: '`func()`' }
    }
  }
}

function normalizeStandardTypeName(langId: string, rawType: string): string {
  const fam = toLangFamily(langId)
  const clean = rawType
    .trim()
    .replace(/^readonly\s+/i, '')
    .replace(/^&(?:mut\s+)?/, '')
    .replace(/^\*/, '')
    .replace(/\[\]$/, fam === 'jsts' ? 'Array' : '')
    .replace(/<.*>$/, '')
    .replace(/\[.*\]$/, '')
    .trim()

  if (fam === 'python') {
    if (clean === 'os._Environ' || clean === '_Environ') return 'os._Environ'
    if (clean === 'pathlib.Path' || clean === 'PurePath' || clean === 'WindowsPath' || clean === 'PosixPath') return 'Path'
    if (clean === 'io.TextIOWrapper' || clean === 'io.TextIOBase' || clean === 'TextIOWrapper' || clean === 'TextIO' || clean === 'IO') return 'TextIO'
    if (clean === 'Pattern' || clean === 're.Pattern') return 're.Pattern'
    if (clean === 'datetime.datetime' || clean === 'datetime') return 'datetime'
    if (clean === 'asyncio.Task' || clean === 'Task') return 'Task'
    if (clean === 'asyncio.Future' || clean === 'Future') return 'Future'
    if (clean === 'Dict') return 'dict'
    if (clean === 'List') return 'list'
    if (clean === 'Set' || clean === 'frozenset') return 'set'
    return clean
  }
  if (fam === 'jsts') {
    if (clean === 'string') return 'String'
    if (clean === 'ReadonlyArray') return 'Array'
    if (clean === 'fs/promises' || clean === 'node:fs/promises') return 'fs.promises'
    return clean
  }
  if (fam === 'rust') {
    if (clean === 'PathBuf' || clean === 'std::path::Path' || clean === 'std::path::PathBuf') return 'Path'
    if (clean === 'std::collections::HashMap') return 'HashMap'
    if (clean === 'std::vec::Vec') return 'Vec'
    if (clean === 'std::string::String' || clean === 'str') return 'String'
    if (clean === 'std::option::Option') return 'Option'
    if (clean === 'std::result::Result') return 'Result'
    return clean
  }
  if (fam === 'go') {
    if (clean === 'net/http') return 'http'
    return clean
  }
  return clean
}

/** Looks up a formal method/property specification on a standard type (e.g. `os._Environ` + `pop`, `Path` + `read_text`, `Vec` + `push`). */
export function resolveBuiltinTypeMethod(
  langId: string,
  typeName: string,
  memberName: string,
  receiverDisplay?: string
): BuiltinHoverInfo | null {
  const fam = toLangFamily(langId)
  const normType = normalizeStandardTypeName(langId, typeName)
  const table =
    fam === 'python'
      ? PYTHON_TYPE_METHODS[normType]
      : fam === 'jsts'
        ? JSTS_TYPE_METHODS[normType]
        : fam === 'rust'
          ? RUST_TYPE_METHODS[normType]
          : fam === 'go'
            ? GO_PACKAGE_METHODS[normType]
            : undefined

  if (!table) return null
  const spec = table.methods[memberName]
  if (!spec) return null

  const kind = spec.kind ?? (fam === 'go' ? 'function' : 'method')
  const chip = kind === 'property' ? 'prop' : kind === 'function' ? 'fn' : 'method'
  return makeDef({
    name: memberName,
    containerName: receiverDisplay || normType,
    kindChip: chip,
    symbolKind: kind,
    originLabel: table.origin,
    moduleName: normType,
    signature: spec.sig,
    docSummary: spec.doc,
    parameters: spec.params,
    returnsDoc: spec.returns,
    throwsDoc: spec.throws,
    docsUrl: spec.docsUrl ?? table.docsBase
  })
}

/** Infers the standard receiver type after walking a multi-hop chain (e.g. `['os', 'environ']` -> `'os._Environ'`, `['Path', 'parent']` -> `'Path'`). */
export function inferChainReceiverType(
  langId: string,
  segments: readonly string[],
  rootTypeHint?: string | null
): string | null {
  if (segments.length === 0) return rootTypeHint ? normalizeStandardTypeName(langId, rootTypeHint) : null
  const fam = toLangFamily(langId)
  const sep = fam === 'rust' || fam === 'cfamily' ? '::' : '.'
  const joined = segments.join(sep)

  if (fam === 'python') {
    if (PYTHON_ATTR_RETURN_TYPES[joined]) return PYTHON_ATTR_RETURN_TYPES[joined]
    let curType: string | null = rootTypeHint
      ? normalizeStandardTypeName(langId, rootTypeHint)
      : PYTHON_ATTR_RETURN_TYPES[segments[0]] ?? null
    let startIdx = curType ? 1 : 0
    if (!curType && segments.length >= 2) {
      const two = `${segments[0]}.${segments[1]}`
      if (PYTHON_ATTR_RETURN_TYPES[two]) {
        curType = PYTHON_ATTR_RETURN_TYPES[two]
        startIdx = 2
      }
    }
    if (!curType && segments.length >= 3) {
      const three = `${segments[0]}.${segments[1]}.${segments[2]}`
      if (PYTHON_ATTR_RETURN_TYPES[three]) {
        curType = PYTHON_ATTR_RETURN_TYPES[three]
        startIdx = 3
      }
    }
    for (let i = startIdx; i < segments.length && curType; i++) {
      const tSpec: (typeof PYTHON_TYPE_METHODS)[string] | undefined = PYTHON_TYPE_METHODS[curType]
      const mSpec: TypeMethodSpec | undefined = tSpec?.methods[segments[i]]
      if (mSpec?.returnType) curType = mSpec.returnType
      else return null
    }
    return curType
  }

  if (fam === 'jsts') {
    if (joined === 'fs.promises' || joined === 'node:fs.promises') return 'fs.promises'
    let curType: string | null = rootTypeHint
      ? normalizeStandardTypeName(langId, rootTypeHint)
      : JSTS_TYPE_METHODS[segments[0]]
        ? segments[0]
        : null
    if (!curType) return null
    for (let i = 1; i < segments.length && curType; i++) {
      const mSpec: TypeMethodSpec | undefined = JSTS_TYPE_METHODS[curType]?.methods[segments[i]]
      if (mSpec?.returnType) curType = mSpec.returnType
      else return null
    }
    return curType
  }

  if (fam === 'rust') {
    if (joined === 'std::collections::HashMap' || joined === 'HashMap') return 'HashMap'
    if (joined === 'std::vec::Vec' || joined === 'Vec') return 'Vec'
    if (joined === 'std::path::Path' || joined === 'std::path::PathBuf' || joined === 'Path' || joined === 'PathBuf') return 'Path'
    if (joined === 'std::string::String' || joined === 'String') return 'String'
    let curType: string | null = rootTypeHint
      ? normalizeStandardTypeName(langId, rootTypeHint)
      : RUST_TYPE_METHODS[segments[0]]
        ? segments[0]
        : null
    if (!curType) return null
    for (let i = 1; i < segments.length && curType; i++) {
      const mSpec: TypeMethodSpec | undefined = RUST_TYPE_METHODS[curType]?.methods[segments[i]]
      if (mSpec?.returnType) curType = mSpec.returnType
      else return null
    }
    return curType
  }

  if (fam === 'go') {
    const pkg = segments[0] === 'net/http' ? 'http' : segments[0]
    if (segments.length === 1 && GO_PACKAGE_METHODS[pkg]) return pkg
  }

  return null
}

/**
 * Resolves an arbitrary-depth member chain such as:
 *   - `['os', 'environ', 'pop']` -> `os.environ.pop` (`MutableMapping.pop` / `os._Environ.pop`)
 *   - `['os', 'path', 'dirname']` -> `os.path.dirname`
 *   - `['urllib', 'parse', 'urljoin']` -> `urllib.parse.urljoin`
 *   - `['pathlib', 'Path', 'read_text']` -> `Path.read_text`
 *   - `['std', 'collections', 'HashMap', 'insert']` -> `HashMap::insert`
 *   - `['fs', 'promises', 'readFile']` -> `fs.promises.readFile`
 *   - `['http', 'NewRequest']` -> `http.NewRequest`
 *   - `['Object', 'entries']` -> `Object.entries`
 */
export function resolveBuiltinMemberChain(
  langId: string,
  segments: readonly string[],
  rootTypeHint?: string | null
): BuiltinHoverInfo | null {
  if (segments.length === 0) return null
  const fam = toLangFamily(langId)
  const sep = fam === 'rust' || fam === 'cfamily' ? '::' : '.'
  const fullQualified = segments.join(sep)

  // 1. Exact stdlib match first (e.g. `os.path.join`, `os.path.dirname`, `urllib.parse.urljoin`, `std::fs::read_to_string`)
  const direct = lookupBuiltinHover(langId, segments[segments.length - 1], {
    qualifiedName: fullQualified,
    moduleName: segments.length > 1 ? segments.slice(0, -1).join(sep) : undefined
  })
  // Ensure `direct` actually matched the qualified path and not an unrelated top-level name like `os` or `pop`!
  if (direct && (segments.length === 1 || direct.name === fullQualified || direct.signature.includes(fullQualified) || direct.originLabel.includes(segments.slice(0, -1).join(sep)))) {
    return direct
  }

  if (segments.length < 2) return direct

  // 2. Infer receiver type for `segments[0 .. -1]` and look up the final member on that type!
  const receiverSegs = segments.slice(0, -1)
  const memberName = segments[segments.length - 1]
  const receiverType = inferChainReceiverType(langId, receiverSegs, rootTypeHint)
  if (receiverType) {
    const receiverDisplay = receiverSegs.join(sep)
    const hit = resolveBuiltinTypeMethod(langId, receiverType, memberName, receiverDisplay)
    if (hit) return hit
  }

  return null
}

// ── 9. Full Contextual Command, Flag & Argument Catalog (PS / Batch / Shell) ─

const PS_COMMON_PARAMS: Record<string, { type: string; doc: string; aliases?: string[]; acceptedValues?: Record<string, string> }> = {
  '-erroraction': {
    type: 'ActionPreference',
    aliases: ['-ea'],
    doc: 'Controls how the cmdlet responds to non-terminating errors (overrides `$ErrorActionPreference` for this invocation).',
    acceptedValues: {
      stop: 'Treats non-terminating errors as terminating errors and halts execution (catchable by `try`/`catch`).',
      continue: 'Displays the error message and continues executing subsequent commands (default).',
      silentlycontinue: 'Suppresses the error message and continues execution (error is still recorded in `$Error`).',
      inquire: 'Prompts the user to choose whether to continue, halt, or suspend execution.',
      ignore: 'Suppresses the error message and does not record the error in `$Error`.',
      break: 'Enters the PowerShell debugger when a non-terminating error occurs.'
    }
  },
  '-warningaction': {
    type: 'ActionPreference',
    aliases: ['-wa'],
    doc: 'Controls how the cmdlet handles `Write-Warning` messages (overrides `$WarningPreference`).'
  },
  '-informationaction': {
    type: 'ActionPreference',
    aliases: ['-infa'],
    doc: 'Controls how the cmdlet handles Information stream (stream 6) output.'
  },
  '-verbose': { type: 'SwitchParameter', aliases: ['-vb'], doc: 'Displays detailed diagnostic output written via `Write-Verbose`.' },
  '-debug': { type: 'SwitchParameter', aliases: ['-db'], doc: 'Displays programmer-level debugging output and pauses execution for inspection.' },
  '-whatif': { type: 'SwitchParameter', aliases: ['-wi'], doc: 'Simulates the command and reports what changes would occur without executing them.' },
  '-confirm': { type: 'SwitchParameter', aliases: ['-cf'], doc: 'Prompts for user confirmation before performing state-modifying actions.' },
  '-errorvariable': { type: 'String', aliases: ['-ev'], doc: 'Stores error objects generated by this command in the specified variable name (prefix `+` to append).' },
  '-outvariable': { type: 'String', aliases: ['-ov'], doc: 'Captures output objects in the specified variable name while still passing them down the pipeline.' },
  '-outbuffer': { type: 'Int32', aliases: ['-ob'], doc: 'Determines the number of objects to accumulate in the buffer before calling the next command in the pipeline.' },
  '-pipelinevariable': { type: 'String', aliases: ['-pv'], doc: 'Stores the current pipeline object output by this command in a named variable for downstream commands.' },
  '-progressaction': { type: 'ActionPreference', aliases: ['-proga'], doc: 'Controls how the cmdlet handles progress bar updates (PowerShell 7.4+).' }
}

const PS_GLOBAL_PARAM_VALUES: Record<string, Record<string, string>> = {
  '-windowstyle': {
    normal: 'Opens the process window in its standard default size and position.',
    hidden: 'Starts the process with no visible window (commonly used for background automation tasks).',
    minimized: 'Starts the process window minimized to the Windows taskbar.',
    maximized: 'Starts the process window maximized to fill the monitor work area.'
  },
  '-encoding': {
    utf8: 'UTF-8 encoding (UTF-8 without BOM in PowerShell 6+; UTF-8 with BOM in Windows PowerShell 5.1).',
    utf8nobom: 'UTF-8 encoding without a Byte Order Mark (PowerShell 6+).',
    utf8bom: 'UTF-8 encoding prefixed with the `EF BB BF` Byte Order Mark.',
    unicode: 'UTF-16 Little-Endian encoding with BOM (`FF FE`).',
    utf16: 'UTF-16 Little-Endian encoding.',
    bigendianunicode: 'UTF-16 Big-Endian encoding (`FE FF`).',
    ascii: '7-bit US-ASCII character encoding.',
    oem: 'Legacy console OEM code page encoding.',
    default: 'System ANSI code page in Windows PowerShell 5.1; UTF-8 without BOM in PowerShell 6+.'
  },
  '-executionpolicy': {
    bypass: 'Nothing is blocked and no warnings or prompts are displayed; intended for controlled script invocation.',
    remotesigned: 'Local scripts run unsigned; scripts downloaded from the Internet require a trusted digital signature.',
    allsigned: 'All scripts and configuration files must be signed by a trusted publisher.',
    restricted: 'Prevents running any script files; only interactive commands are allowed.',
    unrestricted: 'Allows all scripts to run while prompting once for scripts downloaded from the Internet.'
  },
  '-itemtype': {
    file: 'Creates a new empty file.',
    directory: 'Creates a new directory (folder).',
    symboliclink: 'Creates a filesystem symbolic link pointing to `-Target`.',
    junction: 'Creates an NTFS directory junction pointing to `-Target`.',
    hardlink: 'Creates an NTFS hard link to an existing file specified by `-Target`.'
  },
  '-pathtype': {
    any: 'Matches either files (`Leaf`) or directories (`Container`).',
    container: 'Returns `$true` only if the path refers to a container (directory or registry key).',
    leaf: 'Returns `$true` only if the path refers to a leaf item (regular file).'
  },
  '-algorithm': {
    sha256: 'SHA-256 cryptographic hash (256-bit digest; default for `Get-FileHash`).',
    sha384: 'SHA-384 cryptographic hash (384-bit digest).',
    sha512: 'SHA-512 cryptographic hash (512-bit digest).',
    sha1: 'SHA-1 160-bit hash (deprecated for cryptographic security; legacy checksum compatibility only).',
    md5: 'MD5 128-bit hash (not collision-resistant; non-security integrity checks only).'
  },
  '-method': {
    get: 'HTTP GET request retrieving a resource without a request body.',
    post: 'HTTP POST request submitting data in `-Body`.',
    put: 'HTTP PUT request replacing the target resource with `-Body`.',
    patch: 'HTTP PATCH request applying partial modifications to a resource.',
    delete: 'HTTP DELETE request removing the target resource.',
    head: 'HTTP HEAD request retrieving response headers without a body.'
  },
  '-erroraction': PS_COMMON_PARAMS['-erroraction'].acceptedValues!,
  '-warningaction': PS_COMMON_PARAMS['-erroraction'].acceptedValues!,
  '-informationaction': PS_COMMON_PARAMS['-erroraction'].acceptedValues!,
  '-verb': {
    runas: 'Requests User Account Control (UAC) elevation via ShellExecute to launch the target executable with Administrator privileges. Contrasts with `Open` (standard launch), `Print`, `Edit`, and `RunAsUser` (alternate credentials).',
    open: 'Default ShellExecute verb; launches the executable or opens the file with its registered application.',
    print: 'Prints the target document using its registered ShellExecute print verb.',
    edit: 'Opens the target file in its registered editor application.',
    runasuser: 'Prompts for alternate user credentials to launch the process under a different account.',
    properties: 'Opens the Windows Shell Properties dialog for the target item.'
  }
}

const PS_ATTRIBUTES: Record<string, { sig: string; doc: string; docsUrl?: string }> = {
  cmdletbinding: {
    sig: '[CmdletBinding(SupportsShouldProcess = $false, DefaultParameterSetName = "...", ConfirmImpact = "Medium")]',
    doc: 'Promotes a PowerShell function or script into an Advanced Function, automatically binding Common Parameters (`-Verbose`, `-ErrorAction`, `-WhatIf`, `-Confirm`) and exposing `$PSCmdlet`.',
    docsUrl: 'https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_functions_cmdletbindingattribute'
  },
  parameter: {
    sig: '[Parameter(Mandatory = $true, Position = 0, ValueFromPipeline = $true, ParameterSetName = "...")]',
    doc: 'Declares binding metadata for a function or script parameter, controlling mandatory validation, positional index, pipeline binding, and parameter sets.',
    docsUrl: 'https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_functions_advanced_parameters'
  },
  validateset: {
    sig: '[ValidateSet("Value1", "Value2", ...)]',
    doc: 'Restricts a parameter or variable to an explicit enumerated set of valid values and enables tab completion.'
  },
  validatenotnullorempty: {
    sig: '[ValidateNotNullOrEmpty()]',
    doc: 'Validates that the parameter argument is neither `$null` nor an empty string or empty collection.'
  },
  validatenotnull: {
    sig: '[ValidateNotNull()]',
    doc: 'Validates that the parameter argument is not `$null`.'
  },
  validaterange: {
    sig: '[ValidateRange(min, max)]',
    doc: 'Restricts a numeric or comparable parameter value to the inclusive range `[min, max]`.'
  },
  validatepattern: {
    sig: '[ValidatePattern("regex")]',
    doc: 'Validates that a string parameter matches the specified .NET regular expression.'
  },
  validatescript: {
    sig: '[ValidateScript({ $_ ... })]',
    doc: 'Validates a parameter value by executing a predicate script block (`$_` is the supplied argument).'
  },
  alias: {
    sig: '[Alias("AltName1", "AltName2")]',
    doc: 'Defines one or more alternate parameter names accepted when invoking the command.'
  },
  outputtype: {
    sig: '[OutputType([TypeName])]',
    doc: 'Declares the .NET type(s) emitted to the pipeline by an advanced function for tooling and tab completion.'
  }
}

const PS_DOTNET_TYPES: Record<string, { fullName: string; doc: string; members?: Record<string, { sig: string; doc: string; returns?: string }> }> = {
  'system.io.path': {
    fullName: 'System.IO.Path',
    doc: '.NET static utility class performing cross-platform string operations on file and directory paths.',
    members: {
      combine: { sig: 'static string [System.IO.Path]::Combine(params string[] paths)', doc: 'Combines multiple path strings into a single normalized path using the OS directory separator.', returns: '`System.String`' },
      getdirectoryname: { sig: 'static string [System.IO.Path]::GetDirectoryName(string path)', doc: 'Returns the directory portion of the specified path string.', returns: '`System.String`' },
      getfilename: { sig: 'static string [System.IO.Path]::GetFileName(string path)', doc: 'Returns the file name and extension of the specified path string.', returns: '`System.String`' },
      getfilenamewithoutextension: { sig: 'static string [System.IO.Path]::GetFileNameWithoutExtension(string path)', doc: 'Returns the file name without its extension.', returns: '`System.String`' },
      getextension: { sig: 'static string [System.IO.Path]::GetExtension(string path)', doc: 'Returns the extension (including leading `.`) of the specified path.', returns: '`System.String`' },
      getfullpath: { sig: 'static string [System.IO.Path]::GetFullPath(string path)', doc: 'Returns the absolute canonical path for the specified path string.', returns: '`System.String`' },
      changeextension: { sig: 'static string [System.IO.Path]::ChangeExtension(string path, string extension)', doc: 'Changes the extension of a path string.', returns: '`System.String`' },
      gettemppath: { sig: 'static string [System.IO.Path]::GetTempPath()', doc: 'Returns the path of the current user\'s temporary folder.', returns: '`System.String`' }
    }
  },
  'system.io.file': {
    fullName: 'System.IO.File',
    doc: '.NET static class providing direct file creation, copy, deletion, reading, and writing operations.',
    members: {
      readalltext: { sig: 'static string [System.IO.File]::ReadAllText(string path, Encoding encoding)', doc: 'Reads all text from a file into a single string.', returns: '`System.String`' },
      writealltext: { sig: 'static void [System.IO.File]::WriteAllText(string path, string contents, Encoding encoding)', doc: 'Creates or overwrites a file with the specified string contents.' },
      exists: { sig: 'static bool [System.IO.File]::Exists(string path)', doc: 'Determines whether the specified file exists.', returns: '`System.Boolean`' }
    }
  },
  'system.environment': {
    fullName: 'System.Environment',
    doc: '.NET static class exposing OS environment variables, special folder paths, command-line arguments, and process exit.',
    members: {
      getfolderpath: { sig: 'static string [System.Environment]::GetFolderPath(SpecialFolder folder)', doc: 'Returns the filesystem path of a Windows/OS special folder (e.g. `ApplicationData`, `Desktop`).', returns: '`System.String`' },
      getenvironmentvariable: { sig: 'static string [System.Environment]::GetEnvironmentVariable(string variable, EnvironmentVariableTarget target)', doc: 'Retrieves an environment variable from Process, User, or Machine scope.', returns: '`System.String`' },
      setenvironmentvariable: { sig: 'static void [System.Environment]::SetEnvironmentVariable(string variable, string value, EnvironmentVariableTarget target)', doc: 'Creates, modifies, or deletes an environment variable in Process, User, or Machine scope.' },
      exit: { sig: 'static void [System.Environment]::Exit(int exitCode)', doc: 'Terminates the process immediately with the specified exit code.' }
    }
  },
  'system.text.encoding': {
    fullName: 'System.Text.Encoding',
    doc: '.NET character encoding base class providing standard codec singletons (`UTF8`, `Unicode`, `ASCII`, `BigEndianUnicode`).',
    members: {
      utf8: { sig: 'static Encoding [System.Text.Encoding]::UTF8', doc: 'UTF-8 encoding instance (with BOM preamble).' },
      unicode: { sig: 'static Encoding [System.Text.Encoding]::Unicode', doc: 'UTF-16 Little-Endian encoding instance.' },
      ascii: { sig: 'static Encoding [System.Text.Encoding]::ASCII', doc: '7-bit US-ASCII encoding instance.' }
    }
  },
  'system.convert': {
    fullName: 'System.Convert',
    doc: '.NET static conversion utilities including Base64 encoding and primitive type conversions.',
    members: {
      tobase64string: { sig: 'static string [System.Convert]::ToBase64String(byte[] inArray)', doc: 'Encodes a byte array to a Base64 string.', returns: '`System.String`' },
      frombase64string: { sig: 'static byte[] [System.Convert]::FromBase64String(string s)', doc: 'Decodes a Base64 string into a byte array.', returns: '`System.Byte[]`' }
    }
  },
  'system.guid': {
    fullName: 'System.Guid',
    doc: '.NET Globally Unique Identifier (UUID) value type.',
    members: {
      newguid: { sig: 'static Guid [System.Guid]::NewGuid()', doc: 'Generates a new random RFC 4122 Version 4 GUID.', returns: '`System.Guid`' }
    }
  },
  'system.datetime': {
    fullName: 'System.DateTime',
    doc: '.NET date and time value type.',
    members: {
      utcnow: { sig: 'static DateTime [System.DateTime]::UtcNow', doc: 'Current UTC date and time.', returns: '`System.DateTime`' },
      now: { sig: 'static DateTime [System.DateTime]::Now', doc: 'Current local date and time.', returns: '`System.DateTime`' }
    }
  },
  'system.security.principal.windowsidentity': {
    fullName: 'System.Security.Principal.WindowsIdentity',
    doc: 'Represents a Windows user security identity.',
    members: {
      getcurrent: { sig: 'static WindowsIdentity [System.Security.Principal.WindowsIdentity]::GetCurrent()', doc: 'Returns a `WindowsIdentity` representing the current Windows user token.', returns: '`WindowsIdentity`' }
    }
  },
  'system.security.principal.windowsprincipal': {
    fullName: 'System.Security.Principal.WindowsPrincipal',
    doc: 'Checks Windows group membership (such as `IsInRole([WindowsBuiltInRole]::Administrator)`) for a `WindowsIdentity`.'
  },
  'system.security.principal.windowsbuiltinrole': {
    fullName: 'System.Security.Principal.WindowsBuiltInRole',
    doc: 'Enumeration of built-in Windows security groups (`Administrator`, `User`, `PowerUser`, `SystemOperator`).',
    members: {
      administrator: { sig: '[WindowsBuiltInRole]::Administrator', doc: 'Built-in local Administrators group role.' }
    }
  }
}

const COMMON_EXECUTABLES: Record<string, { title: string; summary: string }> = {
  'wt.exe': { title: 'Windows Terminal', summary: 'Modern Windows terminal host executable (`wt.exe`) supporting tabbed PowerShell, CMD, and WSL profiles.' },
  wt: { title: 'Windows Terminal', summary: 'Modern Windows terminal host executable (`wt.exe`) supporting tabbed PowerShell, CMD, and WSL profiles.' },
  'pwsh.exe': { title: 'PowerShell 7+', summary: 'Cross-platform PowerShell 7+ executable (`pwsh.exe`).' },
  pwsh: { title: 'PowerShell 7+', summary: 'Cross-platform PowerShell 7+ executable (`pwsh.exe`).' },
  'powershell.exe': { title: 'Windows PowerShell 5.1', summary: 'Built-in Windows PowerShell 5.1 host executable.' },
  'cmd.exe': { title: 'Windows Command Prompt', summary: 'Windows command-line interpreter (`cmd.exe`).' },
  'explorer.exe': { title: 'Windows Explorer', summary: 'Windows desktop shell and file manager executable.' },
  'notepad.exe': { title: 'Windows Notepad', summary: 'Built-in Windows plain-text editor.' },
  'msiexec.exe': { title: 'Windows Installer', summary: 'Windows Installer service CLI for installing, repairing, or uninstalling `.msi` packages.' },
  'regedit.exe': { title: 'Registry Editor', summary: 'Windows Registry graphical editor and `.reg` import utility.' },
  'reg.exe': { title: 'Registry Console Tool', summary: 'Windows command-line Registry query and modification tool.' },
  'sc.exe': { title: 'Service Control Manager CLI', summary: 'Windows Service Control Manager command-line utility.' },
  'netsh.exe': { title: 'Network Shell', summary: 'Windows networking and firewall configuration CLI.' },
  'schtasks.exe': { title: 'Task Scheduler CLI', summary: 'Windows Scheduled Tasks management CLI.' },
  'robocopy.exe': { title: 'Robust File Copy', summary: 'Windows multithreaded file and directory mirroring utility.' },
  'taskkill.exe': { title: 'Task Kill', summary: 'Windows process termination CLI.' },
  'winget.exe': { title: 'Windows Package Manager', summary: 'Official Microsoft Windows Package Manager CLI (`winget`).' },
  'wsl.exe': { title: 'Windows Subsystem for Linux', summary: 'Windows Subsystem for Linux management and launch CLI.' },
  'python.exe': { title: 'Python Interpreter', summary: 'CPython interpreter executable.' },
  'node.exe': { title: 'Node.js Runtime', summary: 'Node.js JavaScript runtime executable.' },
  'git.exe': { title: 'Git CLI', summary: 'Git distributed version control system executable.' },
  'code.exe': { title: 'Visual Studio Code', summary: 'Visual Studio Code desktop editor CLI.' },
  'ssh.exe': { title: 'OpenSSH Client', summary: 'OpenSSH secure remote shell client.' },
  'curl.exe': { title: 'cURL CLI', summary: 'Command-line HTTP/HTTPS/FTP data transfer tool.' },
  'tar.exe': { title: 'bsdtar Archive CLI', summary: 'Built-in Windows archive utility supporting `.tar`, `.gz`, and `.zip`.' }
}

export function resolvePowerShellCanonicalCmdlet(name: string): string {
  const lower = name.trim().toLowerCase()
  const mapped = PS_ALIAS_TO_CMDLET.get(lower)
  if (mapped) return PS_CMDLET_SPECS_MAP.get(mapped)?.name ?? name
  return PS_CMDLET_SPECS_MAP.get(lower)?.name ?? name
}

export function getPowerShellCmdletPositionalParamName(cmdName: string, posIndex: number): string | null {
  const canonical = resolvePowerShellCanonicalCmdlet(cmdName).toLowerCase()
  const spec = PS_CMDLET_SPECS_MAP.get(canonical)
  if (spec?.positionalParams && posIndex < spec.positionalParams.length) {
    return spec.positionalParams[posIndex]
  }
  if (spec?.params) {
    const byPos = spec.params.find((p) => p.position === posIndex)
    if (byPos) return byPos.name
  }
  if (posIndex === 0) {
    // Infer position-0 parameter from standard PowerShell syntax `[[-Path] <...>]` or `[-FilePath] <...>`
    if (spec?.signature) {
      const m = /\[?\[(-[A-Za-z][A-Za-z0-9_]*)\]/.exec(spec.signature)
      if (m) return m[1]
    }
  }
  return null
}

export function isPowerShellSwitchParam(cmdName: string, paramToken: string): boolean {
  const norm = paramToken.toLowerCase().replace(/:$/, '')
  const common = PS_COMMON_PARAMS[norm]
  if (common) return common.type === 'SwitchParameter'
  const canonical = resolvePowerShellCanonicalCmdlet(cmdName).toLowerCase()
  const spec = PS_CMDLET_SPECS_MAP.get(canonical)
  const hit = spec?.params?.find(
    (p) =>
      p.name.toLowerCase() === norm ||
      p.aliases?.some((a) => a.toLowerCase() === norm)
  )
  if (hit) {
    return hit.type === 'switch' || hit.type === 'SwitchParameter'
  }
  return /^-(?:wait|nonewwindow|passthru|recurse|force|raw|file|directory|whatif|confirm|verbose|debug|append|nonewline|unique|descending|asutc|asurl|ashashtable|compress|notypeinformation|casesensitive|simplematch|quiet|off|update)$/i.test(
    norm
  )
}

export function lookupCommonExecutable(rawArg: string): { title: string; summary: string; basename: string } | null {
  const unquoted = rawArg.trim().replace(/^["']|["']$/g, '')
  if (!unquoted) return null
  const base = unquoted.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? ''
  const hit = COMMON_EXECUTABLES[base]
  if (!hit) return null
  return { ...hit, basename: base }
}

export function lookupPowerShellCmdletParam(cmdName: string, paramToken: string): BuiltinHoverInfo | null {
  const cleanParam = paramToken.trim().replace(/:$/, '')
  const lowerParam = cleanParam.toLowerCase()
  const canonical = resolvePowerShellCanonicalCmdlet(cmdName)
  const spec = PS_CMDLET_SPECS_MAP.get(canonical.toLowerCase())

  // 1. Cmdlet-specific parameter specification
  if (spec?.params) {
    const p = spec.params.find(
      (item) =>
        item.name.toLowerCase() === lowerParam ||
        item.aliases?.some((a) => a.toLowerCase() === lowerParam) ||
        (lowerParam.length >= 3 && item.name.toLowerCase().startsWith(lowerParam))
    )
    if (p) {
      const mod = spec.module || inferPsModule(spec.name)
      const metaBits: string[] = []
      metaBits.push(`Required: ${p.mandatory ? 'true' : 'false'}`)
      metaBits.push(`Position: ${typeof p.position === 'number' ? String(p.position) : 'named'}`)
      if (p.pipelineInput !== undefined) metaBits.push(`Pipeline input: ${p.pipelineInput ? 'true' : 'false'}`)
      const acceptedList = p.acceptedValues ? Object.keys(p.acceptedValues) : []
      const docExtra =
        acceptedList.length > 0 && !p.doc?.includes(acceptedList[0])
          ? `\n\nAccepted values: ${acceptedList.map((v) => `\`${v}\``).join(', ')}.`
          : ''
      return makeDef({
        name: p.name,
        containerName: spec.name,
        kindChip: 'parameter',
        symbolKind: 'parameter',
        originLabel: `PowerShell · ${mod}`,
        moduleName: mod,
        signature: `(parameter) ${spec.name} ${p.name}${p.type && p.type !== 'switch' && p.type !== 'SwitchParameter' ? ` <${p.type}>` : ' [SwitchParameter]'}`,
        docSummary: `${p.doc || `Parameter \`${p.name}\` of \`${spec.name}\`.`}${docExtra}`,
        metadataLine: metaBits.join(' · '),
        aliases: p.aliases,
        docsUrl: `https://learn.microsoft.com/en-us/powershell/module/${mod.toLowerCase()}/${spec.name.toLowerCase()}`
      })
    }
  }

  // 2. PowerShell Common Parameter (`-ErrorAction`, `-Verbose`, `-WhatIf`, ...)
  for (const [k, cp] of Object.entries(PS_COMMON_PARAMS)) {
    if (k === lowerParam || cp.aliases?.some((a) => a.toLowerCase() === lowerParam)) {
      const displayName = k.replace(/^-([a-z])/, (_, c: string) => `-${c.toUpperCase()}`)
      return makeDef({
        name: cleanParam || displayName,
        containerName: canonical || 'CommonParameters',
        kindChip: 'parameter',
        symbolKind: 'parameter',
        originLabel: 'PowerShell · CommonParameters',
        moduleName: 'Microsoft.PowerShell.Core',
        signature: `(common parameter) ${cleanParam} <${cp.type}>`,
        docSummary: cp.doc,
        metadataLine: 'Required: false · Position: named · Common Parameter',
        aliases: cp.aliases,
        docsUrl: 'https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_commonparameters'
      })
    }
  }

  // 3. Extract parameter from cmdlet syntax signature if present even without explicit `params[]` entry
  if (spec?.signature) {
    const escaped = cleanParam.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const sigMatch = new RegExp(`(${escaped})(?:\\s+<([^>]+)>)?`, 'i').exec(spec.signature)
    if (sigMatch) {
      const pType = sigMatch[2] || 'SwitchParameter'
      const mod = spec.module || inferPsModule(spec.name)
      return makeDef({
        name: sigMatch[1],
        containerName: spec.name,
        kindChip: 'parameter',
        symbolKind: 'parameter',
        originLabel: `PowerShell · ${mod}`,
        moduleName: mod,
        signature: `(parameter) ${spec.name} ${sigMatch[1]}${sigMatch[2] ? ` <${pType}>` : ''}`,
        docSummary: `Named parameter \`${sigMatch[1]}\` of cmdlet \`${spec.name}\` (${spec.doc})`,
        metadataLine: `Type: ${pType} · Position: named`,
        docsUrl: `https://learn.microsoft.com/en-us/powershell/module/${mod.toLowerCase()}/${spec.name.toLowerCase()}`
      })
    }
  }

  return null
}

const PS_CANONICAL_VALUE_CASE: Record<string, string> = {
  runas: 'RunAs',
  runasuser: 'RunAsUser',
  open: 'Open',
  print: 'Print',
  edit: 'Edit',
  find: 'Find',
  explore: 'Explore',
  normal: 'Normal',
  hidden: 'Hidden',
  minimized: 'Minimized',
  maximized: 'Maximized',
  stop: 'Stop',
  continue: 'Continue',
  silentlycontinue: 'SilentlyContinue',
  inquire: 'Inquire',
  ignore: 'Ignore',
  break: 'Break',
  utf8: 'UTF8',
  utf8nobom: 'UTF8NoBOM',
  utf8bom: 'UTF8BOM',
  unicode: 'Unicode',
  ascii: 'ASCII',
  default: 'Default',
  remotesigned: 'RemoteSigned',
  allsigned: 'AllSigned',
  unrestricted: 'Unrestricted',
  bypass: 'Bypass',
  restricted: 'Restricted',
  symboliclink: 'SymbolicLink',
  hardlink: 'HardLink',
  sha256: 'SHA256',
  sha384: 'SHA384',
  sha512: 'SHA512',
  sha1: 'SHA1',
  md5: 'MD5'
}

function formatPsCanonicalValue(v: string): string {
  const mapped = PS_CANONICAL_VALUE_CASE[v.toLowerCase()]
  if (mapped) return mapped
  return v ? v[0].toUpperCase() + v.slice(1) : v
}

export function lookupPowerShellParamValue(
  cmdName: string,
  paramToken: string,
  valueToken: string
): BuiltinHoverInfo | null {
  const cleanParam = paramToken.trim().replace(/:$/, '')
  const lowerParam = cleanParam.toLowerCase()
  const cleanVal = valueToken.trim().replace(/^["']|["']$/g, '')
  const lowerVal = cleanVal.toLowerCase()
  const canonical = resolvePowerShellCanonicalCmdlet(cmdName)
  const spec = PS_CMDLET_SPECS_MAP.get(canonical.toLowerCase())
  const mod = spec?.module || (canonical.includes('-') ? inferPsModule(canonical) : 'Microsoft.PowerShell.Core')

  // 1. Cmdlet-specific parameter acceptedValues (e.g. `Start-Process -Verb RunAs`)
  const paramSpec = spec?.params?.find(
    (p) =>
      p.name.toLowerCase() === lowerParam ||
      p.aliases?.some((a) => a.toLowerCase() === lowerParam)
  )
  const cmdValDesc = paramSpec?.acceptedValues?.[lowerVal]
  if (cmdValDesc) {
    const siblings = Object.keys(paramSpec!.acceptedValues!)
      .filter((k) => k !== lowerVal)
      .map(formatPsCanonicalValue)
    return makeDef({
      name: cleanVal,
      containerName: `${spec!.name} ${paramSpec!.name}`,
      kindChip: 'argument',
      symbolKind: 'enum-member',
      originLabel: `PowerShell · ${mod}`,
      moduleName: mod,
      signature: `(argument) ${spec!.name} ${paramSpec!.name} ${cleanVal}`,
      docSummary: cmdValDesc,
      metadataLine: `Parameter: ${paramSpec!.name} <${paramSpec!.type || 'String'}>${siblings.length > 0 ? ` · Related: ${siblings.join(', ')}` : ''}`,
      docsUrl: `https://learn.microsoft.com/en-us/powershell/module/${mod.toLowerCase()}/${spec!.name.toLowerCase()}`
    })
  }

  // 2. Global PowerShell parameter value catalog (`-Verb`, `-WindowStyle`, `-ErrorAction`, `-Encoding`, `-ExecutionPolicy`, `-ItemType`, `-PathType`, `-Algorithm`, `-Method`)
  const canonicalParamKey =
    lowerParam === '-ea'
      ? '-erroraction'
      : lowerParam === '-wa'
        ? '-warningaction'
        : lowerParam === '-infa'
          ? '-informationaction'
          : lowerParam
  const globalVals = PS_GLOBAL_PARAM_VALUES[canonicalParamKey]
  const globalDesc = globalVals?.[lowerVal]
  if (globalDesc) {
    const siblings = Object.keys(globalVals)
      .filter((k) => k !== lowerVal)
      .map(formatPsCanonicalValue)
    return makeDef({
      name: cleanVal,
      containerName: `${canonical} ${cleanParam}`,
      kindChip: 'argument',
      symbolKind: 'enum-member',
      originLabel: `PowerShell · ${mod}`,
      moduleName: mod,
      signature: `(argument) ${canonical} ${cleanParam} ${cleanVal}`,
      docSummary: globalDesc,
      metadataLine: `Parameter: ${cleanParam}${siblings.length > 0 ? ` · Other values: ${siblings.join(', ')}` : ''}`
    })
  }

  // 3. Even for arbitrary argument values bound to a known cmdlet parameter (e.g. `-FilePath "wt.exe"` or `-WorkingDirectory "C:\work"`)
  const execInfo = lowerParam === '-filepath' || lowerParam === '-path' ? lookupCommonExecutable(cleanVal) : null
  if (paramSpec || execInfo) {
    const execLine = execInfo ? `\n\nExecutable: **${execInfo.title}** — ${execInfo.summary}` : ''
    return makeDef({
      name: valueToken.trim(),
      containerName: `${canonical} ${paramSpec?.name || cleanParam}`,
      kindChip: 'argument',
      symbolKind: 'parameter',
      originLabel: `PowerShell · ${mod}`,
      moduleName: mod,
      signature: `(argument) ${paramSpec?.name || cleanParam} ${valueToken.trim()}`,
      docSummary: `${paramSpec?.doc || `Argument value bound to parameter \`${cleanParam}\` of \`${canonical}\`.`}${execLine}`,
      metadataLine: `Bound to: ${canonical} ${paramSpec?.name || cleanParam}${paramSpec?.type ? ` <${paramSpec.type}>` : ''}`
    })
  }

  return null
}

export function lookupPowerShellPositionalArg(
  cmdName: string,
  posIndex: number,
  rawToken: string,
  resolvedExecPath?: string | null
): BuiltinHoverInfo | null {
  const canonical = resolvePowerShellCanonicalCmdlet(cmdName)
  const spec = PS_CMDLET_SPECS_MAP.get(canonical.toLowerCase())
  const mod = spec?.module || (canonical.includes('-') ? inferPsModule(canonical) : 'Microsoft.PowerShell.Core')
  const paramName = getPowerShellCmdletPositionalParamName(canonical, posIndex)
  const paramSpec = paramName
    ? spec?.params?.find((p) => p.name.toLowerCase() === paramName.toLowerCase())
    : undefined

  const unquoted = rawToken.trim().replace(/^["']|["']$/g, '')
  const execInfo = lookupCommonExecutable(unquoted)
  if (!paramName && !execInfo && !resolvedExecPath) return null

  const parts: string[] = []
  if (paramSpec?.doc) {
    parts.push(paramSpec.doc)
  } else if (paramName) {
    parts.push(`Positional argument #${posIndex} bound to \`${canonical} ${paramName}\`.`)
  }
  if (execInfo) {
    parts.push(`Target executable: **${execInfo.title}** — ${execInfo.summary}`)
  }
  if (resolvedExecPath) {
    parts.push(`Resolved path: \`${resolvedExecPath}\``)
  }

  const pType = paramSpec?.type || 'String'
  const sigTarget = paramName ? `${paramName} ${rawToken.trim()}` : rawToken.trim()
  return makeDef({
    name: rawToken.trim(),
    containerName: paramName ? `${canonical} ${paramName}` : canonical,
    kindChip: 'argument',
    symbolKind: 'parameter',
    originLabel: `PowerShell · ${mod}`,
    moduleName: mod,
    signature: `(positional arg ${posIndex}) ${canonical} ${sigTarget}`,
    docSummary: parts.join('\n\n'),
    metadataLine: [
      paramName ? `Parameter: ${paramName} <${pType}>` : null,
      `Position: ${posIndex}`,
      paramSpec?.mandatory ? 'Required: true' : null
    ]
      .filter(Boolean)
      .join(' · '),
    docsUrl: spec
      ? `https://learn.microsoft.com/en-us/powershell/module/${mod.toLowerCase()}/${spec.name.toLowerCase()}`
      : undefined
  })
}

export function lookupPowerShellAttribute(attrName: string): BuiltinHoverInfo | null {
  const clean = attrName.trim().replace(/^\[|\]$/g, '').replace(/\(.*$/, '').trim()
  const hit = PS_ATTRIBUTES[clean.toLowerCase()]
  if (!hit) return null
  return makeDef({
    name: `[${clean}]`,
    kindChip: 'attribute',
    symbolKind: 'decorator',
    originLabel: 'PowerShell Attribute',
    signature: hit.sig,
    docSummary: hit.doc,
    docsUrl: hit.docsUrl
  })
}

export function lookupPowerShellDotNet(typeName: string, memberName?: string | null): BuiltinHoverInfo | null {
  const cleanType = typeName.trim().replace(/^\[|\]$/g, '').trim()
  const lower = cleanType.toLowerCase()
  const normalizedKey =
    PS_DOTNET_TYPES[lower]
      ? lower
      : PS_DOTNET_TYPES[`system.${lower}`]
        ? `system.${lower}`
        : PS_DOTNET_TYPES[`system.io.${lower}`]
          ? `system.io.${lower}`
          : PS_DOTNET_TYPES[`system.text.${lower}`]
            ? `system.text.${lower}`
            : PS_DOTNET_TYPES[`system.security.principal.${lower}`]
              ? `system.security.principal.${lower}`
              : null

  if (!normalizedKey) return null
  const typeEntry = PS_DOTNET_TYPES[normalizedKey]
  if (memberName) {
    const mHit = typeEntry.members?.[memberName.toLowerCase()]
    if (mHit) {
      return makeDef({
        name: memberName,
        containerName: `[${typeEntry.fullName}]`,
        kindChip: 'method',
        symbolKind: 'method',
        originLabel: `.NET · ${typeEntry.fullName}`,
        signature: mHit.sig,
        docSummary: mHit.doc,
        returnsDoc: mHit.returns,
        docsUrl: `https://learn.microsoft.com/en-us/dotnet/api/${typeEntry.fullName.toLowerCase()}.${memberName.toLowerCase()}`
      })
    }
  }
  return makeDef({
    name: `[${typeEntry.fullName}]`,
    kindChip: 'class',
    symbolKind: 'class',
    originLabel: `.NET Framework / BCL`,
    signature: `class ${typeEntry.fullName}`,
    docSummary: typeEntry.doc,
    docsUrl: `https://learn.microsoft.com/en-us/dotnet/api/${typeEntry.fullName.toLowerCase()}`
  })
}

// ── Batch Contextual Flag & Argument Catalog ─────────────────────────────────

const BATCH_CONTEXT_FLAGS: Record<string, Record<string, [string, string]>> = {
  for: {
    '/f': ['for /f ["options"] %%i in (file | "str" | \'cmd\') do ...', 'Parses lines from files, strings, or command output (`usebackq`, `delims=`, `tokens=`, `skip=`, `eol=`).'],
    '/r': ['for /r [[drive:]path] %%i in (set) do ...', 'Walks the directory tree rooted at `path`, executing the `for` loop in each subdirectory.'],
    '/d': ['for /d %%i in (set) do ...', 'Matches directory names only instead of file names when expanding wildcards in `set`.'],
    '/l': ['for /l %%i in (start,step,end) do ...', 'Iterates numerically from `start` to `end` incrementing by `step`.']
  },
  if: {
    '/i': ['if /i "a"=="b" command', 'Performs case-insensitive string comparison in `if`.'],
    exist: ['if [not] exist path command', 'Tests whether the specified file or directory exists on disk.'],
    defined: ['if [not] defined varName command', 'Tests whether environment variable `varName` is currently defined (non-empty).'],
    errorlevel: ['if errorlevel N command', 'True if the last command\'s `%ERRORLEVEL%` is greater than or equal to `N`.'],
    not: ['if not condition command', 'Negates the following `if` condition.'],
    equ: ['if a EQU b', 'Numeric/string equality comparison (`==`).'],
    neq: ['if a NEQ b', 'Not-equal comparison (`!=`).'],
    lss: ['if a LSS b', 'Less-than comparison (`<`).'],
    leq: ['if a LEQ b', 'Less-than-or-equal comparison (`<=`).'],
    gtr: ['if a GTR b', 'Greater-than comparison (`>`).'],
    geq: ['if a GEQ b', 'Greater-than-or-equal comparison (`>=`).']
  },
  set: {
    '/a': ['set /a "var=expr"', 'Evaluates the right-hand side as a 32-bit signed integer arithmetic expression (`+`, `-`, `*`, `/`, `%`, bitwise ops).'],
    '/p': ['set /p "var=Prompt text: "', 'Prompts the user interactively and assigns the entered line of input to `var`.']
  },
  setlocal: {
    enabledelayedexpansion: ['setlocal EnableDelayedExpansion', 'Enables `!var!` runtime variable expansion inside parenthesized `if (...)` and `for (...)` blocks so mutations are visible immediately.'],
    disabledelayedexpansion: ['setlocal DisableDelayedExpansion', 'Disables `!var!` delayed expansion (treats `!` as a literal character).'],
    enableextensions: ['setlocal EnableExtensions', 'Enables CMD Command Extensions (`for /f`, `set /a`, `%~dp0`, `if defined`).'],
    disableextensions: ['setlocal DisableExtensions', 'Disables CMD Command Extensions for legacy MS-DOS compatibility.']
  },
  cd: {
    '/d': ['cd /d "D:\\path"', 'Changes both the current drive letter and the current directory simultaneously.']
  },
  chdir: {
    '/d': ['chdir /d "D:\\path"', 'Changes both the current drive letter and the current directory simultaneously.']
  },
  del: {
    '/f': ['del /f files', 'Forces deletion of read-only files.'],
    '/s': ['del /s files', 'Deletes specified files recursively from all subdirectories.'],
    '/q': ['del /q files', 'Quiet mode; suppresses confirmation prompts when deleting global wildcards.'],
    '/p': ['del /p files', 'Prompts for confirmation before deleting each file.'],
    '/a': ['del /a[:attributes] files', 'Selects files to delete based on file attributes (`R`, `H`, `S`, `A`).']
  },
  erase: {
    '/f': ['erase /f files', 'Forces deletion of read-only files.'],
    '/s': ['erase /s files', 'Deletes specified files recursively from all subdirectories.'],
    '/q': ['erase /q files', 'Quiet mode; suppresses confirmation prompts.']
  },
  rd: {
    '/s': ['rd /s path', 'Removes the directory tree including all subdirectories and files.'],
    '/q': ['rd /q path', 'Quiet mode; suppresses confirmation when removing a directory tree with `/s`.']
  },
  rmdir: {
    '/s': ['rmdir /s path', 'Removes the directory tree including all subdirectories and files.'],
    '/q': ['rmdir /q path', 'Quiet mode; suppresses confirmation when used with `/s`.']
  },
  exit: {
    '/b': ['exit /b [exitCode]', 'Exits only the current batch script or `call :label` subroutine (preserving the parent `cmd.exe` shell) and sets `%ERRORLEVEL%`.']
  },
  start: {
    '/wait': ['start "" /wait program', 'Starts the application and blocks until it terminates.'],
    '/b': ['start /b program', 'Starts the application in the current console window without opening a new window.'],
    '/d': ['start /d "path" program', 'Sets the initial working directory for the launched process.'],
    '/min': ['start /min program', 'Starts the window minimized.'],
    '/max': ['start /max program', 'Starts the window maximized.']
  },
  cmd: {
    '/c': ['cmd /c command', 'Executes `command` in a new `cmd.exe` instance and terminates immediately afterward.'],
    '/k': ['cmd /k command', 'Executes `command` in a new `cmd.exe` instance and keeps the shell open.'],
    '/q': ['cmd /q', 'Turns command echoing off in the new shell.']
  },
  taskkill: {
    '/f': ['taskkill /f ...', 'Forcefully terminates the target process(es).'],
    '/t': ['taskkill /t ...', 'Terminates the specified process and any child processes started by it (tree kill).'],
    '/im': ['taskkill /im image.exe', 'Specifies the image name (executable filename) of the process(es) to terminate.'],
    '/pid': ['taskkill /pid processId', 'Specifies the numeric Process ID (PID) of the process to terminate.']
  },
  robocopy: {
    '/mir': ['robocopy src dst /mir', 'Mirrors a directory tree (equivalent to `/e /purge`; deletes destination files/dirs absent from source).'],
    '/e': ['robocopy src dst /e', 'Copies all subdirectories including empty ones.'],
    '/s': ['robocopy src dst /s', 'Copies non-empty subdirectories.'],
    '/r': ['robocopy ... /r:N', 'Specifies the number of retries on failed copies (default is 1,000,000).'],
    '/w': ['robocopy ... /w:N', 'Specifies wait time in seconds between retries (default is 30).'],
    '/mt': ['robocopy ... /mt[:N]', 'Enables multi-threaded copies with `N` threads (default 8, max 128).'],
    '/np': ['robocopy ... /np', 'Suppresses percentage-copied progress output in logs.'],
    '/nfl': ['robocopy ... /nfl', 'No File List — omits individual filenames from log output.'],
    '/ndl': ['robocopy ... /ndl', 'No Directory List — omits directory names from log output.'],
    '/xo': ['robocopy ... /xo', 'Excludes older files (only overwrites when source is newer).']
  },
  xcopy: {
    '/e': ['xcopy src dst /e', 'Copies directories and subdirectories, including empty ones.'],
    '/i': ['xcopy src dst /i', 'Assumes destination is a directory when copying multiple files and destination does not exist.'],
    '/y': ['xcopy src dst /y', 'Suppresses prompts to confirm overwriting an existing destination file.'],
    '/h': ['xcopy src dst /h', 'Copies hidden and system files as well.'],
    '/s': ['xcopy src dst /s', 'Copies non-empty directories and subdirectories.']
  },
  dir: {
    '/b': ['dir /b', 'Bare format (filenames/paths only, without headers or summary).'],
    '/s': ['dir /s', 'Lists files recursively across all subdirectories.'],
    '/a': ['dir /a[:attrs]', 'Filters entries by attributes (e.g. `/a:d` directories only, `/a:-d` files only).']
  },
  copy: {
    '/y': ['copy /y src dst', 'Suppresses confirmation prompts before overwriting an existing file.']
  },
  move: {
    '/y': ['move /y src dst', 'Suppresses confirmation prompts before overwriting an existing file.']
  },
  findstr: {
    '/i': ['findstr /i pattern files', 'Specifies case-insensitive search.'],
    '/r': ['findstr /r pattern files', 'Interprets search strings as regular expressions.'],
    '/l': ['findstr /l pattern files', 'Interprets search strings literally.'],
    '/s': ['findstr /s pattern files', 'Searches matching files in the current directory and all subdirectories.'],
    '/n': ['findstr /n pattern files', 'Prints the 1-based line number before each matching line.'],
    '/v': ['findstr /v pattern files', 'Prints only lines that do not contain a match.']
  },
  mklink: {
    '/d': ['mklink /d Link Target', 'Creates a directory symbolic link.'],
    '/h': ['mklink /h Link Target', 'Creates a hard link instead of a symbolic link.'],
    '/j': ['mklink /j Link Target', 'Creates an NTFS directory junction (does not require elevation).']
  },
  where: {
    '/q': ['where /q pattern', 'Quiet mode; suppresses stdout and reports match existence solely via `%ERRORLEVEL%`.'],
    '/r': ['where /r dir pattern', 'Searches recursively starting at `dir`.']
  },
  powershell: {
    '-noprofile': ['powershell -NoProfile', 'Skips loading the user and system PowerShell profile scripts for faster, deterministic execution.'],
    '-noninteractive': ['powershell -NonInteractive', 'Runs without presenting interactive prompts to the user.'],
    '-executionpolicy': ['powershell -ExecutionPolicy <Policy>', 'Sets the default execution policy for the session (`Bypass`, `RemoteSigned`, `AllSigned`).'],
    '-command': ['powershell -Command "<script>"', 'Executes the specified PowerShell commands and exits.'],
    '-file': ['powershell -File <script.ps1>', 'Executes the specified `.ps1` script file in local scope.'],
    '-windowstyle': ['powershell -WindowStyle <Style>', 'Sets the console window style (`Normal`, `Hidden`, `Minimized`, `Maximized`).'],
    '-encodedcommand': ['powershell -EncodedCommand <Base64>', 'Accepts a UTF-16LE Base64-encoded command string.'],
    '-noexit': ['powershell -NoExit', 'Keeps the PowerShell session open after executing startup commands.']
  },
  pwsh: {
    '-noprofile': ['pwsh -NoProfile', 'Skips loading PowerShell profile scripts for faster, deterministic execution.'],
    '-noninteractive': ['pwsh -NonInteractive', 'Runs without presenting interactive prompts to the user.'],
    '-executionpolicy': ['pwsh -ExecutionPolicy <Policy>', 'Sets the default execution policy for the session (`Bypass`, `RemoteSigned`, `AllSigned`).'],
    '-command': ['pwsh -Command "<script>"', 'Executes the specified PowerShell commands and exits.'],
    '-file': ['pwsh -File <script.ps1>', 'Executes the specified `.ps1` script file.'],
    '-windowstyle': ['pwsh -WindowStyle <Style>', 'Sets the console window style (`Normal`, `Hidden`, `Minimized`, `Maximized`).']
  }
}

export function lookupBatchCommandContext(
  cmdName: string,
  token: string,
  prevToken?: string | null
): BuiltinHoverInfo | null {
  const cmd = cmdName.trim().toLowerCase().replace(/^@/, '').replace(/\.exe$/i, '')
  const raw = token.trim()
  const lower = raw.toLowerCase()
  // Normalize flags with value suffix like `/r:2`, `/w:5`, `/mt:8`, `/a:d`
  const flagHead = lower.includes(':') && (lower.startsWith('/') || lower.startsWith('-'))
    ? lower.slice(0, lower.indexOf(':'))
    : lower

  // Check if token is a value to a previous powershell flag (e.g. `powershell -ExecutionPolicy Bypass`)
  if ((cmd === 'powershell' || cmd === 'pwsh') && prevToken) {
    const valHit = lookupPowerShellParamValue(cmd, prevToken, raw)
    if (valHit) return valHit
  }

  const cmdFlags = BATCH_CONTEXT_FLAGS[cmd]
  if (cmdFlags) {
    const hit = cmdFlags[lower] ?? cmdFlags[flagHead]
    if (hit) {
      return makeDef({
        name: raw,
        containerName: cmd,
        kindChip: raw.startsWith('/') || raw.startsWith('-') ? 'flag' : 'option',
        symbolKind: 'parameter',
        originLabel: `CMD / Batch · ${cmd}`,
        signature: hit[0],
        docSummary: hit[1]
      })
    }
  }
  return null
}

// ── Bash / Shell Contextual Flag, Combined Flag & Subcommand Catalog ─────────

interface ShellCmdContextSpec {
  flags?: Record<string, string>
  subcommands?: Record<string, [string, string]>
  valueForFlag?: Record<string, Record<string, string>>
}

const SHELL_CONTEXT_SPECS: Record<string, ShellCmdContextSpec> = {
  set: {
    flags: {
      '-e': 'Exit immediately if any command exits with a non-zero status (`errexit`).',
      '-u': 'Treat references to unset variables as an error and exit (`nounset`).',
      '-x': 'Print each command and its expanded arguments to stderr before executing (`xtrace`).',
      '-o': 'Enable the named shell option that follows (e.g. `set -o pipefail`).',
      '+e': 'Disable `errexit` mode.',
      '+u': 'Disable `nounset` mode.',
      '+x': 'Disable command execution tracing (`xtrace`).',
      '-f': 'Disable pathname globbing (`noglob`).',
      '-C': 'Prevent output redirection `>` from overwriting existing files (`noclobber`).',
      '-a': 'Automatically export all subsequently modified or created variables (`allexport`).'
    },
    valueForFlag: {
      '-o': {
        pipefail: 'Sets the return value of a pipeline to the status of the last command to exit with a non-zero status (or zero if all succeed).',
        errexit: 'Exit immediately if a command exits with a non-zero status (equivalent to `set -e`).',
        nounset: 'Treat unset variables as errors during parameter expansion (equivalent to `set -u`).',
        xtrace: 'Print expanded commands before execution (equivalent to `set -x`).',
        noclobber: 'Disallow overwriting existing regular files with `>` redirection.',
        allexport: 'Automatically mark modified or created variables for export.'
      }
    }
  },
  git: {
    subcommands: {
      status: ['git status [-sb] [--porcelain]', 'Displays working tree and staging area status.'],
      diff: ['git diff [--cached | --staged] [--stat] [path...]', 'Shows changes between commits, staging area, and working tree.'],
      add: ['git add [-A | -p | path...]', 'Stages file contents into the index for the next commit.'],
      commit: ['git commit [-m "msg"] [--amend] [--no-edit]', 'Records staged changes to the repository history.'],
      switch: ['git switch [-c new-branch] <branch>', 'Switches branches (or creates and switches with `-c`).'],
      checkout: ['git checkout [-b new-branch] <target>', 'Switches branches or restores working tree files.'],
      branch: ['git branch [-a] [-d | -D name]', 'Lists, creates, or deletes Git branches.'],
      rebase: ['git rebase [-i] [--onto ...] <upstream>', 'Reapplies commits on top of another base tip.'],
      merge: ['git merge [--no-ff | --ff-only | --squash] <branch>', 'Joins two or more development histories together.'],
      log: ['git log [--oneline] [--graph] [-n N]', 'Shows commit history logs.'],
      stash: ['git stash [push | pop | apply | list | drop]', 'Temporarily shelves uncommitted working tree modifications.'],
      worktree: ['git worktree [add | list | remove | prune]', 'Manages multiple linked working trees attached to the same repository.'],
      push: ['git push [-u] [--force-with-lease] [remote] [branch]', 'Updates remote refs along with associated objects.'],
      pull: ['git pull [--rebase] [--ff-only]', 'Fetches from and integrates with a remote repository/branch.'],
      fetch: ['git fetch [--all] [--prune]', 'Downloads objects and refs from remote repositories without modifying the working tree.'],
      reset: ['git reset [--soft | --mixed | --hard] <ref>', 'Resets current HEAD to the specified state.'],
      'rev-parse': ['git rev-parse [--show-toplevel | --abbrev-ref HEAD | HEAD]', 'Resolves Git revision identifiers and repository paths for scripting.']
    },
    flags: {
      '--porcelain': 'Outputs stable, machine-parseable format for scripts.',
      '--cached': 'Shows or operates on staged changes in the index (synonym of `--staged`).',
      '--staged': 'Shows or operates on staged changes in the index.',
      '--amend': 'Replaces the tip commit of the current branch with a new commit.',
      '--no-edit': 'Uses the existing commit message without launching an editor.',
      '--force-with-lease': 'Safely force-pushes only if the remote branch matches the expected ref.',
      '--rebase': 'Rebases local commits on top of fetched upstream commits instead of merging.',
      '--oneline': 'Condenses each commit to a single `<short-hash> <subject>` line.',
      '--graph': 'Draws a text-based commit ancestry graph alongside log output.',
      '--decorate': 'Shows branch and tag ref names beside commits.',
      '--stat': 'Displays a diffstat summary of modified files and line counts.',
      '--hard': 'Resets the index and working tree, discarding all tracked local changes.',
      '--soft': 'Moves HEAD without modifying the index or working tree.',
      '--show-toplevel': 'Prints the absolute path of the top-level repository working directory.',
      '-m': 'Specifies the commit or tag message inline.',
      '-a': 'Stages all modified/deleted tracked files (or shows all branches/tags).',
      '-b': 'Creates and switches to a new branch.',
      '-c': 'Creates and switches to a new branch (`git switch -c`).',
      '-p': 'Interactive patch mode selecting individual hunks.',
      '-n': 'Limits the number of commits shown (or dry-run).'
    }
  },
  docker: {
    subcommands: {
      build: ['docker build [-t tag] [-f Dockerfile] [--platform ...] <context>', 'Builds an OCI container image from a Dockerfile.'],
      run: ['docker run [--rm] [-it] [-d] [-p host:container] [-v src:dst] <image>', 'Creates and starts a new container from an image.'],
      compose: ['docker compose [up | down | ps | logs | exec | build]', 'Defines and runs multi-container applications from `compose.yaml`.'],
      exec: ['docker exec [-it] <container> <command>', 'Runs a command inside an already running container.'],
      ps: ['docker ps [-a] [-q]', 'Lists running containers (`-a` includes stopped containers).'],
      logs: ['docker logs [-f] [--tail N] <container>', 'Fetches stdout/stderr logs of a container.']
    },
    flags: {
      '--rm': 'Automatically removes the container filesystem when it exits.',
      '-i': 'Keeps stdin open even if not attached (`--interactive`).',
      '-t': 'Allocates a pseudo-TTY (`--tty`) or sets image tag in `docker build -t`.',
      '-d': 'Runs the container in detached background mode (`--detach`).',
      '-p': 'Publishes container port(s) to the host (`hostPort:containerPort`).',
      '-v': 'Bind-mounts a host directory or named volume (`src:dst[:ro]`).',
      '-e': 'Sets an environment variable inside the container (`KEY=VALUE`).',
      '--platform': 'Sets target architecture platform (e.g. `linux/amd64`, `linux/arm64`).',
      '-f': 'Specifies alternate Dockerfile/Compose file path or follows log stream.',
      '--no-cache': 'Disables build layer caching during `docker build`.',
      '--build-arg': 'Passes a build-time `ARG` variable to `docker build`.'
    }
  },
  curl: {
    flags: {
      '-f': 'Fail silently on HTTP 4xx/5xx server errors (exits with code 22).',
      '--fail': 'Fail silently on HTTP 4xx/5xx server errors (exits with code 22).',
      '-s': 'Silent mode; hides progress meter and error messages.',
      '--silent': 'Silent mode; hides progress meter and error messages.',
      '-S': 'When combined with `-s`, still prints error messages on failure.',
      '--show-error': 'Prints error messages even when `-s` silent mode is active.',
      '-L': 'Follows HTTP 3xx `Location` redirects.',
      '--location': 'Follows HTTP 3xx `Location` redirects.',
      '-X': 'Specifies the custom HTTP request method (`GET`, `POST`, `PUT`, `DELETE`).',
      '--request': 'Specifies the custom HTTP request method.',
      '-H': 'Adds an extra HTTP header (`"Header: Value"`).',
      '--header': 'Adds an extra HTTP header (`"Header: Value"`).',
      '-d': 'Sends the specified data in an HTTP POST request body.',
      '--data': 'Sends the specified data in an HTTP POST request body.',
      '--json': 'Sends JSON body and automatically sets `Content-Type` and `Accept` to `application/json`.',
      '-o': 'Writes response body to the specified output file instead of stdout.',
      '--output': 'Writes response body to the specified output file.',
      '-O': 'Writes output to a local file named like the remote URL basename.',
      '-I': 'Fetches HTTP response headers only (`HEAD` request).',
      '-i': 'Includes HTTP response headers in the output ahead of the body.',
      '-k': 'Skips TLS certificate verification (`--insecure`).',
      '-u': 'Supplies HTTP authentication credentials (`user:password`).',
      '-v': 'Verbose mode displaying request/response headers and TLS handshake.'
    }
  },
  find: {
    flags: {
      '-name': 'Matches entry basename against a case-sensitive shell glob pattern.',
      '-iname': 'Matches entry basename against a case-insensitive shell glob pattern.',
      '-path': 'Matches the full path against a glob pattern.',
      '-type': 'Filters entries by file type (`f` regular file, `d` directory, `l` symlink).',
      '-maxdepth': 'Descends at most `N` directory levels below the starting path.',
      '-mindepth': 'Skips tests/actions at directory levels shallower than `N`.',
      '-mtime': 'Filters files by modification time in 24-hour periods (`+7` older than 7 days, `-1` within 24h).',
      '-size': 'Filters files by size (e.g. `+10M`, `-100k`).',
      '-exec': 'Executes a command on matched files (`{}` is substituted with the path; terminate with `\\;` or `+`).',
      '-delete': 'Deletes matched files/empty directories directly.',
      '-print0': 'Prints full paths terminated by a NUL byte (`\\0`) for safe pairing with `xargs -0`.'
    },
    valueForFlag: {
      '-type': {
        f: 'Regular file.',
        d: 'Directory.',
        l: 'Symbolic link.',
        p: 'Named pipe (FIFO).',
        s: 'Unix domain socket.'
      }
    }
  },
  grep: {
    flags: {
      '-E': 'Interprets the pattern as an Extended Regular Expression (ERE).',
      '-F': 'Interprets the pattern as a fixed literal string (no regex metacharacters).',
      '-P': 'Interprets the pattern as a Perl-Compatible Regular Expression (PCRE).',
      '-i': 'Ignores case distinctions in both pattern and input.',
      '-n': 'Prefixes each matching line with its 1-based line number.',
      '-r': 'Searches directories recursively.',
      '-R': 'Searches directories recursively, following all symbolic links.',
      '-v': 'Inverts matching to select non-matching lines.',
      '-c': 'Suppresses normal output and prints a count of matching lines per file.',
      '-l': 'Prints only the names of files containing at least one match.',
      '-o': 'Prints only the matched non-empty substring parts of each line.',
      '-q': 'Quiet mode; suppresses stdout and exits `0` immediately on first match.',
      '-w': 'Matches only whole words bounded by non-word characters.',
      '-A': 'Prints `NUM` lines of trailing context after each match.',
      '-B': 'Prints `NUM` lines of leading context before each match.',
      '-C': 'Prints `NUM` lines of surrounding context before and after each match.'
    }
  },
  sed: {
    flags: {
      '-E': 'Uses Extended Regular Expressions (ERE) in scripts.',
      '-r': 'Uses Extended Regular Expressions (GNU alias of `-E`).',
      '-n': 'Suppresses automatic printing of pattern space (output only explicit `p` commands).',
      '-i': 'Edits files in place (optional backup suffix; macOS BSD sed requires `-i ""`).',
      '-e': 'Appends the following expression to the list of sed commands to execute.',
      '-f': 'Reads sed commands from the specified script file.'
    }
  },
  awk: {
    flags: {
      '-F': 'Sets the input field separator `FS` (literal string or regex, e.g. `-F,` or `-F:`).',
      '-v': 'Assigns an Awk variable before program execution begins (`-v name=value`).',
      '-f': 'Reads the Awk program source from the specified file.'
    }
  },
  tar: {
    flags: {
      '-c': 'Create a new archive (`--create`).',
      '-x': 'Extract files from an archive (`--extract`).',
      '-t': 'List archive contents without extracting (`--list`).',
      '-z': 'Filter archive through `gzip` (`.tar.gz` / `.tgz`).',
      '-j': 'Filter archive through `bzip2` (`.tar.bz2`).',
      '-J': 'Filter archive through `xz` (`.tar.xz`).',
      '--zstd': 'Filter archive through `zstd` (`.tar.zst`).',
      '-v': 'Verbosely list files processed.',
      '-f': 'Use the specified archive file path (`-f archive.tar.gz`).',
      '-C': 'Change to directory `DIR` before performing archiving or extraction.'
    }
  },
  rm: {
    flags: {
      '-r': 'Removes directories and their contents recursively.',
      '-R': 'Removes directories and their contents recursively.',
      '-f': 'Ignores nonexistent files/arguments and never prompts for confirmation.',
      '-i': 'Prompts before every removal.',
      '-v': 'Explains what is being removed.'
    }
  },
  mkdir: {
    flags: {
      '-p': 'Creates intermediate parent directories as needed and does not fail if the directory already exists.',
      '-m': 'Sets file mode (permissions) on the created directory (e.g. `-m 755`).'
    }
  },
  xargs: {
    flags: {
      '-0': 'Reads input items delimited by NUL bytes instead of whitespace (pairs with `find -print0`).',
      '-n': 'Uses at most `max-args` arguments per command invocation.',
      '-P': 'Runs up to `max-procs` processes concurrently (`-P 0` runs as many as possible).',
      '-I': 'Replaces occurrences of the specified placeholder string (e.g. `{}`) with each input line.',
      '-r': 'Does not run the command if standard input is empty.'
    }
  },
  jq: {
    flags: {
      '-r': 'Raw output: writes string results directly without JSON quotes.',
      '-c': 'Compact output: prints each JSON object on a single line (NDJSON/JSONL).',
      '-e': 'Exit-status mode: sets exit code `1` if the last output value is `false` or `null`.',
      '-s': 'Slurp mode: reads the entire input stream into a single JSON array.',
      '--arg': 'Binds a string variable (`--arg name value`) accessible as `$name` inside the filter.',
      '--argjson': 'Binds a JSON-parsed value (`--argjson name json`) accessible as `$name`.'
    }
  },
  rsync: {
    flags: {
      '-a': 'Archive mode: recursive transfer preserving symlinks, permissions, timestamps, group, and owner.',
      '-v': 'Increases output verbosity.',
      '-z': 'Compresses file data during transfer.',
      '--delete': 'Deletes extraneous files from the destination directory that do not exist in source.',
      '--dry-run': 'Performs a trial run with no filesystem modifications made.',
      '--exclude': 'Excludes files matching the specified glob pattern.'
    }
  },
  read: {
    flags: {
      '-r': 'Raw mode: disables backslash escape interpretation (prevents mangling `\\`).',
      '-p': 'Displays a prompt string before reading input.',
      '-a': 'Assigns read words sequentially into an indexed array.',
      '-t': 'Times out after the specified number of seconds.'
    }
  }
}

export function lookupShellCommandContext(
  cmdName: string,
  token: string,
  prevToken?: string | null,
  argIndex = 0
): BuiltinHoverInfo | null {
  const cmd = cmdName.trim().replace(/^.*\//, '')
  const raw = token.trim()
  const spec = SHELL_CONTEXT_SPECS[cmd]
  if (!spec) return null

  // 1. Value for preceding flag (e.g. `set -o pipefail`, `set -euo pipefail`, `find -type f`)
  if (prevToken && spec.valueForFlag) {
    const cleanPrev = prevToken.trim()
    let valMap = spec.valueForFlag[cleanPrev]
    // Handle combined short flags ending with the option-taking letter (e.g. `-euo` -> `-o`)
    if (!valMap && /^-[A-Za-z]{2,}$/.test(cleanPrev)) {
      valMap = spec.valueForFlag[`-${cleanPrev[cleanPrev.length - 1]}`]
    }
    const valDesc = valMap?.[raw]
    if (valDesc) {
      return makeDef({
        name: raw,
        containerName: `${cmd} ${cleanPrev}`,
        kindChip: 'option',
        symbolKind: 'enum-member',
        originLabel: `Shell · ${cmd}`,
        signature: `${cmd} ${cleanPrev} ${raw}`,
        docSummary: valDesc
      })
    }
  }

  // 2. Exact flag match (`-e`, `--porcelain`, `-print0`, etc.)
  const eqIdx = raw.startsWith('--') ? raw.indexOf('=') : -1
  const flagKey = eqIdx > 0 ? raw.slice(0, eqIdx) : raw
  if (spec.flags?.[flagKey]) {
    return makeDef({
      name: flagKey,
      containerName: cmd,
      kindChip: 'flag',
      symbolKind: 'parameter',
      originLabel: `Shell · ${cmd}`,
      signature: `${cmd} ${raw}`,
      docSummary: spec.flags[flagKey]
    })
  }

  // 3. Combined short flags (e.g. `set -euo`, `curl -fsSL`, `grep -rnE`, `tar -czf`, `rm -rf`)
  if (/^-[A-Za-z]{2,}$/.test(raw) && spec.flags) {
    const breakdown: BuiltinHoverParam[] = []
    for (const ch of raw.slice(1)) {
      const d = spec.flags[`-${ch}`]
      if (d) breakdown.push({ name: `-${ch}`, doc: d })
    }
    if (breakdown.length > 0) {
      return makeDef({
        name: raw,
        containerName: cmd,
        kindChip: 'flags',
        symbolKind: 'parameter',
        originLabel: `Shell · ${cmd}`,
        signature: `${cmd} ${raw}`,
        docSummary: `Combined short options passed to \`${cmd}\`:`,
        parameters: breakdown
      })
    }
  }

  // 4. Subcommand match (e.g. `git rebase`, `docker compose`)
  if (argIndex <= 1 && spec.subcommands?.[raw]) {
    const [sig, doc] = spec.subcommands[raw]
    return makeDef({
      name: `${cmd} ${raw}`,
      containerName: cmd,
      kindChip: 'subcommand',
      symbolKind: 'function',
      originLabel: `CLI · ${cmd}`,
      signature: sig,
      docSummary: doc
    })
  }

  return null
}
