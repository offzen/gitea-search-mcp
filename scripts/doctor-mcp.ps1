[CmdletBinding()]
param(
  [string]$Query = 'gitea',
  [switch]$Verify,
  [switch]$Help
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ($Help) {
  @'
Usage: powershell -File scripts/doctor-mcp.ps1 [-Query WORD] [-Verify]
Checks the standalone MCP stdio server and performs a read-only SQLite FTS5 user_version check;
it never modifies config or rebuilds indexes, and cannot inspect the host's registered tools.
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
if ($gts) {
  $env:GITEA_SEARCH_CLI = $gts
  $env:GTS_BIN = $gts
}
Write-Output 'MCP bare tool names: search_code, search_docs, read_file, list_repositories, sync_mirror'
Write-Output 'Legacy tool aliases accepted on tools/call: search_gitea*, search_gitorca*'
Write-Output 'Host naming example (not guaranteed): mcp__gitea-search__search_code'
Write-Output "Checking standalone server; this does not verify host registration. Query=$Query"

# Read-only SQLite FTS5 index PRAGMA user_version precheck (never mutates files).
$rawMirror = if ($env:GITEA_MIRROR_ROOT) { $env:GITEA_MIRROR_ROOT } elseif ($env:GITEA_MIRROR_PATH) { $env:GITEA_MIRROR_PATH } elseif ($env:GITQ_MIRROR_ROOT) { $env:GITQ_MIRROR_ROOT } else { '' }
$mirrorRoot = Expand-HomePath $rawMirror
if (-not $mirrorRoot -and $gts -and (Test-Path -LiteralPath $gts -PathType Leaf)) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $cfgJson = & $gts --show-effective-config 2>$null
    if ($LASTEXITCODE -eq 0 -and $cfgJson) { $mirrorRoot = ($cfgJson | ConvertFrom-Json).mirror_root }
  } catch { } finally {
    $ErrorActionPreference = $prevEap
  }
}
$ftsDb = if ($mirrorRoot) { Join-Path (Join-Path $mirrorRoot 'state') 'gitea-fts.sqlite' } else { '' }
if ($ftsDb -and (Test-Path -LiteralPath $ftsDb -PathType Leaf)) {
  $pyCmd = if (Get-Command python -ErrorAction SilentlyContinue) { 'python' } elseif (Get-Command python3 -ErrorAction SilentlyContinue) { 'python3' } else { '' }
  if ($pyCmd) {
    $checkCode = @'
import contextlib, os, pathlib, sqlite3, sys
for _s in (sys.stdout, sys.stderr):
    if _s is not None and hasattr(_s, 'reconfigure'):
        try:
            _s.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass
db_path = pathlib.Path(os.path.expanduser(sys.argv[1])).resolve()
def _snap_sigs(db_p, wal_p):
    import stat as _st
    fl = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_BINARY', 0)
    try:
        if os.name == 'nt' and (getattr(os.lstat(str(db_p)), 'st_file_attributes', 0) & 0x400):
            raise OSError('database path is a reparse point')
        fd = os.open(str(db_p), fl)
        try:
            st_db = os.fstat(fd)
            if not _st.S_ISREG(st_db.st_mode):
                raise OSError('database path is not a regular file')
            hdr_chg = os.read(fd, 40)[24:40]
        finally:
            os.close(fd)
    except OSError as exc:
        raise sqlite3.OperationalError(f'unable to stat database file: {exc}') from exc
    db_sig = (
        st_db.st_ino,
        st_db.st_size,
        getattr(st_db, 'st_mtime_ns', int(st_db.st_mtime * 1e9)),
        getattr(st_db, 'st_ctime_ns', int(st_db.st_ctime * 1e9)),
        hdr_chg,
    )
    try:
        st_w = os.lstat(wal_p)
    except FileNotFoundError:
        return db_sig, ('absent', 0, 0)
    except OSError as exc:
        raise sqlite3.OperationalError(f'FTS_WAL_UNCHECKPOINTED: unverifiable -wal ({exc})') from exc
    if not _st.S_ISREG(st_w.st_mode) or (os.name == 'nt' and (getattr(st_w, 'st_file_attributes', 0) & 0x400)) or st_w.st_size != 0:
        raise sqlite3.OperationalError('FTS_WAL_UNCHECKPOINTED: non-empty or non-regular -wal on read-only mount without -shm')
    return db_sig, ('empty', st_w.st_ino, getattr(st_w, 'st_mtime_ns', int(st_w.st_mtime * 1e9)))
class _ImmCur:
    def __init__(self, cur, v):
        self._c, self._v = cur, v
    def fetchone(self):
        r = self._c.fetchone(); self._v(); return r
    def fetchall(self):
        r = self._c.fetchall(); self._v(); return r
class _ImmCon:
    def __init__(self, con, v):
        self._c, self._v = con, v
    def execute(self, *a, **kw):
        self._v(); cur = self._c.execute(*a, **kw); self._v(); return _ImmCur(cur, self._v)
    def close(self):
        return self._c.close()
def _open_imm(u, p, wal):
    sig0 = _snap_sigs(p, wal)
    def _v():
        if _snap_sigs(p, wal) != sig0:
            raise sqlite3.OperationalError('FTS_WAL_UNCHECKPOINTED: concurrent write or -wal mutation during immutable read')
    imm = sqlite3.connect(u + '?immutable=1', uri=True, timeout=2.0)
    try:
        imm.execute('PRAGMA schema_version').fetchone()
        _v()
        return _ImmCon(imm, _v)
    except Exception:
        imm.close()
        raise
def _open_ro(p):
    u = p.as_uri()
    wal = pathlib.Path(str(p) + '-wal')
    shm = pathlib.Path(str(p) + '-shm')
    try:
        parent_ro = (os.stat(p.parent).st_mode & 0o222) == 0
    except OSError:
        parent_ro = False
    if (parent_ro or not os.access(p.parent, os.W_OK)) and not shm.exists():
        return _open_imm(u, p, wal)
    c = None
    try:
        c = sqlite3.connect(u + '?mode=ro', uri=True, timeout=2.0)
        c.execute('PRAGMA busy_timeout=2000;')
        c.execute('PRAGMA schema_version').fetchone()
        return c
    except sqlite3.OperationalError as exc:
        if c is not None:
            c.close()
        low = str(exc).lower()
        if 'locked' in low or 'busy' in low:
            raise
        if 'readonly' in low or 'read-only' in low or 'unable to open database file' in low:
            return _open_imm(u, p, wal)
        raise
    except Exception:
        if c is not None:
            c.close()
        raise
try:
    with contextlib.closing(_open_ro(db_path)) as con:
        version = int(con.execute('PRAGMA user_version').fetchone()[0])
        try:
            has_docs = con.execute('SELECT 1 FROM docs_fts LIMIT 1').fetchone() is not None
        except sqlite3.OperationalError as _oe:
            if 'FTS_WAL_UNCHECKPOINTED' in str(_oe) or 'locked' in str(_oe).lower() or 'busy' in str(_oe).lower():
                raise
            has_docs = False
        inferred_v2 = False
        if version == 0 and has_docs:
            try:
                rows = con.execute(
                    'SELECT repo FROM doc_rowid UNION SELECT repo FROM file_blobs UNION SELECT repo FROM repo_heads'
                ).fetchall()
                inferred_v2 = bool(rows) and all('/' in (r[0] or '') for r in rows)
            except sqlite3.OperationalError as _oe:
                if 'FTS_WAL_UNCHECKPOINTED' in str(_oe) or 'locked' in str(_oe).lower() or 'busy' in str(_oe).lower():
                    raise
                inferred_v2 = False
        con.execute('PRAGMA schema_version').fetchone()
    if version != 2 and has_docs and not inferred_v2:
        print(f'WARN: SQLite FTS5 index {db_path} has PRAGMA user_version={version} (expected 2); 需执行一次全量重建：gts --reindex --full')
    else:
        state = 'OK' if version == 2 else ('v2-inferred' if inferred_v2 else 'empty')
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
