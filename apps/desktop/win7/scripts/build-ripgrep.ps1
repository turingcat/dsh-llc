<# Compile ripgrep 15.0.0 with the Windows 7 target and static CRT for `x64` or `ia32`. #>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateSet('x64', 'ia32')][string]$Arch,
    [Parameter(Mandatory = $true)][string]$OutPath,
    [Parameter(Mandatory = $true)][string]$CacheDir
)
$ErrorActionPreference = 'Stop'

$win7Root = Split-Path $PSScriptRoot -Parent
$lock = Get-Content -LiteralPath (Join-Path $win7Root 'sources.lock.json') -Raw | ConvertFrom-Json
$outFull = [IO.Path]::GetFullPath($OutPath)
$cacheFull = [IO.Path]::GetFullPath($CacheDir)
New-Item -ItemType Directory -Force (Split-Path $outFull -Parent) | Out-Null
New-Item -ItemType Directory -Force $cacheFull | Out-Null

$repoDir = Join-Path $cacheFull "ripgrep-$($lock.ripgrep.revision)"
$cargoToml = Join-Path $repoDir 'Cargo.toml'
if (-not (Test-Path -LiteralPath $cargoToml -PathType Leaf)) {
    if (Test-Path -LiteralPath $repoDir) {
        Remove-Item -LiteralPath $repoDir -Recurse -Force
    }
    & git clone --filter=blob:none --no-checkout $lock.ripgrep.url $repoDir
    if ($LASTEXITCODE -ne 0) { throw 'git clone failed for ripgrep.' }
}
$fetchRef = if ($lock.ripgrep.ref) { "refs/tags/$($lock.ripgrep.ref)" } else { $lock.ripgrep.revision }
& git -C $repoDir fetch --depth 1 origin $fetchRef
if ($LASTEXITCODE -ne 0) { throw "git fetch failed for ripgrep ref $fetchRef." }
& git -C $repoDir checkout --force --detach $lock.ripgrep.revision
if ($LASTEXITCODE -ne 0) { throw "git checkout failed for ripgrep revision $($lock.ripgrep.revision)." }
$head = (& git -C $repoDir rev-parse HEAD).Trim()
if ($head -ne $lock.ripgrep.revision) {
    throw "ripgrep checkout mismatch: expected $($lock.ripgrep.revision), got $head"
}

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) {
    throw 'Win7 ripgrep compilation requires Visual Studio C++ Build Tools (vswhere.exe).'
}
$visualStudio = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $visualStudio) {
    throw 'Visual Studio C++ Build Tools are missing.'
}
$vcvars = Join-Path $visualStudio $(if ($Arch -eq 'ia32') { 'VC/Auxiliary/Build/vcvars32.bat' } else { 'VC/Auxiliary/Build/vcvars64.bat' })
if (-not (Test-Path -LiteralPath $vcvars)) {
    throw "Missing Visual Studio vcvars script at $vcvars"
}

$rustTarget = if ($Arch -eq 'ia32') { 'i686-win7-windows-msvc' } else { 'x86_64-win7-windows-msvc' }
$targetDir = Join-Path $cacheFull "ripgrep-target-$Arch"
$script = Join-Path $cacheFull "build-ripgrep-$Arch-$([Guid]::NewGuid().ToString('N')).cmd"
try {
    [IO.File]::WriteAllLines($script, @(
        '@echo off',
        ('call "{0}" >nul' -f $vcvars),
        'if errorlevel 1 exit /b %errorlevel%',
        ('set "CARGO_TARGET_DIR={0}"' -f $targetDir),
        'set "RUSTFLAGS=-C target-feature=+crt-static"',
        'set "RUSTC_BOOTSTRAP=1"',
        ('pushd "{0}" || exit /b 1' -f $repoDir),
        ('cargo +{0} build --locked --profile release-lto -Z build-std=std,panic_abort --target {1} --features pcre2' -f $lock.rustToolchain, $rustTarget),
        'set "RC=%ERRORLEVEL%"',
        'popd',
        'exit /b %RC%'
    ), [Text.Encoding]::Default)
    & $env:ComSpec /d /c $script
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to build ripgrep for $rustTarget."
    }
    $builtExe = Join-Path $targetDir "$rustTarget/release-lto/rg.exe"
    if (-not (Test-Path -LiteralPath $builtExe -PathType Leaf)) {
        throw "Expected ripgrep executable not found at $builtExe"
    }
    Copy-Item -LiteralPath $builtExe -Destination $outFull -Force
} finally {
    Remove-Item -LiteralPath $script -Force -ErrorAction SilentlyContinue
}
