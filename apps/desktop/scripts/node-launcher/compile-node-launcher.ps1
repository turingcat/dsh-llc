<# Compile the Win7-compatible static PE node.exe launcher that forwards to Electron in Node mode. #>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateSet('ia32', 'x64')][string]$Arch,
    [Parameter(Mandatory = $true)][string]$OutputPath
)
$ErrorActionPreference = 'Stop'

$source = Join-Path $PSScriptRoot 'node-launcher.c'
$output = [IO.Path]::GetFullPath($OutputPath)
$outputDir = [IO.Path]::GetDirectoryName($output)
New-Item -ItemType Directory -Force $outputDir | Out-Null

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) {
    throw 'Desktop Windows Node launcher compilation requires Visual Studio C++ Build Tools and a Windows SDK.'
}
$visualStudio = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $visualStudio) {
    throw 'Visual Studio C++ Build Tools are missing.'
}
$vcvars = Join-Path $visualStudio $(if ($Arch -eq 'ia32') { 'VC/Auxiliary/Build/vcvars32.bat' } else { 'VC/Auxiliary/Build/vcvars64.bat' })
if (-not (Test-Path -LiteralPath $vcvars)) {
    throw "Missing Visual Studio vcvars script at $vcvars"
}

$workDir = Join-Path ([IO.Path]::GetTempPath()) ("dsh-node-launcher-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $workDir | Out-Null
try {
    $obj = Join-Path $workDir 'node-launcher.obj'
    $script = Join-Path $workDir 'compile.cmd'
    $lines = @(
        '@echo off',
        ('call "{0}" >nul' -f $vcvars),
        'if errorlevel 1 exit /b %errorlevel%',
        ('cl /nologo /MT /O1 /W4 /WX /D_WIN32_WINNT=0x0601 /Fo:"{0}" /Fe:"{1}" "{2}" /link /SUBSYSTEM:CONSOLE,6.01 kernel32.lib' -f $obj, $output, $source)
    )
    [IO.File]::WriteAllLines($script, $lines, [Text.Encoding]::Default)
    & $env:ComSpec /d /c $script
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to compile Windows $Arch Node launcher."
    }
} finally {
    Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
}
