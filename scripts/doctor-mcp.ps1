[CmdletBinding()]
param(
  [string]$Query = 'gitea',
  [switch]$Verify,
  [switch]$Help,
  [string]$Entrypoint,
  [string[]]$EntrypointArgs = @()
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if ($Help) {
  @'
Usage: powershell -File scripts/doctor-mcp.ps1 [-Query WORD] [-Verify]
       [-Entrypoint CMD [-EntrypointArgs ARG,...]]
Checks the standalone or operator-specified MCP stdio entrypoint and performs a read-only SQLite FTS5 user_version check;
it never modifies config or rebuilds indexes, and cannot inspect the host's registered tools.
'@ | Write-Output
  exit 0
}
if ($PSBoundParameters.ContainsKey('Query') -and [string]::IsNullOrWhiteSpace($Query)) {
  [Console]::Error.WriteLine('-Query requires a non-empty value')
  exit 2
}
if (($PSBoundParameters.ContainsKey('Entrypoint') -or $EntrypointArgs.Count -gt 0) -and [string]::IsNullOrWhiteSpace($Entrypoint)) {
  [Console]::Error.WriteLine('-Entrypoint requires a command or path')
  exit 2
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
if (-not $Entrypoint) {
  if (-not $hasExpCli -and -not $hasExpVenv -and $autoVenv) {
    $env:GITEA_VENV_PATH = $autoVenv
  }
  if ($gts) {
    $env:GITEA_SEARCH_CLI = $gts
    $env:GTS_BIN = $gts
  }
}
Write-Output 'MCP bare tool names: search_code, search_docs, read_file, list_repositories, sync_mirror'
Write-Output 'Legacy tool aliases accepted on tools/call: search_gitea*, search_gitorca*'
Write-Output 'Host naming example (not guaranteed): mcp__gitea-search__search_code'
if ($Entrypoint) {
  Write-Output 'Checking operator-specified entrypoint; local config and credential checks use the current shell environment, before wrapper injection.'
} else {
  Write-Output "Checking standalone server; this does not verify host registration. Query=$Query"
}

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

$probe = Join-Path $RootDir 'scripts\probe-stdio.mjs'
$probeMode = '--positional-stdin'
$values = @((Join-Path $RootDir 'bin\mcp-server'), $Query)
if ($Entrypoint) {
  $probeMode = '--entrypoint-stdin'
  $values = @($Entrypoint, $Query) + $EntrypointArgs
}
$json = ConvertTo-Json -InputObject $values -Compress
$encoded = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
$encoded | & node $probe $probeMode
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# Read-only vector health probe when vector.enabled=true (zero output when disabled; secrets read only from os.environ).
$pyVecCmd = ''
$pyVecArgs = @()
if (Get-Command python -ErrorAction SilentlyContinue) {
  $pyVecCmd = 'python'
} elseif (Get-Command python3 -ErrorAction SilentlyContinue) {
  $pyVecCmd = 'python3'
} elseif (Get-Command py -ErrorAction SilentlyContinue) {
  $pyVecCmd = 'py'
  $pyVecArgs = @('-3')
}
if ($pyVecCmd) {
  $vecProbe = @'
import json, os, sys, urllib.error, urllib.parse, urllib.request
for _s in (sys.stdout, sys.stderr):
    if _s is not None and hasattr(_s, 'reconfigure'):
        try:
            _s.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass
sys.path.insert(0, sys.argv[1])
from config import resolve_config
cfg = resolve_config(project_dir=os.path.dirname(sys.argv[1]))
vec = cfg.get('vector') or {}
if not vec.get('enabled'):
    sys.exit(0)
print('Vector query adapter (opt-in) read-only health check:')
ekey = (os.environ.get('GITEA_EMBED_API_KEY') or '').strip()
skey = (os.environ.get('GITEA_VECTOR_API_KEY') or '').strip()
print(f"  Credentials (current shell): GITEA_EMBED_API_KEY={'set' if ekey else 'unset'}, "
      f"GITEA_VECTOR_API_KEY={'set' if skey else 'unset'}")
if not cfg.get('valid'):
    print('  WARN: config invalid: ' + '; '.join(cfg.get('errors') or []))
    sys.exit(0)
class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, 'redirects disabled', headers, fp)
def _safe_err(exc):
    if isinstance(exc, urllib.error.HTTPError):
        return f'HTTP {exc.code}'
    if isinstance(exc, urllib.error.URLError):
        return f'URLError ({type(exc.reason).__name__})'
    return type(exc).__name__
opener = urllib.request.build_opener(_NoRedirect)
emb = vec['embedding']
store = vec['store']
ping_vec = None
try:
    headers = {'Content-Type': 'application/json'}
    if any(ch in ekey for ch in ('\r', '\n', '\x00')):
        print(f"  WARN: Embedding ({emb['provider']}) probe failed: invalid GITEA_EMBED_API_KEY header characters")
    else:
        if ekey:
            headers['Authorization'] = f'Bearer {ekey}'
        body = {'model': emb['model'], 'input': ['ping']} if emb['provider'] == 'openai' else {'inputs': ['ping'], 'truncate': True}
        req = urllib.request.Request(emb['query_url'], data=json.dumps(body).encode('utf-8'), headers=headers, method='POST')
        with opener.open(req, timeout=min(10.0, emb.get('timeout_ms', 15000) / 1000.0)) as r:
            data = json.loads(r.read(8 * 1024 * 1024).decode('utf-8', errors='replace'))
        v = data['data'][0]['embedding'] if emb['provider'] == 'openai' else (data[0] if isinstance(data, list) and data and isinstance(data[0], list) else data)
        dim_ok = isinstance(v, list) and len(v) == int(emb['dimension'])
        if dim_ok:
            ping_vec = v
        print(f"  Embedding ({emb['provider']}): {'OK' if dim_ok else 'WARN'} (dim={len(v) if isinstance(v, list) else '?'}, expected={emb['dimension']})")
except Exception as exc:
    print(f"  WARN: Embedding ({emb['provider']}) probe failed: {_safe_err(exc)}")
try:
    if any(ch in skey for ch in ('\r', '\n', '\x00')):
        print(f"  WARN: VectorStore ({store.get('provider')}) probe failed: invalid GITEA_VECTOR_API_KEY header characters")
    elif store.get('provider') == 'http':
        headers = {'Content-Type': 'application/json'}
        if skey:
            headers['Authorization'] = f'Bearer {skey}'
        payload = {'query': 'ping', 'vector': ping_vec or [0.0] * int(emb['dimension']), 'limit': 1, 'repos': [], 'kinds': []}
        req = urllib.request.Request(store['url'], data=json.dumps(payload).encode('utf-8'), headers=headers, method='POST')
        with opener.open(req, timeout=min(10.0, store.get('timeout_ms', 15000) / 1000.0)) as r:
            info = json.loads(r.read(8 * 1024 * 1024).decode('utf-8', errors='replace'))
        ok_shape = isinstance(info, list) or (isinstance(info, dict) and isinstance(info.get('results', info.get('hits')), list))
        print(f"  VectorStore (http): {'OK' if ok_shape else 'WARN'}")
    else:
        headers = {}
        if skey:
            headers['api-key'] = skey
        col = urllib.parse.quote(store['collection'], safe='')
        req = urllib.request.Request(f"{store['url'].rstrip('/')}/collections/{col}", headers=headers, method='GET')
        with opener.open(req, timeout=min(10.0, store.get('timeout_ms', 15000) / 1000.0)) as r:
            info = json.loads(r.read(8 * 1024 * 1024).decode('utf-8', errors='replace')).get('result') or {}
        vecs_cfg = ((info.get('config') or {}).get('params') or {}).get('vectors')
        size = vecs_cfg.get('size') if isinstance(vecs_cfg, dict) and 'size' in vecs_cfg else None
        pts = info.get('points_count')
        dim_ok = size is None or int(size) == int(emb['dimension'])
        print(f"  Qdrant ({store['collection']}): {'OK' if dim_ok else 'WARN'} (points={pts}, size={size}, expected={emb['dimension']})")
except Exception as exc:
    print(f"  WARN: VectorStore ({store.get('provider')}) probe failed: {_safe_err(exc)}")
'@
  $vecProbe | & $pyVecCmd @pyVecArgs - (Join-Path $RootDir 'lib')
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Output 'If the probe passes, reload your MCP host (Claude Desktop / Cursor / Cline / DSH) and verify its actual tool table.'
