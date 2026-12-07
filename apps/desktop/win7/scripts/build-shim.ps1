<# Compile a Win7 compatibility shim DLL (`dshw7`, `dshlo`, `dsho`, `dshkf`, or `dshpc`) for `x64` or `ia32`. #>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateSet('dshw7', 'dshlo', 'dsho', 'dshkf', 'dshpc')][string]$Name,
    [Parameter(Mandatory = $true)][ValidateSet('x64', 'ia32')][string]$Arch,
    [Parameter(Mandatory = $true)][string]$Def,
    [Parameter(Mandatory = $true)][string]$OutDir
)
$ErrorActionPreference = 'Stop'

$win7Root = Split-Path $PSScriptRoot -Parent
$sourceName = if ($Name -in @('dshkf', 'dshpc')) { 'dshw7' } else { $Name }
$source = Join-Path (Join-Path $win7Root 'shim') "$sourceName.c"
$defFull = [IO.Path]::GetFullPath($Def)
$outFull = [IO.Path]::GetFullPath($OutDir)
if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Win7 shim source missing: $source" }
if (-not (Test-Path -LiteralPath $defFull -PathType Leaf)) { throw "Win7 shim def missing: $defFull" }
New-Item -ItemType Directory -Force $outFull | Out-Null

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) {
    throw 'Win7 shim compilation requires Visual Studio C++ Build Tools (vswhere.exe).'
}
$visualStudio = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $visualStudio) {
    throw 'Visual Studio C++ Build Tools are missing.'
}
$vcvars = Join-Path $visualStudio $(if ($Arch -eq 'ia32') { 'VC/Auxiliary/Build/vcvars32.bat' } else { 'VC/Auxiliary/Build/vcvars64.bat' })
if (-not (Test-Path -LiteralPath $vcvars)) {
    throw "Missing Visual Studio vcvars script at $vcvars"
}

$workDir = Join-Path ([IO.Path]::GetTempPath()) ("dsh-win7-shim-$Name-$Arch-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $workDir | Out-Null
try {
    $obj = Join-Path $workDir "$Name.obj"
    $compileCmd = Join-Path $workDir 'compile.cmd'
    $symOut = Join-Path $workDir 'symbols.txt'
    $cmdEncoding = [Text.UTF8Encoding]::new($false)
    [IO.File]::WriteAllLines($compileCmd, @(
        '@echo off',
        ('call "{0}" >nul' -f $vcvars),
        'if errorlevel 1 exit /b %errorlevel%',
        ('cl /nologo /O2 /W4 /MT /c /Fo:"{0}" "{1}"' -f $obj, $source),
        'if errorlevel 1 exit /b %errorlevel%',
        ('dumpbin /nologo /symbols "{0}" > "{1}"' -f $obj, $symOut)
    ), $cmdEncoding)
    & $env:ComSpec /d /c $compileCmd
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to compile $sourceName.c ($Name) for $Arch."
    }

    $linkDef = Join-Path $workDir "$Name.link.def"
    $rawDef = [IO.File]::ReadAllLines($defFull)
    if ($Arch -eq 'ia32') {
        $decoratedMap = @{}
        foreach ($line in Get-Content -LiteralPath $symOut) {
            if ($line -match 'External\s+\|\s+(_(Dsh[A-Za-z0-9_]+)@\d+)\b') {
                $decoratedMap[$Matches[2]] = $Matches[1]
            }
        }
        $rewritten = New-Object 'System.Collections.Generic.List[string]'
        foreach ($line in $rawDef) {
            if ($line -match '^\s*([A-Za-z0-9_@.#?]+)\s*=\s*(Dsh[A-Za-z0-9_]+)\s*$') {
                $exportName = $Matches[1]
                $fn = $Matches[2]
                if (-not $decoratedMap.ContainsKey($fn)) {
                    throw "Win7 shim ($Arch): stdcall symbol for $fn not found in $obj"
                }
                $rewritten.Add("  $exportName = $($decoratedMap[$fn])")
            } else {
                $rewritten.Add($line)
            }
        }
        [IO.File]::WriteAllLines($linkDef, $rewritten, [Text.Encoding]::ASCII)
    } else {
        [IO.File]::WriteAllLines($linkDef, $rawDef, [Text.Encoding]::ASCII)
    }

    $dllOut = Join-Path $outFull "$Name.dll"
    $exportsOut = Join-Path $workDir 'exports.txt'
    $linkCmd = Join-Path $workDir 'link.cmd'
    [IO.File]::WriteAllLines($linkCmd, @(
        '@echo off',
        ('call "{0}" >nul' -f $vcvars),
        'if errorlevel 1 exit /b %errorlevel%',
        ('link /nologo /DLL /DEF:"{0}" /OUT:"{1}" /SUBSYSTEM:WINDOWS,6.01 "{2}" kernel32.lib user32.lib bcrypt.lib dxgi.lib' -f $linkDef, $dllOut, $obj),
        'if errorlevel 1 exit /b %errorlevel%',
        ('dumpbin /nologo /exports "{0}" > "{1}"' -f $dllOut, $exportsOut)
    ), $cmdEncoding)
    & $env:ComSpec /d /c $linkCmd
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to link $dllOut for $Arch."
    }

    # Verify every expected export name is present undecorated in the linked DLL export table.
    $expected = @()
    foreach ($line in $rawDef) {
        $trimmed = $line.Split(';')[0].Trim()
        if ($trimmed -match '^([A-Za-z0-9_]+)\s*=') {
            $expected += $Matches[1]
        }
    }
    $actual = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    foreach ($line in Get-Content -LiteralPath $exportsOut) {
        if ($line -match '^\s+\d+\s+[0-9A-F]+\s+(?:[0-9A-F]{8}\s+)?([A-Za-z0-9_]+)\b') {
            [void]$actual.Add($Matches[1])
        }
    }
    $missing = $expected | Where-Object { -not $actual.Contains($_) }
    if ($missing) {
        throw "Win7 shim ($Arch): linked $dllOut is missing exports: $($missing -join ', ')"
    }
} finally {
    Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
}
