[CmdletBinding()]
param(
  [switch]$Verify,
  [switch]$Help
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ($Help) {
  @'
Usage: powershell -File scripts/onboarding.ps1 [-Verify]
Read-only post-install checks. Never syncs, indexes, edits profiles, or reloads DSH.
'@ | Write-Output
  exit 0
}
function Expand-HomePath([string]$Raw) {
  if (-not $Raw) { return '' }
  $h = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
  if ($Raw -eq '~') { return $h }
  if ($Raw.StartsWith('~\') -or $Raw.StartsWith('~/')) { return Join-Path $h $Raw.Substring(2) }
  return $Raw
}
function Invoke-NativeStdout([string]$Exe, [string[]]$CliArgs) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $Exe @CliArgs 2>$null
    return @($LASTEXITCODE, ($out -join "`n"))
  } finally {
    $ErrorActionPreference = $prevEap
  }
}
function Test-TrustedRepoVenv([string]$Root) {
  $v = Join-Path $Root '.venv'
  $it = Get-Item -LiteralPath $v -Force -ErrorAction SilentlyContinue
  if (-not $it -or (-not $it.PSIsContainer) -or ($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { return '' }
  try {
    $hasSub = $false
    foreach ($sub in @('Scripts', 'Lib')) {
      $sp = Join-Path $v $sub
      $sIt = Get-Item -LiteralPath $sp -Force -ErrorAction SilentlyContinue
      if ($null -ne $sIt) {
        if (($sIt.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or (-not $sIt.PSIsContainer)) { return '' }
        $hasSub = $true
        if ($sub -eq 'Lib') {
          $sitePkg = Join-Path $sp 'site-packages'
          $spIt = Get-Item -LiteralPath $sitePkg -Force -ErrorAction SilentlyContinue
          if ($null -ne $spIt -and (($spIt.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or (-not $spIt.PSIsContainer))) { return '' }
        }
      }
    }
    if (-not $hasSub) { return '' }
    return $v
  } catch { return '' }
}
function Resolve-GtsCli([string]$Root) {
  if ($env:GITEA_SEARCH_CLI) { return (Expand-HomePath $env:GITEA_SEARCH_CLI) }
  if ($env:GTS_BIN) { return (Expand-HomePath $env:GTS_BIN) }
  if ($env:GITQ_BIN) { return (Expand-HomePath $env:GITQ_BIN) }
  $hasExpCli = [bool]($env:GITEA_SEARCH_CLI -or $env:GTS_BIN -or $env:GITQ_BIN)
  $hasExpVenv = (Test-Path Env:GITEA_VENV_PATH) -or (Test-Path Env:GITQ_VENV_PATH)
  if (-not $hasExpCli -and -not $hasExpVenv) {
    $venv = Test-TrustedRepoVenv $Root
    if ($venv) {
      $venvGts = Join-Path $venv 'Scripts\gts.exe'
      $venvPy = Join-Path $venv 'Scripts\python.exe'
      $pyIt = Get-Item -LiteralPath $venvPy -Force -ErrorAction SilentlyContinue
      $pyOk = ($null -eq $pyIt) -or ((-not ($pyIt.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) -and (-not $pyIt.PSIsContainer))
      if ($pyOk -and (Test-Path -LiteralPath $venvGts -PathType Leaf)) {
        $gIt = Get-Item -LiteralPath $venvGts -Force
        if (-not ($gIt.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { return $venvGts }
      }
    }
  }
  $cmd = Get-Command gts -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -and ($cmd.Source -match '\.(exe|com|cmd|bat)$')) { return $cmd.Source }
  $cands = @(
    (Join-Path $Root 'dist\gts\gts.exe'),
    (Join-Path $Root 'dist\gts.exe'),
    (Join-Path $Root 'bin\gts.exe'),
    (Join-Path $Root 'bin\gts.cmd')
  )
  foreach ($base in @(
    $(if ($env:APPDATA) { Join-Path $env:APPDATA 'Python' }),
    $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\Python' })
  )) {
    if ($base -and (Test-Path -LiteralPath $base -PathType Container)) {
      $cands += (Join-Path $base 'Scripts\gts.exe')
      Get-ChildItem -LiteralPath $base -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^Python3(\d+)$' } |
        Sort-Object { [int]($_.Name -replace '^Python3', '') } -Descending |
        ForEach-Object { $cands += (Join-Path $_.FullName 'Scripts\gts.exe') }
    }
  }
  foreach ($c in $cands) {
    if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c }
  }
  return ''
}
$hasExpCli = [bool]($env:GITEA_SEARCH_CLI -or $env:GTS_BIN -or $env:GITQ_BIN)
$hasExpVenv = (Test-Path Env:GITEA_VENV_PATH) -or (Test-Path Env:GITQ_VENV_PATH)
$gts = Resolve-GtsCli $RootDir
$autoVenv = Test-TrustedRepoVenv $RootDir
if (-not $hasExpCli -and -not $hasExpVenv -and $autoVenv) {
  $env:GITEA_VENV_PATH = $autoVenv
}
if (-not $gts -or -not (Test-Path -LiteralPath $gts -PathType Leaf) -or ($gts -notmatch '\.(exe|com|cmd|bat)$')) {
  Write-Error "FAIL: Windows executable gts.exe was not found (resolved='$gts'). Run scripts\setup-windows.ps1 first or set GITEA_SEARCH_CLI to gts.exe."
  exit 1
}
$r1 = Invoke-NativeStdout $gts @('--show-effective-config')
if ($r1[0] -ne 0) { throw 'gts --show-effective-config failed.' }
$config = $r1[1] | ConvertFrom-Json
if (-not $config.valid) {
  Write-Error 'FAIL: effective config is invalid. Set GITEA_OWNERS/GITEA_MIRROR_ROOT in the host profile and reload it.'
  exit 1
}
Write-Output 'Configuration: valid'
Write-Output "Mirror root: $($config.mirror_root)"
Write-Output "Owners: $($config.owners -join ',')"
$r2 = Invoke-NativeStdout $gts @('--repos', '--json')
if ($r2[0] -ne 0) { throw 'gts --repos failed.' }
$repos = $r2[1] | ConvertFrom-Json
Write-Output "Mirrored repositories: $($repos.count)"
if ($repos.count -eq 0) {
  Write-Warning 'No mirrored repositories are available.'
  Write-Output 'Next (explicit write): use Git Bash to run scripts/sync.sh -q; this PowerShell helper does not sync.'
}
$r3 = Invoke-NativeStdout $gts @('--doctor', '--json')
if ($r3[0] -ne 0) { throw 'gts --doctor failed.' }
$doctor = $r3[1] | ConvertFrom-Json
$ftsDb = Join-Path (Join-Path $config.mirror_root 'state') 'gitea-fts.sqlite'
Write-Output ("FTS index: " + $(if ($doctor.fts_index.exists) { 'present' } else { 'missing' }))
Write-Output ("FTS alignment: " + $(if ($doctor.fts_index.aligned_1to1) { 'aligned' } else { 'check required' }))
if (-not (Test-Path -LiteralPath $ftsDb)) { Write-Output 'Next (explicit write): after verifying the mirror, run gts --reindex.' }
Write-Output "MCP check: powershell -ExecutionPolicy Bypass -File `"$RootDir\scripts\doctor-mcp.ps1`" -Verify (checks standalone stdio server, not host registration)."
Write-Output 'Apply/reload: host profile changes take effect after the DSH host reloads that profile.'
Write-Output 'Rollback: restore the timestamped cordis.patch.yml backup, then reload the profile.'
Write-Output 'No synchronization, indexing, profile mutation, or DSH restart was performed.'
