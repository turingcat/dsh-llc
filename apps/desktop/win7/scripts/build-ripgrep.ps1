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

$rustTarget = if ($Arch -eq 'ia32') { 'i686-win7-windows-msvc' } else { 'x86_64-win7-windows-msvc' }
$targetDir = Join-Path $cacheFull "ripgrep-target-$Arch"
$prevTargetDir = $env:CARGO_TARGET_DIR
$prevRustFlags = $env:RUSTFLAGS
$prevBootstrap = $env:RUSTC_BOOTSTRAP

Push-Location $repoDir
try {
    # Cargo resolves host (x86_64 build.rs) and target (i686/x86_64) MSVC toolchains independently;
    # avoid sourcing vcvars32.bat so host build scripts do not hit LNK1112 on 32-bit targets.
    $env:CARGO_TARGET_DIR = $targetDir
    $env:RUSTFLAGS = '-C target-feature=+crt-static'
    $env:RUSTC_BOOTSTRAP = '1'
    & cargo "+$($lock.rustToolchain)" build --locked --profile release-lto -Z build-std=std,panic_abort --target $rustTarget --features pcre2
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to build ripgrep for $rustTarget."
    }
    $builtExe = Join-Path $targetDir "$rustTarget/release-lto/rg.exe"
    if (-not (Test-Path -LiteralPath $builtExe -PathType Leaf)) {
        throw "Expected ripgrep executable not found at $builtExe"
    }
    Copy-Item -LiteralPath $builtExe -Destination $outFull -Force
} finally {
    Pop-Location
    if ($null -eq $prevTargetDir) { Remove-Item Env:CARGO_TARGET_DIR -ErrorAction SilentlyContinue } else { $env:CARGO_TARGET_DIR = $prevTargetDir }
    if ($null -eq $prevRustFlags) { Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue } else { $env:RUSTFLAGS = $prevRustFlags }
    if ($null -eq $prevBootstrap) { Remove-Item Env:RUSTC_BOOTSTRAP -ErrorAction SilentlyContinue } else { $env:RUSTC_BOOTSTRAP = $prevBootstrap }
}
