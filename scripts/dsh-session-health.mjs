#!/usr/bin/env node
/**
 * dsh-session-health.mjs — DSH 会话存储代数 (v1~v4) 与 session-query.sqlite 预检测/在线无损修复工具
 *
 * 背景与用途：
 *   DSH 0.2.x 当前使用 v4 会话格式 (session.v4.jsonl.zstd)。由于 DSH 采用惰性写时迁移
 *   (Lazy Write-on-Open Migration)，只读扫描 (如 session_search) 不会将旧版 v1/v2/v3 会话
 *   落盘为 v4，且每个旧版会话的 revision 末尾会拼接整个语料库的 64 位哈希 (:corpusRevision)。
 *   当宿主存在大量旧版 (<v4) 会话时：
 *     1. 每次调用 session_search 会触发 O(M * N) 次 zstd 解压与内存迁移 (historicalCorpusRevision 风暴)；
 *     2. 任意活跃会话写入都会使所有旧版会话的 :corpusRevision 集体失效，触发 _observeStable 重试死循环
 *        或对無索引 FTS5 表 persisted_docs 执行数百次全表扫描 DELETE，导致 600,000ms (10分钟) 假死超时。
 *
 * 功能：
 *   --check (默认) : 扫描 DSH_HOME/sessions 与 session-query.sqlite，输出耗时、磁盘 IO 及 OK/WARN/CRITICAL 判定
 *   --fix          : 1) 无损将所有 <v4 会话升级生成 session.v4.jsonl.zstd（保留原 v1/v2/v3 文件不删除）；
 *                    2) 同步对齐 session-query.sqlite 中 persisted_sessions.revision 为新文件 5 段式指纹，避免重索引锁表；
 *                    3) 若 WAL > 32MB，自动执行在线 PRAGMA wal_checkpoint(TRUNCATE) 回收膨胀；全程零修改任何 DSH 官方代码。
 *   --dsh-home <p> : 指定 .dsh 目录（默认自动探测 DSH_HOME / ~/.dsh / /var/lib/dsh/.dsh）
 *   --json         : 输出结构化 JSON
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { compressZstd as compressZstdRaw, decompressZstd as decompressZstdRaw } from '../lib/zstd.mjs';

function decompressZstd(buf) {
  return decompressZstdRaw(buf, { forceCli: process.env.DSH_FORCE_ZSTD_CLI === '1' });
}

function compressZstd(buf) {
  return compressZstdRaw(buf, { forceCli: process.env.DSH_FORCE_ZSTD_CLI === '1' });
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function readProcIo() {
  const out = { rchar: 0, wchar: 0, syscr: 0, syscw: 0, read_bytes: 0, write_bytes: 0 };
  try {
    const raw = fs.readFileSync('/proc/self/io', 'utf8');
    for (const line of raw.split('\n')) {
      const idx = line.indexOf(':');
      if (idx < 0) continue;
      const k = line.slice(0, idx).trim();
      if (k in out) out[k] = Number(line.slice(idx + 1).trim()) || 0;
    }
  } catch { /* non-Linux fallback */ }
  return out;
}

function diffIo(before, after, t0) {
  return {
    elapsed_ms: Number((performance.now() - t0).toFixed(2)),
    rchar: Math.max(0, after.rchar - before.rchar),
    wchar: Math.max(0, after.wchar - before.wchar),
    syscr: Math.max(0, after.syscr - before.syscr),
    syscw: Math.max(0, after.syscw - before.syscw),
    read_bytes: Math.max(0, after.read_bytes - before.read_bytes),
    write_bytes: Math.max(0, after.write_bytes - before.write_bytes),
  };
}

function resolveDshHome(explicitHome) {
  const defaultHome = path.join(os.homedir(), '.dsh');
  const expandedExplicit = expandHome(explicitHome);
  if (expandedExplicit) return expandedExplicit;
  const expandedEnv = expandHome(process.env.DSH_HOME);
  if (expandedEnv) return expandedEnv;
  for (const c of [defaultHome, '/var/lib/dsh/.dsh']) {
    try {
      fs.readdirSync(path.join(c, 'sessions'));
      return c;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return c;
    }
  }
  return defaultHome;
}

function detectSessionVersion(files) {
  const set = new Set(files);
  if (set.has('session.v4.jsonl.zstd') || set.has('session.v4.jsonl')) {
    return { version: 4, file: set.has('session.v4.jsonl.zstd') ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl' };
  }
  if (set.has('session.v3.jsonl.zstd') || set.has('session.v3.jsonl')) {
    return { version: 3, file: set.has('session.v3.jsonl.zstd') ? 'session.v3.jsonl.zstd' : 'session.v3.jsonl' };
  }
  if (set.has('session.v2.jsonl.zstd') || set.has('session.v2.jsonl')) {
    return { version: 2, file: set.has('session.v2.jsonl.zstd') ? 'session.v2.jsonl.zstd' : 'session.v2.jsonl' };
  }
  if (set.has('session.jsonl.zstd') || set.has('session.jsonl')) {
    return { version: 1, file: set.has('session.jsonl.zstd') ? 'session.jsonl.zstd' : 'session.jsonl' };
  }
  return { version: 0, file: null };
}

function scanSessionsDir(sessionsRoot) {
  const counts = { v4: 0, v3: 0, v2: 0, v1: 0 };
  const legacyItems = [];
  const allById = new Map();
  const scanErrors = [];
  let projEntries;
  try {
    projEntries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { counts, legacyItems, allById, total: 0, scanErrors };
    }
    scanErrors.push(`${sessionsRoot}: ${err instanceof Error ? err.message : String(err)}`);
    return { counts, legacyItems, allById, total: 0, scanErrors };
  }
  for (const projEnt of projEntries) {
    // 跳过符号链接，防止软链环或目录逃逸（withFileTypes 下 symlink 的 isDirectory() 为 false）。
    if (!projEnt.isDirectory()) continue;
    const pp = path.join(sessionsRoot, projEnt.name);
    let sessEntries;
    try {
      sessEntries = fs.readdirSync(pp, { withFileTypes: true });
    } catch (err) {
      scanErrors.push(`${pp}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    for (const sessEnt of sessEntries) {
      if (!sessEnt.isDirectory()) continue;
      const sdir = sessEnt.name;
      const sp = path.join(pp, sdir);
      let files;
      try {
        files = fs.readdirSync(sp);
      } catch (err) {
        scanErrors.push(`${sp}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const det = detectSessionVersion(files);
      if (det.version >= 1 && det.version <= 4) {
        counts[`v${det.version}`] += 1;
        const sid = sdir.startsWith('session-') ? sdir.slice('session-'.length) : sdir;
        const item = { id: sdir, bareId: sid, dir: sp, version: det.version, file: det.file, fullPath: path.join(sp, det.file) };
        allById.set(sdir, item);
        allById.set(sid, item);
        if (det.version < 4) legacyItems.push(item);
      }
    }
  }
  const total = counts.v4 + counts.v3 + counts.v2 + counts.v1;
  return { counts, legacyItems, allById, total, scanErrors };
}

async function findPersistenceModule() {
  const home = os.homedir();
  const cands = [
    expandHome(process.env.DSH_PERSISTENCE_MODULE),
    path.join(home, 'node_modules/.pnpm/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js'),
    path.join(home, '.dsh/profiles/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js'),
    path.join(home, 'dsh/deepseek-harness/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js'),
    '/srv/dsh/deepseek-harness/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js',
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(c)) {
      try {
        return await import(pathToFileURL(c).href);
      } catch { /* try next */ }
    }
  }
  return null;
}

const RENAMED_PRODUCERS = {
  compact: 'compact-checkpoint',
  'tools-code-mode': 'ptc-mode',
  'tools-ptc': 'ptc-mode',
  'dsh-compaction-basic': 'compact-basic',
  '@deepseek-ai/dsh-system-prompt': 'runtime-context',
};

function migrateMessageSourceToV4(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  const src = msg.source;
  if (!src || typeof src !== 'object') return msg;
  if (src.kind === 'plugin' && typeof src.plugin === 'string') {
    const mapped = RENAMED_PRODUCERS[src.plugin] || src.plugin;
    const nextSrc = { ...src, kind: mapped };
    delete nextSrc.plugin;
    return { ...msg, source: nextSrc };
  }
  return msg;
}

function builtinFallbackMigrateToV4(item) {
  const isZstd = item.file.endsWith('.zstd');
  const rawBuf = fs.readFileSync(item.fullPath);
  const text = (isZstd ? decompressZstd(rawBuf) : rawBuf).toString('utf8');
  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return false;

  const header = JSON.parse(lines[0]);
  header.version = 4;
  if (header.isSeeded === undefined) header.isSeeded = false;
  if (header.delegationDepth === undefined) header.delegationDepth = 0;

  const outLines = [JSON.stringify(header)];
  for (let i = 1; i < lines.length; i++) {
    const ev = JSON.parse(lines[i]);
    if (ev && typeof ev === 'object' && ev.data && typeof ev.data === 'object') {
      if (ev.type === 'user/message') {
        ev.data = migrateMessageSourceToV4(ev.data);
      } else if (['developer/message', 'system/message', 'assistant/message', 'tool/result'].includes(ev.type) && ev.data.message) {
        ev.data = { ...ev.data, message: migrateMessageSourceToV4(ev.data.message) };
      }
    }
    outLines.push(JSON.stringify(ev));
  }
  const outPayload = Buffer.from(outLines.join('\n') + '\n', 'utf8');
  const targetName = isZstd ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl';
  const targetPath = path.join(item.dir, targetName);
  const tmpPath = path.join(item.dir, `.${targetName}.tmp-${process.pid}`);
  fs.writeFileSync(tmpPath, isZstd ? compressZstd(outPayload) : outPayload);
  fs.renameSync(tmpPath, targetPath);
  return true;
}

// 2.0.3 / 2.0.4：--fix 只改写「当前没有进程持有 session.lock」的会话（与 session-export-incremental.py 的 is_active 同一判据）。
// POSIX 用 fcntl.flock；Windows 用 msvcrt.locking 探测第 0 字节锁；探测不了（无 python）一律按活跃处理。
const LOCK_PROBE = [
  'import os, sys',
  'p = sys.argv[1]',
  'if os.name == "nt":',
  '    import msvcrt',
  '    try:',
  '        f = open(p, "r+b")',
  '    except OSError:',
  '        sys.exit(0)',
  '    try:',
  '        f.seek(0)',
  '        msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)',
  '        f.seek(0)',
  '        msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)',
  '        sys.exit(0)',
  '    except OSError:',
  '        sys.exit(10)',
  '    finally:',
  '        f.close()',
  'import fcntl',
  'try:',
  '    fd = os.open(p, os.O_RDONLY)',
  'except OSError:',
  '    sys.exit(0)',
  'try:',
  '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  'except OSError:',
  '    sys.exit(10)',
  'finally:',
  '    os.close(fd)',
  'sys.exit(0)',
].join('\n');

function isSessionActive(sessionDir) {
  const lock = path.join(sessionDir, 'session.lock');
  if (!fs.existsSync(lock)) return false;
  const pyBin = process.env.DSH_LOCK_PROBE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const r = spawnSync(pyBin, ['-c', LOCK_PROBE, lock], { timeout: 5000 });
  if (r.error || r.status === null) return true;
  return r.status !== 0;
}

const PY_SQLITE_HELPER = [
  'import json, sqlite3, sys',
  'req = json.loads(sys.stdin.buffer.read().decode("utf-8"))',
  'conn = sqlite3.connect(req["db_path"], timeout=5.0, isolation_level=None)',
  'try:',
  '    conn.execute("PRAGMA busy_timeout = 5000")',
  '    act = req["action"]',
  '    if act == "select":',
  '        cur = conn.execute("SELECT id, revision FROM persisted_sessions")',
  '        out = [{"id": r[0], "revision": r[1]} for r in cur.fetchall()]',
  '        sys.stdout.buffer.write((json.dumps(out) + "\\n").encode("utf-8"))',
  '    elif act == "update":',
  '        conn.execute("BEGIN IMMEDIATE")',
  '        try:',
  '            conn.executemany("UPDATE persisted_sessions SET revision = ? WHERE id = ?", req["updates"])',
  '            conn.execute("COMMIT")',
  '        except BaseException:',
  '            try: conn.execute("ROLLBACK")',
  '            except Exception: pass',
  '            raise',
  '        cnt = conn.execute("SELECT COUNT(*) FROM persisted_sessions WHERE (length(revision) - length(replace(revision, \':\', \'\'))) >= 5 OR length(revision) > 100").fetchone()[0]',
  '        sys.stdout.buffer.write((json.dumps({"long_revisions": int(cnt)}) + "\\n").encode("utf-8"))',
  '    elif act == "checkpoint":',
  '        row = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()',
  '        busy = int(row[0]) if row else 0',
  '        sys.stdout.buffer.write((json.dumps({"busy": busy}) + "\\n").encode("utf-8"))',
  'finally:',
  '    conn.close()',
].join('\n');

function runPythonSqlite(sqPath, action, extra = {}) {
  const pyBin = process.env.DSH_LOCK_PROBE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const r = spawnSync(pyBin, ['-c', PY_SQLITE_HELPER], {
    input: JSON.stringify({ db_path: sqPath, action, ...extra }),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    timeout: 30000,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error((r.stderr || r.stdout || `python sqlite3 exited with ${r.status}`).trim());
  }
  const trimmed = r.stdout.trim();
  return trimmed ? JSON.parse(trimmed) : null;
}

function fileRevisionString(filePath) {
  const st = fs.statSync(filePath, { bigint: true });
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

async function inspectAndOptionallyFix(dshHome, doFix) {
  const t0 = performance.now();
  const io0 = readProcIo();
  const sessionsRoot = path.join(dshHome, 'sessions');
  const sqPath = path.join(dshHome, 'session-query.sqlite');

  const beforeScan = scanSessionsDir(sessionsRoot);
  let migratedCount = 0;
  let migrationFailed = 0;
  let migrationEngine = 'none';
  let revisionsAligned = 0;
  let walCheckpointed = false;

  const skippedActive = [];
  const fixableItems = [];
  if (doFix) {
    for (const item of beforeScan.legacyItems) {
      if (isSessionActive(item.dir)) skippedActive.push(item);
      else fixableItems.push(item);
    }
  }
  const skippedActiveIds = new Set(skippedActive.flatMap((it) => [it.id, it.bareId]));
  const failedMigrateIds = new Set();

  if (doFix && fixableItems.length > 0) {
    const mod = await findPersistenceModule();
    if (mod && mod.JsonlSessionPersistence) {
      migrationEngine = 'dsh-native';
      const storage = new mod.JsonlSessionPersistence({ directory: sessionsRoot, compression: 'zstd' });
      for (const item of fixableItems) {
        try {
          const h = await storage.open(item.id, 'write');
          await h.close();
          migratedCount += 1;
        } catch {
          try {
            if (builtinFallbackMigrateToV4(item)) migratedCount += 1;
            else { migrationFailed += 1; failedMigrateIds.add(item.id); failedMigrateIds.add(item.bareId); }
          } catch {
            migrationFailed += 1;
            failedMigrateIds.add(item.id);
            failedMigrateIds.add(item.bareId);
          }
        }
      }
    } else {
      migrationEngine = 'builtin-fallback';
      for (const item of fixableItems) {
        try {
          if (builtinFallbackMigrateToV4(item)) migratedCount += 1;
          else { migrationFailed += 1; failedMigrateIds.add(item.id); failedMigrateIds.add(item.bareId); }
        } catch {
          migrationFailed += 1;
          failedMigrateIds.add(item.id);
          failedMigrateIds.add(item.bareId);
        }
      }
    }
  }

  const afterScan = doFix ? scanSessionsDir(sessionsRoot) : beforeScan;

  // 检查 & 对齐 session-query.sqlite
  let sqliteInfo = {
    exists: fs.existsSync(sqPath),
    persisted_sessions: 0,
    long_revisions: 0,
    mismatched_revisions: 0,
    wal_mb: 0,
  };

  if (sqliteInfo.exists) {
    if (fs.existsSync(sqPath + '-wal')) {
      sqliteInfo.wal_mb = Number((fs.statSync(sqPath + '-wal').size / (1024 * 1024)).toFixed(2));
    }
    let db = null;
    try {
      let rows = [];
      let sqliteEngine = 'node:sqlite';
      let DatabaseSyncCtor = null;
      if (process.env.DSH_FORCE_SQLITE_CLI !== '1') {
        try {
          ({ DatabaseSync: DatabaseSyncCtor } = await import('node:sqlite'));
        } catch {
          DatabaseSyncCtor = null;
        }
      }
      if (DatabaseSyncCtor) sqliteInfo.engine = 'node:sqlite';
      if (DatabaseSyncCtor) {
        db = new DatabaseSyncCtor(sqPath);
        db.exec('PRAGMA busy_timeout = 5000');
        rows = db.prepare('SELECT id, revision FROM persisted_sessions').all();
      } else {
        try {
          sqliteEngine = 'sqlite3-cli';
          sqliteInfo.engine = sqliteEngine;
          const rawJson = execFileSync(
            'sqlite3',
            ['-bail', '-cmd', '.timeout 5000', '-json', sqPath, 'SELECT id, revision FROM persisted_sessions;'],
            { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
          ).trim();
          rows = rawJson ? JSON.parse(rawJson) : [];
        } catch (cliErr) {
          if (cliErr && cliErr.code === 'ENOENT') {
            sqliteEngine = 'python-sqlite3';
            sqliteInfo.engine = sqliteEngine;
            rows = runPythonSqlite(sqPath, 'select') || [];
          } else {
            throw cliErr;
          }
        }
      }
      sqliteInfo.engine = sqliteEngine;
      sqliteInfo.persisted_sessions = rows.length;

      const migratedSet = new Set(fixableItems.flatMap((it) => [it.id, it.bareId]));
      const toUpdate = [];
      for (const r of rows) {
        if (skippedActiveIds.has(r.id) || failedMigrateIds.has(r.id)) continue; // 活跃或迁移失败的会话：不碰它的 session-query 记录
        const rev = String(r.revision || '');
        const isLongRev = rev.split(':').length > 5 || rev.length > 100;
        if (isLongRev) sqliteInfo.long_revisions += 1;
        const diskItem = afterScan.allById.get(r.id);
        if (isLongRev || migratedSet.has(r.id)) {
          if (diskItem && diskItem.version === 4) {
            const expectedRev = fileRevisionString(diskItem.fullPath);
            if (rev !== expectedRev) {
              sqliteInfo.mismatched_revisions += 1;
              toUpdate.push([expectedRev, r.id]);
            }
          }
        }
      }

      if (doFix && toUpdate.length > 0) {
        if (db) {
          db.exec('BEGIN IMMEDIATE');
          try {
            const stmt = db.prepare('UPDATE persisted_sessions SET revision = ? WHERE id = ?');
            for (const [newRev, id] of toUpdate) {
              stmt.run(newRev, id);
            }
            db.exec('COMMIT');
            revisionsAligned = toUpdate.length;
            sqliteInfo.long_revisions = db.prepare(
              "SELECT COUNT(*) as c FROM persisted_sessions WHERE (length(revision) - length(replace(revision, ':', ''))) >= 5 OR length(revision) > 100"
            ).get().c;
            sqliteInfo.mismatched_revisions = 0;
          } catch (e) {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw e;
          }
        } else if (sqliteEngine === 'python-sqlite3') {
          const updRes = runPythonSqlite(sqPath, 'update', { updates: toUpdate });
          revisionsAligned = toUpdate.length;
          sqliteInfo.long_revisions = Number(updRes?.long_revisions ?? 0);
          sqliteInfo.mismatched_revisions = 0;
        } else {
          const esc = (s) => {
            const str = String(s);
            if (/[\0\r\n]/.test(str)) throw new Error('unsafe control character in sqlite3-cli parameter');
            return str.replace(/'/g, "''");
          };
          const stmts = ['PRAGMA busy_timeout = 5000;', 'BEGIN IMMEDIATE;'];
          for (const [newRev, id] of toUpdate) {
            stmts.push(`UPDATE persisted_sessions SET revision = '${esc(newRev)}' WHERE id = '${esc(id)}';`);
          }
          stmts.push('COMMIT;');
          execFileSync('sqlite3', ['-bail', sqPath], { input: stmts.join('\n') + '\n', encoding: 'utf8' });
          revisionsAligned = toUpdate.length;
          const cntOut = execFileSync(
            'sqlite3',
            ['-bail', '-cmd', '.timeout 5000', sqPath, "SELECT COUNT(*) FROM persisted_sessions WHERE (length(revision) - length(replace(revision, ':', ''))) >= 5 OR length(revision) > 100;"],
            { encoding: 'utf8' }
          ).trim();
          sqliteInfo.long_revisions = Number(cntOut.split('\n').pop()) || 0;
          sqliteInfo.mismatched_revisions = 0;
        }
      }
      if (doFix && sqliteInfo.wal_mb > 32) {
        try {
          let busyFlag = 0;
          if (db) {
            const cpRow = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
            busyFlag = Number(cpRow?.busy ?? Object.values(cpRow || {})[0] ?? 0);
          } else if (sqliteEngine === 'python-sqlite3') {
            const cpRes = runPythonSqlite(sqPath, 'checkpoint');
            busyFlag = Number(cpRes?.busy ?? 0);
          } else {
            const cpOut = execFileSync(
              'sqlite3',
              ['-bail', '-cmd', '.timeout 5000', sqPath, 'PRAGMA wal_checkpoint(TRUNCATE);'],
              { encoding: 'utf8' }
            ).trim();
            const lastLine = cpOut.split('\n').pop() || '';
            busyFlag = Number(lastLine.split('|')[0] || 0);
          }
          if (busyFlag === 0) {
            walCheckpointed = true;
          } else {
            sqliteInfo.checkpoint_busy = true;
          }
          if (fs.existsSync(sqPath + '-wal')) {
            sqliteInfo.wal_mb = Number((fs.statSync(sqPath + '-wal').size / (1024 * 1024)).toFixed(2));
          }
        } catch (cpErr) {
          sqliteInfo.checkpoint_busy = true;
          sqliteInfo.checkpoint_error = cpErr instanceof Error ? cpErr.message : String(cpErr);
        }
      }
      if (db) {
        db.close();
        db = null;
      }
    } catch (error) {
      sqliteInfo.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (db) {
        try { db.close(); } catch { /* ignore */ }
      }
    }
  }

  // 检查宿主 profiles 下是否存在 node_modules/.pnpm 软链拓扑（提醒勿用递归 glob/grep 扫该目录，严禁改动任何 DSH 官方文件）
  const pnpmDirs = [];
  const profilesRoot = path.join(dshHome, 'profiles');
  if (fs.existsSync(profilesRoot)) {
    try {
      for (const prof of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
        if (!prof.isDirectory()) continue;
        const pdir = path.join(profilesRoot, prof.name, 'node_modules', '.pnpm');
        if (fs.existsSync(pdir)) pnpmDirs.push(pdir);
      }
    } catch { /* ignore */ }
  }

  const ioMetrics = diffIo(io0, readProcIo(), t0);
  const legacyRemaining = afterScan.legacyItems.length;
  const unindexedSessions = sqliteInfo.exists ? Math.max(0, afterScan.total - sqliteInfo.persisted_sessions) : 0;
  let status = 'OK';
  const reasons = [];
  const hints = [];

  const allScanErrors = new Set([
    ...(beforeScan.scanErrors || []),
    ...(doFix ? (afterScan.scanErrors || []) : []),
  ]);
  const scanErrorCount = allScanErrors.size;
  if (legacyRemaining >= 50 || sqliteInfo.long_revisions >= 50 || sqliteInfo.wal_mb > 256) {
    status = 'CRITICAL';
    reasons.push(`存在 ${legacyRemaining} 个旧版 (<v4) 会话、${sqliteInfo.long_revisions} 条长 revision 记录，WAL=${sqliteInfo.wal_mb}MB`);
    hints.push(`运行: node scripts/dsh-session-health.mjs --fix --dsh-home ${dshHome}`);
  } else if (
    legacyRemaining > 0 ||
    sqliteInfo.long_revisions > 0 ||
    sqliteInfo.mismatched_revisions > 0 ||
    sqliteInfo.wal_mb > 64 ||
    unindexedSessions > 20 ||
    Boolean(sqliteInfo.error) ||
    Boolean(sqliteInfo.checkpoint_busy) ||
    scanErrorCount > 0
  ) {
    status = 'WARN';
    if (legacyRemaining > 0 || sqliteInfo.long_revisions > 0 || sqliteInfo.mismatched_revisions > 0 || sqliteInfo.wal_mb > 64 || unindexedSessions > 20) {
      reasons.push(
        `存在 ${legacyRemaining} 个旧版 (<v4) 会话, ${sqliteInfo.long_revisions} 条长 revision, ` +
        `${sqliteInfo.mismatched_revisions} 条待对齐 revision, 未入库会话=${unindexedSessions}, WAL=${sqliteInfo.wal_mb}MB`
      );
      hints.push(`运行: node scripts/dsh-session-health.mjs --fix --dsh-home ${dshHome}`);
    }
  }
  if (scanErrorCount > 0) {
    reasons.push(`sessions 目录扫描存在 ${scanErrorCount} 处权限或读取错误`);
  }
  if (sqliteInfo.checkpoint_busy) {
    reasons.push('WAL checkpoint(TRUNCATE) 因活跃读取未完成截断 (busy != 0)');
  }
  if (sqliteInfo.error) {
    reasons.push(`session-query.sqlite 检查异常: ${sqliteInfo.error}`);
  }

  return {
    dsh_home: dshHome,
    mode: doFix ? 'fix' : 'check',
    status,
    sessions: {
      total: afterScan.total,
      before_counts: beforeScan.counts,
      after_counts: afterScan.counts,
      legacy_remaining: legacyRemaining,
      migrated: migratedCount,
      migration_failed: migrationFailed,
      skipped_active: skippedActive.length,
      scan_errors: scanErrorCount,
      migration_engine: migrationEngine,
    },
    sqlite: {
      ...sqliteInfo,
      unindexed_sessions: unindexedSessions,
      revisions_aligned: revisionsAligned,
      wal_checkpointed: walCheckpointed,
    },
    symlink_hazard_dirs: pnpmDirs,
    metrics: ioMetrics,
    reasons,
    hints,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const doFix = args.includes('--fix');
  const asJson = args.includes('--json');
  let explicitHome = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dsh-home' && args[i + 1]) {
      explicitHome = args[i + 1];
      i += 1;
    }
  }
  const dshHome = resolveDshHome(explicitHome);
  const report = await inspectAndOptionallyFix(dshHome, doFix);

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`=== DSH 会话健康与 I/O 诊断 (${report.mode.toUpperCase()} -> ${report.status}) ===`);
    console.log(`DSH_HOME     : ${report.dsh_home}`);
    console.log(`会话版本分布 : ${JSON.stringify(report.sessions.after_counts)} (总计 ${report.sessions.total}, 残留 <v4: ${report.sessions.legacy_remaining})`);
    if (doFix) {
      console.log(`本次无损迁移 : 升级 ${report.sessions.migrated} 个会话 (engine=${report.sessions.migration_engine}, 失败=${report.sessions.migration_failed}, 活跃跳过=${report.sessions.skipped_active})`);
    }
    if (report.sqlite.exists) {
      console.log(`SQLite 索引  : persisted_sessions=${report.sqlite.persisted_sessions} (未入库=${report.sqlite.unindexed_sessions}), 长 revision=${report.sqlite.long_revisions}, 对齐=${report.sqlite.revisions_aligned}, WAL=${report.sqlite.wal_mb}MB`);
    }
    if (report.symlink_hazard_dirs && report.symlink_hazard_dirs.length > 0) {
      console.log(`软链环提示   : 检测到 ${report.symlink_hazard_dirs.length} 处 pnpm 软链目录 (${report.symlink_hazard_dirs.join(', ')})，切勿使用 glob(recursive=True) 扫描`);
    }
    console.log(`耗时与磁盘IO : elapsed=${report.metrics.elapsed_ms}ms, rchar=${report.metrics.rchar}B, wchar=${report.metrics.wchar}B, read_bytes=${report.metrics.read_bytes}B, write_bytes=${report.metrics.write_bytes}B`);
    for (const r of report.reasons) console.log(`  ! ${r}`);
    for (const h of report.hints) console.log(`  -> ${h}`);
  }
  if (doFix && (report.sessions.migration_failed > 0 || report.sessions.scan_errors > 0 || Boolean(report.sqlite.error) || Boolean(report.sqlite.checkpoint_busy))) {
    process.exit(1);
  }
  process.exit(report.status === 'CRITICAL' && !doFix ? 2 : 0);
}

main().catch((err) => {
  console.error('[dsh-session-health] Fatal:', err);
  process.exit(1);
});
