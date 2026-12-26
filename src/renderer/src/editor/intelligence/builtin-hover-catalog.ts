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
}

export interface BuiltinHoverInfo {
  name: string
  cardType: 'variable' | 'definition'
  kindChip: string
  symbolKind: string
  originLabel: string
  signature: string
  typeBadge?: string
  containerName?: string
  docSummary: string
  exampleCode?: string
  parameters?: BuiltinHoverParam[]
  returnsDoc?: string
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
  opts?: { kindChip?: string; signature?: string; exampleCode?: string; deprecated?: boolean | string }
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
    deprecated: opts?.deprecated,
    isBuiltin: true
  }
}

// ── 1. PowerShell Catalog ────────────────────────────────────────────────────

interface PsCmdletSpec {
  name: string
  signature: string
  doc: string
  params?: BuiltinHoverParam[]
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
    signature: 'Start-Process [-FilePath] <string> [[-ArgumentList] <string[]>] [-Wait] [-NoNewWindow] [-PassThru]',
    doc: 'Starts one or more processes on the local computer.',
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

const PS_CMDLETS_MAP = new Map<string, BuiltinHoverInfo>()
const PS_ALIASES_MAP = new Map<string, BuiltinHoverInfo>()

for (const spec of PS_CMDLET_SPECS) {
  const card = makeDef({
    name: spec.name,
    kindChip: 'cmdlet',
    symbolKind: 'function',
    originLabel: 'PowerShell Built-in',
    signature: spec.signature,
    docSummary: spec.doc,
    parameters: spec.params,
    returnsDoc: spec.returns,
    exampleCode: spec.example,
    aliases: spec.aliases,
    deprecated: spec.deprecated
  })
  PS_CMDLETS_MAP.set(spec.name.toLowerCase(), card)
  if (spec.aliases) {
    for (const al of spec.aliases) {
      PS_ALIASES_MAP.set(al.toLowerCase(), {
        ...card,
        name: `${al} → ${spec.name}`,
        kindChip: 'alias',
        originLabel: `PowerShell Alias → ${spec.name}`,
        docSummary: `Built-in alias for \`${spec.name}\`. ${spec.doc}`
      })
    }
  }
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
  $ismacos: ['bool', '`$true` when running on macOS (PowerShell 6+).']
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

type LangFamily = 'jsts' | 'python' | 'rust' | 'go' | 'cfamily' | 'sql' | 'vbscript' | 'powershell' | 'shell' | 'bat' | 'css' | 'generic'

function toLangFamily(langId: string): LangFamily {
  const l = langId.toLowerCase()
  if (l === 'typescript' || l === 'typescriptreact' || l === 'javascript' || l === 'javascriptreact') return 'jsts'
  if (l === 'python') return 'python'
  if (l === 'rust') return 'rust'
  if (l === 'go') return 'go'
  if (l === 'c' || l === 'cpp' || l === 'java' || l === 'csharp') return 'cfamily'
  if (l === 'sql') return 'sql'
  if (l === 'vbscript' || l === 'wsf') return 'vbscript'
  if (l === 'powershell') return 'powershell'
  if (l === 'shellscript') return 'shell'
  if (l === 'bat') return 'bat'
  if (l === 'css' || l === 'scss' || l === 'less') return 'css'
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
  sig: string
  doc: string
  example?: string
}

const JSTS_STDLIB: Record<string, StdlibEntry> = {
  Promise: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'interface Promise<T>', doc: 'Represents the eventual completion (or failure) of an asynchronous operation and its resulting value.', example: 'const data: Promise<string> = fetchText(url)' },
  Map: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'interface Map<K, V>', doc: 'Ordered key-value collection allowing keys of any type with O(1) lookup, insertion, and deletion.' },
  Set: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'interface Set<T>', doc: 'Ordered collection of unique values with O(1) membership checks (`has`, `add`, `delete`).' },
  WeakMap: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'interface WeakMap<K extends WeakKey, V>', doc: 'Key-value map holding weak references to object keys so entries are garbage-collected automatically.' },
  WeakSet: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'interface WeakSet<T extends WeakKey>', doc: 'Set holding weak references to objects without preventing garbage collection.' },
  Array: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'interface Array<T>', doc: 'Dynamic, ordered list supporting functional transforms (`map`, `filter`, `reduce`, `find`, `flatMap`).' },
  ReadonlyArray: { chip: 'interface', kind: 'interface', origin: 'TypeScript Built-in', sig: 'interface ReadonlyArray<T>', doc: 'Immutable view of an array disallowing mutating methods (`push`, `splice`, index assignment).' },
  Record: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Record<K extends keyof any, T> = { [P in K]: T }', doc: 'Constructs an object type whose property keys are `K` and whose property values are `T`.', example: 'const scores: Record<string, number> = { alice: 10 }' },
  Partial: { chip: 'type', kind: 'type', origin: 'TypeScript Utility Type', sig: 'type Partial<T> = { [P in keyof T]?: T[P] }', doc: 'Constructs a type with all properties of `T` set to optional.' },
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
  console: { chip: 'object', kind: 'namespace', origin: 'Web / Node Global', sig: 'var console: Console', doc: 'Provides debugging console output methods (`log`, `warn`, `error`, `table`, `time`, `assert`).' },
  Math: { chip: 'object', kind: 'namespace', origin: 'ES Standard Library', sig: 'var Math: Math', doc: 'Built-in namespace of mathematical constants (`PI`, `E`) and functions (`min`, `max`, `floor`, `round`, `random`).' },
  JSON: { chip: 'object', kind: 'namespace', origin: 'ES Standard Library', sig: 'var JSON: JSON', doc: 'Built-in JSON serializer (`JSON.stringify`) and parser (`JSON.parse`).' },
  Object: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'var Object: ObjectConstructor', doc: 'Root prototype constructor providing `keys`, `values`, `entries`, `assign`, `freeze`, and `fromEntries`.' },
  Error: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'class Error(message?: string, options?: { cause?: unknown })', doc: 'Base runtime exception capturing a message, stack trace, and optional `cause`.' },
  RegExp: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'class RegExp(pattern: string | RegExp, flags?: string)', doc: 'Regular expression object for pattern matching (`test`, `exec`).' },
  Date: { chip: 'class', kind: 'class', origin: 'ES Standard Library', sig: 'class Date', doc: 'Represents a single moment in time in UTC milliseconds since Unix epoch (1970-01-01T00:00:00Z).' },
  Uint8Array: { chip: 'class', kind: 'class', origin: 'ES TypedArray', sig: 'class Uint8Array', doc: 'Typed array of 8-bit unsigned integers (`0..255`) backed by an `ArrayBuffer`.' },
  URL: { chip: 'class', kind: 'class', origin: 'WHATWG URL API', sig: 'class URL(url: string, base?: string)', doc: 'Parses, validates, and manipulates URLs (`protocol`, `hostname`, `pathname`, `searchParams`).' },
  AbortController: { chip: 'class', kind: 'class', origin: 'Web / Node API', sig: 'class AbortController', doc: 'Signals cancellation to `fetch`, timers, and async operations via its `.signal` (`AbortSignal`).' },
  fetch: { chip: 'fn', kind: 'function', origin: 'Web / Node API', sig: 'function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>', doc: 'Performs an asynchronous HTTP/HTTPS request and resolves with a `Response` object.' },
  setTimeout: { chip: 'fn', kind: 'function', origin: 'Web / Node Timer', sig: 'function setTimeout(handler: () => void, ms?: number): number', doc: 'Schedules a callback to execute once after at least `ms` milliseconds.' },
  structuredClone: { chip: 'fn', kind: 'function', origin: 'Web / Node Global', sig: 'function structuredClone<T>(value: T): T', doc: 'Creates a deep clone of a value supporting Maps, Sets, Dates, RegExps, TypedArrays, and cyclic references.' },
  string: { chip: 'type', kind: 'type', origin: 'TypeScript Primitive', sig: 'primitive string', doc: 'UTF-16 immutable text string primitive type.' },
  number: { chip: 'type', kind: 'type', origin: 'TypeScript Primitive', sig: 'primitive number', doc: 'IEEE 754 double-precision 64-bit floating-point number primitive.' },
  boolean: { chip: 'type', kind: 'type', origin: 'TypeScript Primitive', sig: 'primitive boolean', doc: 'Logical truth primitive (`true` or `false`).' },
  bigint: { chip: 'type', kind: 'type', origin: 'TypeScript Primitive', sig: 'primitive bigint', doc: 'Arbitrary-precision signed integer primitive (`123n`).' }
}

const RUST_STDLIB: Record<string, StdlibEntry> = {
  Option: { chip: 'enum', kind: 'enum', origin: 'std::option', sig: 'pub enum Option<T> { None, Some(T) }', doc: 'Represents an optional value: every `Option` is either `Some(T)` containing a value or `None`.', example: 'let name = opt.unwrap_or("guest");' },
  Result: { chip: 'enum', kind: 'enum', origin: 'std::result', sig: 'pub enum Result<T, E> { Ok(T), Err(E) }', doc: 'Type used for returning and propagating recoverable errors (`?` operator).' },
  Vec: { chip: 'struct', kind: 'struct', origin: 'std::vec', sig: 'pub struct Vec<T>', doc: 'Contiguous, heap-allocated growable array type with O(1) indexed access and amortized O(1) push.' },
  String: { chip: 'struct', kind: 'struct', origin: 'std::string', sig: 'pub struct String', doc: 'Owned, heap-allocated, growable UTF-8 encoded string.' },
  str: { chip: 'type', kind: 'type', origin: 'Rust Primitive', sig: 'primitive str (usually borrowed as &str)', doc: 'Dynamically sized UTF-8 string slice primitive.' },
  Box: { chip: 'struct', kind: 'struct', origin: 'std::boxed', sig: 'pub struct Box<T: ?Sized>', doc: 'Smart pointer for single-ownership heap allocation (also used for recursive types and `Box<dyn Trait>`).' },
  Arc: { chip: 'struct', kind: 'struct', origin: 'std::sync', sig: 'pub struct Arc<T: ?Sized>', doc: 'Thread-safe atomically reference-counted smart pointer for shared ownership across threads.' },
  Rc: { chip: 'struct', kind: 'struct', origin: 'std::rc', sig: 'pub struct Rc<T: ?Sized>', doc: 'Single-threaded reference-counted smart pointer for shared ownership.' },
  Mutex: { chip: 'struct', kind: 'struct', origin: 'std::sync', sig: 'pub struct Mutex<T: ?Sized>', doc: 'Mutual exclusion primitive protecting shared data across threads (call `.lock()` to obtain a guard).' },
  RwLock: { chip: 'struct', kind: 'struct', origin: 'std::sync', sig: 'pub struct RwLock<T: ?Sized>', doc: 'Reader-writer lock allowing multiple concurrent readers or one exclusive writer.' },
  RefCell: { chip: 'struct', kind: 'struct', origin: 'std::cell', sig: 'pub struct RefCell<T: ?Sized>', doc: 'Mutable memory container with dynamically checked borrow rules at runtime (single-threaded).' },
  HashMap: { chip: 'struct', kind: 'struct', origin: 'std::collections', sig: 'pub struct HashMap<K, V, S = RandomState>', doc: 'Hash table mapping keys `K: Eq + Hash` to values `V` with O(1) average lookup.' },
  HashSet: { chip: 'struct', kind: 'struct', origin: 'std::collections', sig: 'pub struct HashSet<T, S = RandomState>', doc: 'Hash set storing unique values of type `T: Eq + Hash`.' },
  BTreeMap: { chip: 'struct', kind: 'struct', origin: 'std::collections', sig: 'pub struct BTreeMap<K, V>', doc: 'Sorted map implemented as a B-Tree (`K: Ord`) supporting range queries.' },
  Path: { chip: 'struct', kind: 'struct', origin: 'std::path', sig: 'pub struct Path', doc: 'Borrowed filesystem path slice (analogous to `&str` for `PathBuf`).' },
  PathBuf: { chip: 'struct', kind: 'struct', origin: 'std::path', sig: 'pub struct PathBuf', doc: 'Owned, mutable filesystem path buffer (analogous to `String` for `Path`).' },
  Cow: { chip: 'enum', kind: 'enum', origin: 'std::borrow', sig: 'pub enum Cow<\'a, B: ?Sized + ToOwned> { Borrowed(&\'a B), Owned(B::Owned) }', doc: 'Clone-on-write smart pointer that avoids allocation when data is only read.' },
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
  str: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class str(object="")', doc: 'Immutable Unicode text sequence supporting slicing, f-strings, `.split()`, `.join()`, and `.strip()`.' },
  int: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class int(x=0, base=10)', doc: 'Arbitrary-precision signed integer type.' },
  float: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class float(x=0.0)', doc: 'Double-precision IEEE 754 floating-point number.' },
  bool: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class bool(x=False)', doc: 'Boolean type (`True` or `False`), subclass of `int`.' },
  list: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class list[T](iterable=())', doc: 'Mutable ordered sequence supporting indexing, slicing, `.append()`, `.extend()`, and comprehensions.' },
  dict: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class dict[K, V](mapping)', doc: 'Insertion-ordered mutable hash map (`d.get(k, default)`, `d.items()`, `d.keys()`).' },
  tuple: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class tuple[T, ...](iterable=())', doc: 'Immutable, hashable (when elements are hashable) ordered sequence.' },
  set: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class set[T](iterable=())', doc: 'Mutable unordered collection of unique hashable elements supporting union `|`, intersection `&`, difference `-`.' },
  bytes: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class bytes(source)', doc: 'Immutable sequence of 8-bit integers (`0..255`).' },
  Path: { chip: 'class', kind: 'class', origin: 'pathlib', sig: 'class pathlib.Path(*pathsegments)', doc: 'Object-oriented filesystem path supporting `/` joining, `.read_text()`, `.exists()`, and `.glob()`.', example: 'p = Path(__file__).parent / "config.toml"' },
  asyncio: { chip: 'module', kind: 'namespace', origin: 'Python Stdlib', sig: 'module asyncio', doc: 'Asynchronous I/O framework providing event loops, `asyncio.run()`, `asyncio.gather()`, and `TaskGroup`.' },
  os: { chip: 'module', kind: 'namespace', origin: 'Python Stdlib', sig: 'module os', doc: 'Operating system interface (`os.environ`, `os.getcwd()`, `os.makedirs()`, `os.path`).' },
  sys: { chip: 'module', kind: 'namespace', origin: 'Python Stdlib', sig: 'module sys', doc: 'Python runtime parameters and streams (`sys.argv`, `sys.exit()`, `sys.stdin/stdout/stderr`, `sys.platform`).' },
  json: { chip: 'module', kind: 'namespace', origin: 'Python Stdlib', sig: 'module json', doc: 'JSON encoder and decoder (`json.loads`, `json.dumps`, `json.load`, `json.dump`).' },
  re: { chip: 'module', kind: 'namespace', origin: 'Python Stdlib', sig: 'module re', doc: 'Regular expression matching operations (`re.search`, `re.match`, `re.findall`, `re.sub`, `re.compile`).' },
  Optional: { chip: 'type', kind: 'type', origin: 'typing', sig: 'Optional[T]  # equivalent to T | None', doc: 'Type annotation indicating a value of type `T` or `None`.' },
  Any: { chip: 'type', kind: 'type', origin: 'typing', sig: 'typing.Any', doc: 'Special dynamic type compatible with every type in static type checkers.' },
  Callable: { chip: 'type', kind: 'type', origin: 'collections.abc / typing', sig: 'Callable[[Arg1, ...], ReturnType]', doc: 'Type annotation for functions and callable objects.' },
  print: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def print(*values, sep=" ", end="\\n", file=sys.stdout, flush=False) -> None', doc: 'Prints objects to the text stream `file` (defaults to stdout).' },
  input: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def input(prompt="") -> str', doc: 'Reads a line from stdin, strips the trailing newline, and returns it as a string.' },
  len: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def len(obj: Sized) -> int', doc: 'Returns the number of items in a container or sequence.' },
  range: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class range(start, stop[, step])', doc: 'Immutable, memory-efficient arithmetic integer sequence commonly used in `for` loops.' },
  enumerate: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def enumerate(iterable, start=0) -> Iterator[tuple[int, T]]', doc: 'Yields `(index, item)` pairs while iterating over `iterable`.' },
  zip: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def zip(*iterables, strict=False)', doc: 'Aggregates elements from multiple iterables into parallel tuples (pass `strict=True` to catch length mismatches).' },
  isinstance: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def isinstance(obj, class_or_tuple) -> bool', doc: 'Returns `True` if `obj` is an instance of the specified class or any subclass/type in the union.' },
  open: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def open(file, mode="r", encoding=None)', doc: 'Opens a file and returns a file object. Always use inside a `with` statement so the file closes cleanly.' },
  sorted: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def sorted(iterable, *, key=None, reverse=False) -> list[T]', doc: 'Returns a new sorted list from the items in `iterable` (Timsort, stable).' },
  any: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def any(iterable) -> bool', doc: 'Returns `True` if any element of `iterable` is truthy (short-circuits).' },
  all: { chip: 'fn', kind: 'function', origin: 'Python Built-in', sig: 'def all(iterable) -> bool', doc: 'Returns `True` if all elements of `iterable` are truthy (or `iterable` is empty).' },
  Exception: { chip: 'class', kind: 'class', origin: 'Python Built-in', sig: 'class Exception(BaseException)', doc: 'Base class for all standard non-system-exiting runtime exceptions.' }
}

const GO_STDLIB: Record<string, StdlibEntry> = {
  error: { chip: 'interface', kind: 'interface', origin: 'Go Built-in', sig: 'type error interface { Error() string }', doc: 'Built-in interface representing an error condition (`nil` indicates success).' },
  make: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func make(t Type, size ...IntegerType) Type', doc: 'Allocates and initializes a slice, map, or channel (not a pointer).' },
  append: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func append(slice []T, elems ...T) []T', doc: 'Appends elements to the end of a slice, reallocating if capacity is exceeded.' },
  len: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func len(v Type) int', doc: 'Returns the length of a slice, array, string (bytes), map, or buffered channel.' },
  cap: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func cap(v Type) int', doc: 'Returns the capacity of a slice, array, or channel.' },
  delete: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func delete(m map[K]V, key K)', doc: 'Deletes the entry with key `key` from map `m` (safe no-op if missing or `m == nil`).' },
  close: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func close(c chan<- T)', doc: 'Closes a channel, signaling receivers that no more values will be sent.' },
  panic: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func panic(v any)', doc: 'Stops normal execution of the current goroutine and runs deferred functions.' },
  recover: { chip: 'fn', kind: 'function', origin: 'Go Built-in', sig: 'func recover() any', doc: 'Regains control of a panicking goroutine when called directly inside a `defer` function.' },
  context: { chip: 'package', kind: 'namespace', origin: 'Go Stdlib', sig: 'package context', doc: 'Carries deadlines, cancellation signals, and request-scoped values across API boundaries and goroutines.' },
  fmt: { chip: 'package', kind: 'namespace', origin: 'Go Stdlib', sig: 'package fmt', doc: 'Formatted I/O (`fmt.Println`, `fmt.Sprintf`, `fmt.Errorf` with `%w` error wrapping).' },
  sync: { chip: 'package', kind: 'namespace', origin: 'Go Stdlib', sig: 'package sync', doc: 'Synchronization primitives (`sync.Mutex`, `sync.RWMutex`, `sync.WaitGroup`, `sync.Once`).' }
}

const CSS_STDLIB: Record<string, StdlibEntry> = {
  var: { chip: 'fn', kind: 'function', origin: 'CSS Values', sig: 'var(--custom-property[, fallback])', doc: 'Substitutes the value of a CSS custom property, optionally falling back to a default if unset.' },
  calc: { chip: 'fn', kind: 'function', origin: 'CSS Math', sig: 'calc(expression)', doc: 'Performs mathematical calculations (`+`, `-`, `*`, `/`) mixing CSS units like `100% - 24px`.' },
  clamp: { chip: 'fn', kind: 'function', origin: 'CSS Math', sig: 'clamp(min, preferred, max)', doc: 'Clamps a fluid value between a minimum and maximum bound.' },
  'color-mix': { chip: 'fn', kind: 'function', origin: 'CSS Color 5', sig: 'color-mix(in <colorspace>, <color1> [<p1>], <color2> [<p2>])', doc: 'Blends two colors in the specified color space (e.g. `in srgb`, `in oklch`).' },
  minmax: { chip: 'fn', kind: 'function', origin: 'CSS Grid', sig: 'minmax(min, max)', doc: 'Defines a Grid track size range greater than or equal to `min` and less than or equal to `max`.' },
  repeat: { chip: 'fn', kind: 'function', origin: 'CSS Grid', sig: 'repeat(count | auto-fill | auto-fit, track-list)', doc: 'Repeats a CSS Grid track pattern.' }
}

// ── 7. Decorators, Attributes & Rust Macros ──────────────────────────────────

const DECORATORS_AND_MACROS: Record<string, StdlibEntry> = {
  // Python decorators
  '@dataclass': { chip: 'decorator', kind: 'decorator', origin: 'dataclasses', sig: '@dataclass(*, init=True, repr=True, eq=True, frozen=False, slots=False)', doc: 'Automatically generates `__init__`, `__repr__`, `__eq__`, and optional ordering/immutability methods from class type annotations.' },
  '@property': { chip: 'decorator', kind: 'decorator', origin: 'Python Built-in', sig: '@property', doc: 'Turns a method into a read-only managed attribute (pair with `@name.setter` for writes).' },
  '@staticmethod': { chip: 'decorator', kind: 'decorator', origin: 'Python Built-in', sig: '@staticmethod', doc: 'Defines a method inside a class that receives neither `self` nor `cls`.' },
  '@classmethod': { chip: 'decorator', kind: 'decorator', origin: 'Python Built-in', sig: '@classmethod', doc: 'Defines a method that receives the class `cls` as its first argument (commonly used for alternate constructors).' },
  '@abstractmethod': { chip: 'decorator', kind: 'decorator', origin: 'abc', sig: '@abc.abstractmethod', doc: 'Marks a method on an `ABC` base class as abstract; concrete subclasses must implement it.' },
  '@lru_cache': { chip: 'decorator', kind: 'decorator', origin: 'functools', sig: '@functools.lru_cache(maxsize=128, typed=False)', doc: 'Memoizes function return values in a Least-Recently-Used cache keyed by arguments.' },
  '@cache': { chip: 'decorator', kind: 'decorator', origin: 'functools', sig: '@functools.cache', doc: 'Lightweight unbounded memoization cache (equivalent to `@lru_cache(maxsize=None)`, Python 3.9+).' },
  '@wraps': { chip: 'decorator', kind: 'decorator', origin: 'functools', sig: '@functools.wraps(wrapped)', doc: 'Copies `__name__`, `__doc__`, and metadata from the wrapped function onto a decorator wrapper.' },
  '@contextmanager': { chip: 'decorator', kind: 'decorator', origin: 'contextlib', sig: '@contextlib.contextmanager', doc: 'Converts a single-`yield` generator function into a `with`-statement context manager.' },
  '@override': { chip: 'decorator', kind: 'decorator', origin: 'typing (PEP 698)', sig: '@typing.override', doc: 'Signals to static type checkers that a method is intended to override a base-class method.' },
  '@final': { chip: 'decorator', kind: 'decorator', origin: 'typing', sig: '@typing.final', doc: 'Indicates a class should not be subclassed or a method should not be overridden.' },
  '@overload': { chip: 'decorator', kind: 'decorator', origin: 'typing', sig: '@typing.overload', doc: 'Declares an additional type-checking signature overload for a function implemented once below.' },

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
  'include_str!': { chip: 'macro', kind: 'macro', origin: 'core::include_str', sig: 'include_str!("path") -> &\'static str', doc: 'Embeds a UTF-8 file into the compiled binary at compile time as a `&\'static str`.' },
  'include_bytes!': { chip: 'macro', kind: 'macro', origin: 'core::include_bytes', sig: 'include_bytes!("path") -> &\'static [u8; N]', doc: 'Embeds a file into the compiled binary at compile time as a static byte array.' },
  'env!': { chip: 'macro', kind: 'macro', origin: 'core::env', sig: 'env!("VAR_NAME") -> &\'static str', doc: 'Inspects an environment variable at compile time (fails compilation if unset).' },
  'cfg!': { chip: 'macro', kind: 'macro', origin: 'core::cfg', sig: 'cfg!(predicate) -> bool', doc: 'Evaluates a compile-time configuration predicate to a boolean literal.' },
  'write!': { chip: 'macro', kind: 'macro', origin: 'core::write', sig: 'write!(dst, "format {}", args...) -> Result<(), Error>', doc: 'Writes formatted data into a buffer (`fmt::Write` or `io::Write`).' },
  'writeln!': { chip: 'macro', kind: 'macro', origin: 'core::writeln', sig: 'writeln!(dst, "format {}", args...) -> Result<(), Error>', doc: 'Writes formatted data with a trailing newline into a writer.' }
}

// ── Public Lookup Function ───────────────────────────────────────────────────

export function lookupBuiltinHover(
  langId: string,
  word: string,
  opts?: {
    tokenCategory?: string
    lineText?: string
    inCondition?: boolean
  }
): BuiltinHoverInfo | null {
  const raw = (word || '').trim()
  if (!raw) return null
  const fam = toLangFamily(langId)
  const lower = raw.toLowerCase()

  // 1. PowerShell
  if (fam === 'powershell') {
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
        deprecated: batCmd[3] ? 'Removed in Windows 11 24H2+; use PowerShell Get-CimInstance' : undefined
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

  // 4. Bash / Shell
  if (fam === 'shell') {
    // Dynamic `${var:-default}` / `${#var}` expansion decoder
    if (raw.startsWith('${') && raw.endsWith('}')) {
      const decoded = decodeShellExpansion(raw)
      if (decoded) return decoded
    }

    // Special params `$?`, `$@`, `$#`, `$$`, `$!`, `$IFS`, `$PIPESTATUS`, `$1`..`$9`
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

    // `[ ... ]` test flags (`-f`, `-d`, `-z`, `-n`, `-eq`, ...)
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

    // Shell builtins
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
  }

  // 5. Decorators / Rust Attributes / Rust Macros
  const decDirect = DECORATORS_AND_MACROS[raw] ?? DECORATORS_AND_MACROS[raw.replace(/^#!/, '#')]
  if (decDirect) {
    return makeDef({
      name: raw,
      kindChip: decDirect.chip,
      symbolKind: decDirect.kind,
      originLabel: decDirect.origin,
      signature: decDirect.sig,
      docSummary: decDirect.doc,
      exampleCode: decDirect.example
    })
  }

  // 6. Per-language Built-in Types, Utility Types & Core Stdlib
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
              : null

  if (stdMap && stdMap[raw]) {
    const s = stdMap[raw]
    return makeDef({
      name: raw,
      kindChip: s.chip,
      symbolKind: s.kind,
      originLabel: s.origin,
      signature: s.sig,
      docSummary: s.doc,
      exampleCode: s.example
    })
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

  const commonKw = COMMON_KEYWORDS[raw] ?? (fam === 'vbscript' || fam === 'powershell' || fam === 'sql' ? COMMON_KEYWORDS[lower] : undefined)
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
