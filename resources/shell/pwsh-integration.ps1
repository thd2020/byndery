# byndery shell integration for PowerShell (Windows PowerShell 5.1 and
# PowerShell 7). byndery starts PowerShell with -NoExit and dot-sources this
# file after the user's profile. Like the zsh and bash scripts beside it, it
# reports to the terminal with escape sequences:
#
#   OSC 133;A / B   prompt start and end, for the command marks
#   OSC 133;C / D   command start and its exit code
#   OSC 633;E       the command line, for the command memory
#   OSC 7           the working folder, for the file tree
#
# The user's own prompt is kept and wrapped.

if ($Global:__BynderyLoaded) { return }
$Global:__BynderyLoaded = $true
$Global:__BynderyRunning = $false
$Global:__BynderyEsc = [char]0x1b
$Global:__BynderyBel = [char]0x07

$__bynderyStyle = if ($env:BYNDERY_PROMPT_STYLE) { $env:BYNDERY_PROMPT_STYLE } else { 'auto' }
if ($__bynderyStyle -notin @('none', 'keep', 'off', '0')) {
    $__bynderyHasCustom = $function:prompt -and ($function:prompt.ToString() -match 'starship|oh-my-posh|Invoke-Starship')
    $__bynderyStarship = $null
    if ($__bynderyStyle -eq 'starship') {
        if ($env:BYNDERY_STARSHIP -and (Test-Path -LiteralPath $env:BYNDERY_STARSHIP -PathType Leaf)) {
            $__bynderyStarship = $env:BYNDERY_STARSHIP
        } else {
            $__cmd = Get-Command starship -ErrorAction SilentlyContinue
            if ($__cmd) { $__bynderyStarship = $__cmd.Source }
        }
    } elseif ($__bynderyStyle -eq 'auto' -and -not $__bynderyHasCustom) {
        if ($env:BYNDERY_STARSHIP -and (Test-Path -LiteralPath $env:BYNDERY_STARSHIP -PathType Leaf)) {
            $__bynderyStarship = $env:BYNDERY_STARSHIP
        }
    }
    if ($__bynderyStarship) {
        try {
            $__init = & $__bynderyStarship init powershell --print-full-init | Out-String
            if ($__init) { Invoke-Expression $__init }
        } catch {}
    }
}

$Global:__BynderyPrompt = $function:prompt

# Escaped the way VS Code's 633;E is: backslash doubled, ; and control characters as \xNN.
function Global:__BynderyEscape([string]$text) {
    $sb = New-Object System.Text.StringBuilder
    foreach ($c in $text.ToCharArray()) {
        if ($c -eq '\') { [void]$sb.Append('\\') }
        elseif ($c -eq ';') { [void]$sb.Append('\x3b') }
        elseif ([int]$c -lt 0x20) { [void]$sb.Append(('\x{0:x2}' -f [int]$c)) }
        else { [void]$sb.Append($c) }
    }
    $sb.ToString()
}

$Global:__BynderyBoundEditMode = $null
$Global:__BynderyClearLineBound = $false
$Global:__BynderySilentCdBound = $false

function Global:__BynderyBindKeys {
    if (-not (Get-Module -Name PSReadLine)) { return }
    $mode = 'Windows'
    try {
        $opt = Get-PSReadLineOption -ErrorAction SilentlyContinue
        if ($opt -and $opt.EditMode) { $mode = [string]$opt.EditMode }
    } catch {}
    if ($Global:__BynderyBoundEditMode -eq $mode) { return }
    $Global:__BynderyBoundEditMode = $mode

    $clearBlock = {
        $line = $null
        $cursor = $null
        [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cursor)
        if ($line -and $line.Length -gt 0) {
            [Microsoft.PowerShell.PSConsoleReadLine]::Replace(0, $line.Length, '')
        }
        try {
            $curOpt = Get-PSReadLineOption -ErrorAction SilentlyContinue
            if ($curOpt -and $curOpt.EditMode -eq 'Vi') {
                [Microsoft.PowerShell.PSConsoleReadLine]::ViInsertMode()
            }
        } catch {}
    }

    $silentCdBlock = {
        $f = $env:BYNDERY_CD_FILE
        if (-not $f -or -not (Test-Path -LiteralPath $f -PathType Leaf)) { return }
        try {
            $dir = [System.IO.File]::ReadAllText($f, [System.Text.Encoding]::UTF8).Trim()
            if (-not $dir -or -not (Test-Path -LiteralPath $dir -PathType Container)) { return }
            Set-Location -LiteralPath $dir -ErrorAction Stop
            $Global:__BynderyRunning = $false
            try {
                [Microsoft.PowerShell.PSConsoleReadLine]::InvokePrompt()
            } catch {
                # Older PSReadLine 2.0.0 on Windows PowerShell 5.1 can throw if the prompt
                # scrolled above the top of the buffer. Emit OSC 7 and redraw safely only
                # when the input line is empty so a half-typed command is never executed.
                $loc = $ExecutionContext.SessionState.Path.CurrentLocation
                if ($loc.Provider.Name -eq 'FileSystem') {
                    $p = $loc.ProviderPath -replace '\\', '/'
                    if (-not $p.StartsWith('/')) { $p = "/$p" }
                    [Console]::Write("$Global:__BynderyEsc]7;file://$env:COMPUTERNAME$p$Global:__BynderyBel")
                }
                $curLine = $null
                $curPos = $null
                [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$curLine, [ref]$curPos)
                if (-not $curLine) {
                    [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
                }
            }
        } catch {}
    }

    try {
        if ($mode -eq 'Vi') {
            Set-PSReadLineKeyHandler -Chord 'Ctrl+Shift+F12' -ViMode Insert -ScriptBlock $clearBlock -ErrorAction SilentlyContinue
            Set-PSReadLineKeyHandler -Chord 'Ctrl+Shift+F12' -ViMode Command -ScriptBlock $clearBlock -ErrorAction SilentlyContinue
        } else {
            Set-PSReadLineKeyHandler -Chord 'Ctrl+Shift+F12' -ScriptBlock $clearBlock -ErrorAction SilentlyContinue
        }
        $Global:__BynderyClearLineBound = $true
        if ($env:BYNDERY_CD_FILE) {
            try {
                if ($mode -eq 'Vi') {
                    Set-PSReadLineKeyHandler -Chord 'Ctrl+Shift+F11' -ViMode Insert -ScriptBlock $silentCdBlock -ErrorAction Stop
                    Set-PSReadLineKeyHandler -Chord 'Ctrl+Shift+F11' -ViMode Command -ScriptBlock $silentCdBlock -ErrorAction Stop
                } else {
                    Set-PSReadLineKeyHandler -Chord 'Ctrl+Shift+F11' -ScriptBlock $silentCdBlock -ErrorAction Stop
                }
                $Global:__BynderySilentCdBound = $true
            } catch {}
        }
    } catch {}
}

# Wrap PSConsoleHostReadLine rather than intercepting the Enter chord so Enter,
# NumpadEnter, Ctrl+M, and multiline constructs all emit OSC 633;E + 133;C once
# PSReadLine returns the finalized command string.
$__bynderyReadLineCmd = Get-Command -Name PSConsoleHostReadLine -ErrorAction SilentlyContinue
if ($__bynderyReadLineCmd -and $__bynderyReadLineCmd.ScriptBlock) {
    $Global:__BynderyOrigReadLine = $__bynderyReadLineCmd.ScriptBlock
    $Global:__BynderyReadLineHasStatusArg = $false
    $__bynderyPsrlType = 'Microsoft.PowerShell.PSConsoleReadLine' -as [type]
    if ($__bynderyPsrlType) {
        foreach ($__m in $__bynderyPsrlType.GetMethods()) {
            if ($__m.Name -eq 'ReadLine') {
                $__ps = $__m.GetParameters()
                if ($__ps.Length -eq 3 -and $__ps[2].ParameterType.FullName -like '*Boolean*') {
                    $Global:__BynderyReadLineHasStatusArg = $true
                    break
                }
            }
        }
    }
    function Global:PSConsoleHostReadLine {
        $lastOk = $?
        Microsoft.PowerShell.Core\Set-StrictMode -Off
        $line = if ($Global:__BynderyReadLineHasStatusArg) {
            [Microsoft.PowerShell.PSConsoleReadLine]::ReadLine($host.Runspace, $ExecutionContext, $lastOk)
        } else {
            & $Global:__BynderyOrigReadLine
        }
        if ($line -and $line.Trim().Length -gt 0) {
            $Global:__BynderyRunning = $true
            $e = $Global:__BynderyEsc
            $b = $Global:__BynderyBel
            [Console]::Write("$e]633;E;$(__BynderyEscape $line)$b$e]133;C$b")
        }
        $line
    }
}

function Global:prompt {
    $ok = $global:?
    Microsoft.PowerShell.Core\Set-StrictMode -Off
    $code = $global:LASTEXITCODE
    $e = $Global:__BynderyEsc
    $b = $Global:__BynderyBel
    $pre = ''
    if ($Global:__BynderyRunning) {
        $status = if ($ok) { 0 } elseif ($code) { $code } else { 1 }
        $pre += "$e]133;D;$status$b"
        $Global:__BynderyRunning = $false
    }
    $loc = $ExecutionContext.SessionState.Path.CurrentLocation
    if ($loc.Provider.Name -eq 'FileSystem') {
        $path = $loc.ProviderPath -replace '\\', '/'
        if (-not $path.StartsWith('/')) { $path = "/$path" }
        $pre += "$e]7;file://$env:COMPUTERNAME$path$b"
    }
    $pre += "$e]133;A$b"
    # Emit 133;D, OSC 7, and 133;A BEFORE invoking the user's prompt so prompts
    # that print directly via Write-Host (e.g. Conda `(base)`) never leak into
    # the preceding command's captured output.
    [Console]::Write($pre)
    $inner = if ($Global:__BynderyPrompt) { & $Global:__BynderyPrompt } else { "PS $($loc.Path)> " }
    __BynderyBindKeys
    $post = ''
    if ($Global:__BynderyClearLineBound) {
        $post += "$e]633;P;ClearLine=1$b"
    }
    if ($Global:__BynderySilentCdBound) {
        $post += "$e]633;P;SilentCd=1$b"
    }
    if ($null -ne $code) {
        $global:LASTEXITCODE = $code
    }
    "$inner$post$e]133;B$b"
}

# Bind Ctrl+Shift+F12 clear-line and Ctrl+Shift+F11 silent-cd handlers on initial load.
__BynderyBindKeys
if ($Global:__BynderyClearLineBound) {
    [Console]::Write("$Global:__BynderyEsc]633;P;ClearLine=1$Global:__BynderyBel")
}
if ($Global:__BynderySilentCdBound) {
    [Console]::Write("$Global:__BynderyEsc]633;P;SilentCd=1$Global:__BynderyBel")
}
