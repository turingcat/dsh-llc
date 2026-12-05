# Checks every PE file under -Root against Windows 7 SP1 plus KB2533623, optional update dumps, and app-local UCRT.
param(
  [Parameter(Mandatory)] [string] $Root,
  [string] $Wim = (Join-Path (Split-Path $PSScriptRoot) 'out\win7-sp1-rtm\install.wim'),
  [string] $RtmDir = (Join-Path (Split-Path $PSScriptRoot) 'out\win7-sp1-rtm\sys32'),
  [string[]] $Updates = @(Join-Path (Split-Path $PSScriptRoot) 'out\win7-sp1-rtm\updates\KB4474419')
)
$ErrorActionPreference = 'Stop'
$sevenZip = 'C:\Program Files\7-Zip\7z.exe'
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) { throw 'Visual Studio C++ Build Tools (vswhere.exe) are required to locate dumpbin.exe.' }
$visualStudio = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $visualStudio) { throw 'Visual Studio C++ Build Tools are missing.' }
$dumpbin = Get-ChildItem (Join-Path $visualStudio 'VC/Tools/MSVC') -Recurse -Filter dumpbin.exe |
  Where-Object { $_.FullName -match 'Hostx64\\x64' } | Select-Object -First 1 -ExpandProperty FullName
if (-not $dumpbin) { throw 'dumpbin.exe not found under Visual Studio MSVC tools.' }
New-Item -ItemType Directory -Force $RtmDir | Out-Null

$exports = @{}
$absent = @{}
function Get-Exports([string] $dll, [string] $system) {
  $key = "$system\$dll"
  if ($exports.ContainsKey($key) -or $absent.ContainsKey($key)) { return $exports[$key] }
  $directory = if ($system -eq 'System32') { $RtmDir } else { "$RtmDir-$system" }
  New-Item -ItemType Directory -Force $directory | Out-Null
  $file = Join-Path $directory $dll
  foreach ($update in $Updates) {
    $updated = Join-Path (Join-Path $update $system) $dll
    if (Test-Path -LiteralPath $updated) { $file = $updated }
  }
  if (-not (Test-Path -LiteralPath $file)) { & $sevenZip e -y "-o$directory" $Wim "4\Windows\$system\$dll" 2>&1 | Out-Null }
  if (-not (Test-Path -LiteralPath $file)) {
    $arch = if ($system -eq 'System32') { 'amd64' } else { 'x86' }
    & $sevenZip e -y -r "-o$directory" $Wim "4\Windows\winsxs\$($arch)_microsoft.windows.*\$dll" 2>&1 | Out-Null
  }
  if (-not (Test-Path -LiteralPath $file)) { $absent[$key] = $true; return $null }
  $set = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
  $table = $false
  foreach ($line in & $dumpbin /nologo /exports $file) {
    if ($line -match '^\s+ordinal\s+hint') { $table = $true; continue }
    if ($table -and $line -match '^\s+Summary') { break }
    if ($table -and $line -match '^\s+\d+\s+[0-9A-F]+\s+(?:[0-9A-F]{8}\s+)?(\S+)') { [void]$set.Add($Matches[1]) }
  }
  if ($dll -eq 'kernel32.dll') { 'SetDefaultDllDirectories', 'AddDllDirectory', 'RemoveDllDirectory' | ForEach-Object { [void]$set.Add($_) } }
  $exports[$key] = $set
  return $set
}

$skip = '^(api-ms-win-crt-.*|ucrtbase|vcruntime140(_1)?|msvcp140(_\w+)?|concrt140|vcomp140|python3\d*|python\d+)\.dll$'
$files = Get-ChildItem -LiteralPath $Root -Recurse -File -Include *.exe, *.dll, *.node, *.pyd |
  Where-Object { $head = [IO.File]::ReadAllBytes($_.FullName)[0..1]; $head[0] -eq 0x4D -and $head[1] -eq 0x5A }
$shipped = New-Object 'System.Collections.Generic.HashSet[string]'
Get-ChildItem -LiteralPath $Root -File -Filter *.dll | ForEach-Object { [void]$shipped.Add($_.Name.ToLower()) }
Get-ChildItem -LiteralPath $Root -Recurse -Directory -Filter *.libs | Get-ChildItem -File -Filter *.dll | ForEach-Object { [void]$shipped.Add($_.Name.ToLower()) }
$problems = 0
foreach ($file in $files) {
  $bytes = [IO.File]::ReadAllBytes($file.FullName)
  $system = if ([BitConverter]::ToUInt16($bytes, [BitConverter]::ToInt32($bytes, 0x3C) + 4) -eq 0x014C) { 'SysWOW64' } else { 'System32' }
  $dll = $null
  $section = 'static'
  foreach ($line in & $dumpbin /nologo /imports $file.FullName) {
    if ($line -match '^\s+Summary\s*$') { break }
    if ($line -match 'Section contains the following delay load imports') { $section = 'delay' }
    if ($section -ne 'static') { continue }
    if ($line -match '^\s{4}(\S+\.(dll|drv|exe|cpl))\s*$') {
      $dll = $Matches[1].ToLower()
      $provided = $dll -match $skip -or $shipped.Contains($dll) -or (Test-Path -LiteralPath (Join-Path $file.DirectoryName $dll))
      continue
    }
    if ($null -eq $dll -or $provided) { continue }
    if ($line -match '^\s+[0-9A-F]+\s+(\S+)\s*$') {
      $function = $Matches[1]
      $set = Get-Exports $dll $system
      $relative = $file.FullName.Substring($Root.TrimEnd('\').Length + 1)
      if ($null -eq $set) { "MISSING DLL   $relative -> $dll!$function"; $problems++ }
      elseif (-not $set.Contains($function)) { "MISSING FUNC  $relative -> $dll!$function"; $problems++ }
    }
  }
}
$baseline = (@('Windows 7 SP1', 'KB2533623') + ($Updates | ForEach-Object { Split-Path $_ -Leaf }) + 'VC++/UCRT') -join ' + '
"checked $($files.Count) PE files; $problems missing static imports on $baseline"
