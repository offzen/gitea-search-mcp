[CmdletBinding()]
param(
  [string]$Query = 'gitea',
  [switch]$Verify,
  [switch]$Help
)
$ErrorActionPreference = 'Stop'
$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ($Help) {
  @'
Usage: powershell -File scripts/doctor-mcp.ps1 [-Query WORD] [-Verify]
Checks the standalone MCP stdio server and performs a read-only SQLite FTS5 user_version check;
it never modifies config or rebuilds indexes, and cannot inspect the host's registered tools.
'@ | Write-Output
  exit 0
}
function Resolve-GtsCli([string]$Root) {
  if ($env:GITEA_SEARCH_CLI) { return $env:GITEA_SEARCH_CLI }
  if ($env:GTS_BIN) { return $env:GTS_BIN }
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
$gts = Resolve-GtsCli $RootDir
if ($gts) {
  $env:GITEA_SEARCH_CLI = $gts
  $env:GTS_BIN = $gts
}
Write-Output 'MCP bare tool names: search_code, search_docs, read_file, list_repositories, sync_mirror'
Write-Output 'Legacy tool aliases accepted on tools/call: search_gitea*, search_gitorca*'
Write-Output 'Host naming example (not guaranteed): mcp__gitea-search__search_code'
Write-Output "Checking standalone server; this does not verify host registration. Query=$Query"

# Read-only SQLite FTS5 index PRAGMA user_version precheck (never mutates files).
$mirrorRoot = if ($env:GITEA_MIRROR_ROOT) { $env:GITEA_MIRROR_ROOT } elseif ($env:GITEA_MIRROR_PATH) { $env:GITEA_MIRROR_PATH } elseif ($env:GITQ_MIRROR_ROOT) { $env:GITQ_MIRROR_ROOT } else { '' }
if (-not $mirrorRoot -and $gts -and (Test-Path -LiteralPath $gts -PathType Leaf)) {
  try {
    $cfgJson = & $gts --show-effective-config 2>$null
    if ($LASTEXITCODE -eq 0 -and $cfgJson) { $mirrorRoot = ($cfgJson | ConvertFrom-Json).mirror_root }
  } catch { }
}
$ftsDb = if ($mirrorRoot) { Join-Path (Join-Path $mirrorRoot 'state') 'gitea-fts.sqlite' } else { '' }
if ($ftsDb -and (Test-Path -LiteralPath $ftsDb -PathType Leaf)) {
  $pyCmd = if (Get-Command python -ErrorAction SilentlyContinue) { 'python' } elseif (Get-Command python3 -ErrorAction SilentlyContinue) { 'python3' } else { '' }
  if ($pyCmd) {
    $checkCode = @'
import contextlib, pathlib, sqlite3, sys
for _s in (sys.stdout, sys.stderr):
    if _s is not None and hasattr(_s, 'reconfigure'):
        try:
            _s.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass
db_path = pathlib.Path(sys.argv[1]).resolve()
def _open_ro(p):
    u = p.as_uri()
    c = None
    try:
        c = sqlite3.connect(u + '?mode=ro', uri=True, timeout=2.0)
        c.execute('PRAGMA schema_version').fetchone()
        return c
    except sqlite3.OperationalError:
        if c is not None:
            c.close()
        return sqlite3.connect(u + '?immutable=1', uri=True, timeout=2.0)
try:
    with contextlib.closing(_open_ro(db_path)) as con:
        version = int(con.execute('PRAGMA user_version').fetchone()[0])
        try:
            has_docs = con.execute('SELECT 1 FROM docs_fts LIMIT 1').fetchone() is not None
        except sqlite3.OperationalError:
            has_docs = False
    if version != 2 and has_docs:
        print(f'WARN: SQLite FTS5 index {db_path} has PRAGMA user_version={version} (expected 2); 需执行一次全量重建：gts --reindex --full')
    else:
        state = 'OK' if version == 2 else 'empty'
        print(f'SQLite FTS5 index identity: user_version={version} ({state}) [{db_path}]')
except Exception as exc:
    print(f'WARN: unable to inspect SQLite FTS5 index {db_path} read-only: {exc}')
'@
    & $pyCmd -c $checkCode $ftsDb
  } else {
    Write-Output "SQLite FTS5 index check: python unavailable to inspect $ftsDb read-only."
  }
} else {
  Write-Output 'SQLite FTS5 index check: no local index found (read-only check skipped).'
}

& node (Join-Path $RootDir 'scripts\probe-stdio.mjs') (Join-Path $RootDir 'bin\mcp-server') $Query
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Output 'If the probe passes, reload your MCP host (Claude Desktop / Cursor / Cline / DSH) and verify its actual tool table.'
