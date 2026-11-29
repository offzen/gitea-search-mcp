#!/usr/bin/env node
/**
 * Class-Wide Sibling Audit regression & invariant tests (v2.0.4, SA-01..SA-10).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const POSIX = process.platform !== 'win32';
const EXPORT = path.join(ROOT, 'scripts', 'session-export-incremental.py');
const SYNC_SH = path.join(ROOT, 'scripts', 'sync.sh');

const cleanEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
for (const k of Object.keys(cleanEnv)) {
  if (/^(GITEA_|GITQ_|GTS_)/.test(k)) delete cleanEnv[k];
}

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-sibling-audit-'));
const mirrorRoot = path.join(tmpDir, 'mirror');
fs.mkdirSync(path.join(mirrorRoot, 'own'), { recursive: true });
process.on('exit', () => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ── Fixture for SA-01: bare repo whose default branch `main` collides with tag `refs/tags/main` ──
{
  const work = path.join(tmpDir, 'work-sa01');
  fs.mkdirSync(work, { recursive: true });
  git(['init', '-q'], work);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main'], work);
  git(['config', 'user.name', 'Audit'], work);
  git(['config', 'user.email', 'audit@example.invalid'], work);
  fs.writeFileSync(path.join(work, 'note.txt'), 'TAG_CONTENT_OLD\n');
  git(['add', 'note.txt'], work);
  git(['commit', '-qm', 'tag target'], work);
  git(['tag', '-a', 'main', '-m', 'same-name tag'], work);
  fs.writeFileSync(path.join(work, 'note.txt'), 'BRANCH_MAIN_TIP_NEW\n');
  git(['add', 'note.txt'], work);
  git(['commit', '-qm', 'branch main tip'], work);
  git(['clone', '-q', '--bare', work, path.join(mirrorRoot, 'own', 'collide.git')], tmpDir);
  git(['--git-dir=' + path.join(mirrorRoot, 'own', 'collide.git'), 'symbolic-ref', 'HEAD', 'refs/heads/main'], tmpDir);
}

// ── SA-01: read_file with omitted ref pins default branch refs/heads/main even with same-name tag ──
test('SA-01 read_file default ref resolves refs/heads/main instead of same-name tag refs/tags/main', async () => {
  const prevRoot = process.env.GITEA_MIRROR_ROOT;
  const prevOwners = process.env.GITEA_OWNERS;
  process.env.GITEA_MIRROR_ROOT = mirrorRoot;
  process.env.GITEA_OWNERS = 'own';
  try {
    const serverUrl = new URL(`../lib/server.mjs?sa01=${Date.now()}`, import.meta.url);
    const { createServer } = await import(serverUrl.href);
    const server = createServer();
    const client = new Client({ name: 'sa01-test', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({ name: 'read_file', arguments: { repo: 'own/collide', path: 'note.txt' } });
      assert.equal(res.isError, undefined, res.content?.[0]?.text);
      const text = res.content[0].text;
      assert.match(text, /# own\/collide@main:note\.txt/);
      assert.match(text, /BRANCH_MAIN_TIP_NEW/, 'must read branch tip, not shadowed tag');
      assert.doesNotMatch(text, /TAG_CONTENT_OLD/, 'same-name tag must not shadow default branch');
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  } finally {
    if (prevRoot === undefined) delete process.env.GITEA_MIRROR_ROOT; else process.env.GITEA_MIRROR_ROOT = prevRoot;
    if (prevOwners === undefined) delete process.env.GITEA_OWNERS; else process.env.GITEA_OWNERS = prevOwners;
  }
});

// ── SA-02: session-export-incremental.py PEM/PGP/N2 redaction parity + O(n) DoS bound + GITEA_MIRROR_ROOT ──
test('SA-02 session-export-incremental redacts unclosed/PGP PEM, prefixed secrets, and runs in O(n) time', () => {
  const code = `
import importlib.util, json, time
spec = importlib.util.spec_from_file_location('sei', ${JSON.stringify(EXPORT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

pem_b = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----'
pgp_b = '-----BEGIN ' + 'PGP PRIVATE KEY BLOCK-----'
pgp_e = '-----END ' + 'PGP PRIVATE KEY BLOCK-----'
rsa_b = '-----BEGIN ' + 'RSA PRIVATE KEY-----'
unclosed = pem_b + '\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\\nKEEP_AFTER_UNCLOSED_TEXT'
pgp = pgp_b + '\\nVersion: GnuPG\\n\\nlQOYBGSecretPayload1234567890\\n=AbCd\\n' + pgp_e + '\\nAFTER_PGP'
cases = {
  'unclosed': m.redact(unclosed),
  'pgp': m.redact(pgp),
  'prefixed_env': m.redact('MYSQL_ROOT_PASSWORD=SuperSecretPass999 AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCY'),
  'basic_auth': m.redact('Authorization: Basic dXNlcjpzZWNyZXRwYXNz'),
  'stripe': m.redact('key=sk-live-1234567890abcdefghijklmnop'),
  'telegram': m.redact('bot 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw1'),
  'safe_prose': m.redact('we discuss the token bucket algorithm'),
}
_ = m.redact((rsa_b + '\\n') * 200 + 'TAIL_LINE')
s1 = (rsa_b + '\\n') * 750 + 'TAIL_LINE'
s4 = (rsa_b + '\\n') * 3000 + 'TAIL_LINE'
v1, v4 = [], []
for _ in range(5):
    t0 = time.process_time(); _ = m.redact(s1); v1.append((time.process_time() - t0) * 1000.0)
    t0 = time.process_time(); _ = m.redact(s4); v4.append((time.process_time() - t0) * 1000.0)
t1_ms, t4_ms = min(v1), min(v4)
print(json.dumps({'cases': cases, 't1_ms': t1_ms, 't4_ms': t4_ms}))
`;
  const r = spawnSync(PY, ['-c', code], { encoding: 'utf8', env: cleanEnv, timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  const { cases, t1_ms: t1Ms, t4_ms: t4Ms } = JSON.parse(r.stdout.trim());
  assert.doesNotMatch(cases.unclosed, /MIIEvQIBADAN/, 'unclosed PEM body must not leak');
  assert.match(cases.unclosed, /KEEP_AFTER_UNCLOSED_TEXT/, 'non-PEM text after unclosed block must survive');
  assert.doesNotMatch(cases.pgp, /lQOYBGSecretPayload/, 'PGP private key block must not leak');
  assert.match(cases.pgp, /AFTER_PGP/);
  assert.doesNotMatch(cases.prefixed_env, /SuperSecretPass999|wJalrXUtnFEMI/, 'prefixed secrets must be redacted');
  assert.doesNotMatch(cases.basic_auth, /dXNlcjpzZWNyZXRwYXNz/, 'Authorization Basic must be redacted');
  assert.doesNotMatch(cases.stripe, /1234567890abcdef/, 'Stripe sk-live key must be redacted');
  assert.doesNotMatch(cases.telegram, /AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/, 'Telegram bot token must be redacted');
  assert.equal(cases.safe_prose, 'we discuss the token bucket algorithm');
  const pemRatio = t4Ms / Math.max(t1Ms, process.platform === 'win32' ? 16 : 2);
  assert.ok(pemRatio < 10 && t4Ms < 10000, `PEM flood non-linear (ratio=${pemRatio.toFixed(2)}, t1=${t1Ms.toFixed(1)}ms, t4=${t4Ms.toFixed(1)}ms)`);
});

// ── SA-03 + SA-09: indexer.py corrupt DB error handling, # URI path, stale_refs on doc-less branch rename ──
test('SA-03 & SA-09 indexer search_fts returns structured error on corrupt DB, handles # path, and prunes stale repo_heads', () => {
  const code = `
import json, os, pathlib, sqlite3, subprocess, sys, tempfile
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})
import indexer

with tempfile.TemporaryDirectory() as td:
    # 1. Corrupt DB must return structured error dict (never raise) and release file handle
    m1 = os.path.join(td, 'corrupt-mirror')
    os.makedirs(os.path.join(m1, 'state'), exist_ok=True)
    dbp = os.path.join(m1, 'state', 'gitea-fts.sqlite')
    with open(dbp, 'wb') as f:
        f.write(b'not a valid sqlite database header!!')
    res = indexer.search_fts(m1, 'hello', owners=['own'])
    assert 'error' in res, f'expected structured error, got {res}'
    os.remove(dbp)  # fails on Windows if SQLite handle leaked

    # 2. inspect_dsh_sessions_health handles '#' in directory path via Path.as_uri()
    dsh_home = os.path.join(td, 'dsh#hash')
    os.makedirs(os.path.join(dsh_home, 'sessions'), exist_ok=True)
    sq = os.path.join(dsh_home, 'session-query.sqlite')
    c = sqlite3.connect(sq)
    c.execute('CREATE TABLE persisted_sessions (id TEXT, revision TEXT)')
    c.execute("INSERT INTO persisted_sessions VALUES ('s1', '1:2:3:4:5')")
    c.commit()
    c.close()
    health = indexer.inspect_dsh_sessions_health(dsh_home)
    assert health['found'] is True and health['persisted_sessions'] == 1, health

    # 3. SA-09: doc-less repo renaming default branch master -> main prunes stale repo_heads row
    m2 = os.path.join(td, 'rename-mirror')
    work = os.path.join(td, 'work-docless')
    os.makedirs(work, exist_ok=True)
    os.makedirs(os.path.join(m2, 'own'), exist_ok=True)
    def run_git(*a):
        subprocess.run(['git', *a], cwd=work, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    run_git('init', '-q')
    run_git('symbolic-ref', 'HEAD', 'refs/heads/master')
    run_git('config', 'user.name', 'T')
    run_git('config', 'user.email', 't@example.invalid')
    with open(os.path.join(work, 'main.c'), 'w') as f:
        f.write('int main(){return 0;}\\n')
    run_git('add', 'main.c')
    run_git('commit', '-qm', 'init')
    bare = os.path.join(m2, 'own', 'docless.git')
    subprocess.run(['git', 'clone', '-q', '--bare', work, bare], check=True)
    subprocess.run(['git', f'--git-dir={bare}', 'symbolic-ref', 'HEAD', 'refs/heads/master'], check=True)
    os.environ['GITEA_ALLOW_NO_JIEBA'] = '1'
    indexer.build_index(m2, owners=['own'], verbose=False)
    subprocess.run(['git', f'--git-dir={bare}', 'branch', '-m', 'master', 'main'], check=True)
    subprocess.run(['git', f'--git-dir={bare}', 'symbolic-ref', 'HEAD', 'refs/heads/main'], check=True)
    indexer.build_index(m2, owners=['own'], verbose=False)
    c2 = sqlite3.connect(os.path.join(m2, 'state', 'gitea-fts.sqlite'))
    refs = [r[0] for r in c2.execute("SELECT ref FROM repo_heads WHERE repo='own/docless'").fetchall()]
    c2.close()
    assert refs == ['main'], f'stale master row remained in repo_heads: {refs}'
    print(json.dumps({'ok': True, 'refs': refs}))
`;
  const r = spawnSync(PY, ['-c', code], { encoding: 'utf8', env: cleanEnv, timeout: 30000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout.trim()).ok, true);
});

// ── SA-04: sync.sh --list with missing ROOT produces no sync.log error; SIGTERM cleans temp & lock dir ──
test('SA-04 sync.sh --list with missing ROOT does not error on sync.log, and SIGTERM cleans askpass/lock', { skip: !POSIX }, async () => {
  const missingRoot = path.join(tmpDir, 'nonexistent-list-root');
  const listRes = spawnSync('bash', [SYNC_SH, '--list'], {
    encoding: 'utf8',
    env: { ...cleanEnv, GITEA_MIRROR_ROOT: missingRoot, GITEA_OWNERS: 'own', GITQ_ENUM: 'ssh' },
    timeout: 15000,
  });
  assert.equal(listRes.status, 0, listRes.stderr);
  assert.doesNotMatch(listRes.stderr, /sync\.log/, 'log() must not fail when mirror root does not exist in --list');

  // Verify SIGTERM cleans up GITQ_ASKPASS, OUT, and mkdir lock directory
  const termRoot = path.join(tmpDir, 'sync-term-root');
  const fakeBin = path.join(tmpDir, 'fake-bin-term');
  fs.mkdirSync(path.join(termRoot, 'own'), { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  const marker = path.join(termRoot, 'git-started');
  const fakeGit = path.join(fakeBin, 'git');
  fs.writeFileSync(fakeGit, `#!/bin/sh\ntouch "${marker}"\nexec sleep 30\n`, { mode: 0o755 });
  // Hide flock/perl/python3 so sync.sh uses mkdir lock directory too, keeping bash/coreutils available
  const stubDir = path.join(tmpDir, 'no-flock-bin');
  fs.mkdirSync(stubDir, { recursive: true });
  for (const tool of ['bash', 'sh', 'cat', 'mkdir', 'rm', 'mv', 'cp', 'sed', 'awk', 'grep', 'tr', 'head', 'tail', 'date', 'stat', 'hostname', 'mktemp', 'chmod', 'xargs', 'sleep', 'dirname', 'basename', 'touch', 'uname', 'cksum']) {
    const loc = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (loc && fs.existsSync(loc)) {
      try { fs.symlinkSync(loc, path.join(stubDir, tool)); } catch { /* ignore */ }
    }
  }
  const child = spawn('bash', [SYNC_SH, '-q', '-r', 'demo'], {
    detached: true,
    env: {
      ...cleanEnv,
      PATH: `${fakeBin}:${stubDir}`,
      GITEA_MIRROR_ROOT: termRoot,
      GITEA_OWNERS: 'own',
      GITQ_TRANSPORT: 'https',
      GITEA_TOKEN: 'tok-test-123456',
      GITEA_URL: 'https://git.example.invalid',
    },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(marker) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(fs.existsSync(marker), 'sync.sh worker must reach git invocation');
  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  process.kill(-child.pid, 'SIGTERM');
  const { code, signal } = await exitPromise;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  assert.equal(code, 143, `sync.sh must exit 143 via TERM cleanup trap (got code=${code}, signal=${signal})`);
  const leftovers = fs.readdirSync(termRoot).filter((f) => f.startsWith('.git-askpass.') || f.startsWith('.sync.out.'));
  assert.deepEqual(leftovers, [], `SIGTERM leaked temp files: ${leftovers.join(', ')}`);
  assert.equal(fs.existsSync(path.join(termRoot, 'state', 'sync.lock.d')), false, 'SIGTERM leaked sync.lock.d');
});

// ── SA-06: audit-usage.mjs Codex read_file zero-hit parity, T3 truncation, and v2.0.3 error prefixes ──
test('SA-06 audit-usage Codex read_file is never marked zero-hit and T3 truncation/errors align', async () => {
  const { parseCodexSession, parseT3Transcript } = await import(new URL('../scripts/audit-usage.mjs', import.meta.url).href);
  const codexFile = path.join(tmpDir, 'rollout-sa06.jsonl');
  fs.writeFileSync(codexFile, [
    JSON.stringify({ type: 'session_meta', payload: { id: 'codex-sa06' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-11-27T01:00:00Z', payload: { type: 'user_message' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-11-27T01:00:01Z', payload: { type: 'function_call', call_id: 'c1', name: 'mcp__gitea-search__read_file', arguments: JSON.stringify({ repo: 'own/app', path: 'lib/server.mjs' }) } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-11-27T01:00:02Z', payload: { type: 'function_call_output', call_id: 'c1', output: '# own/app@main:lib/server.mjs\n\n（无命中。示例文档内容，0 个仓）' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-11-27T01:00:03Z', payload: { type: 'function_call', call_id: 'c2', name: 'mcp__gitea-search__read_file', arguments: JSON.stringify({ repo: 'own/app', path: 'huge.bin' }) } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-11-27T01:00:04Z', payload: { type: 'function_call_output', call_id: 'c2', output: 'FILE_TOO_LARGE: own/app:main:huge.bin exceeds cap' } }),
  ].join('\n') + '\n');
  const codex = parseCodexSession(codexFile);
  assert.equal(codex.calls.length, 2);
  assert.equal(codex.calls[0].tool, 'read_file');
  assert.equal(codex.calls[0].isZeroHit, false, 'read_file returning docs mentioning 0 hits must NOT be isZeroHit');
  assert.equal(codex.calls[1].isError, true, 'FILE_TOO_LARGE prefix must be classified as isError');

  const t3File = path.join(tmpDir, 'transcript-sa06.jsonl');
  fs.writeFileSync(t3File, [
    JSON.stringify({ type: 'USER_INPUT', created_at: '2026-11-27T01:00:00Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-11-27T01:00:01Z', tool_calls: [{ name: 'call_mcp_tool', arguments: { ServerName: 'gitea-search', ToolName: 'search_code', Arguments: { query: 'foo' } } }] }),
    JSON.stringify({ type: 'TOOL_RESULT', created_at: '2026-11-27T01:00:02Z', content: '返回 5 条 / 全库命中 5 条\n⚠️ 输出护栏：1 行超单行上限' }),
  ].join('\n') + '\n');
  const t3 = parseT3Transcript(t3File);
  assert.equal(t3.calls.length, 1);
  assert.equal(t3.calls[0].truncated, true, 'T3 parser must detect 输出护栏 truncation');
});

// ── SA-07: Installer placeholder rejection handles uppercase and multi-owner lists ──
test('SA-07 setup.sh and setup-macos.sh reject uppercase and multi-owner placeholder values', { skip: !POSIX }, () => {
  for (const script of ['scripts/setup.sh', 'scripts/setup-macos.sh']) {
    for (const badOwners of ['MYORG', 'realorg,myorg', 'realorg, Example-Org', ' , ']) {
      const r = spawnSync('bash', [path.join(ROOT, script)], {
        encoding: 'utf8',
        env: { ...cleanEnv, GITEA_OWNERS: badOwners },
        timeout: 10000,
      });
      assert.equal(r.status, 2, `${script} must reject GITEA_OWNERS=${JSON.stringify(badOwners)} with rc=2`);
      assert.match(r.stderr, /CONFIG_ERROR/);
    }
  }
});

// ── SA-10: L1 static invariant gate runs clean on repository ──
test('SA-10 L1 check-static-invariants.py passes all 23 structural invariants', () => {
  const r = spawnSync(PY, [path.join(ROOT, 'scripts', 'ci', 'check-static-invariants.py')], {
    encoding: 'utf8',
    env: cleanEnv,
    timeout: 15000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /STATIC_INVARIANTS_OK: 23\/23/);
});

// ── SA-11: bin/gts path (-p) & files-only (-l) modes use NUL-delimited Git output ──
test('SA-11 gts -p and -l preserve raw POSIX backslash and quote filenames without C-quoting', { skip: !POSIX }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa11-'));
  try {
    const work = path.join(tmp, 'work');
    const bare = path.join(tmp, 'mirror', 'org1', 'special.git');
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    const g = (cwd, args) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv });
      assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
    };
    g(work, ['init', '-b', 'main']);
    g(work, ['config', 'user.email', 'test@example.com']);
    g(work, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(work, 'a\\b.md'), 'needle_token_sa11\n', 'utf8');
    fs.writeFileSync(path.join(work, 'quote"name.md'), 'needle_token_sa11\n', 'utf8');
    g(work, ['add', '.']);
    g(work, ['commit', '-m', 'add special paths']);
    g(tmp, ['clone', '--bare', work, bare]);

    const env = { ...cleanEnv, GITEA_MIRROR_ROOT: path.join(tmp, 'mirror'), GITEA_OWNERS: 'org1' };
    const rp = spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), '-p', '--json', '--', '.md'], { encoding: 'utf8', env, timeout: 15000 });
    assert.equal(rp.status, 0, rp.stderr);
    const pPaths = JSON.parse(rp.stdout).results.map((x) => x.path).sort();
    assert.deepEqual(pPaths, ['a\\b.md', 'quote"name.md']);

    const rl = spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), '-l', '--json', '--', 'needle_token_sa11'], { encoding: 'utf8', env, timeout: 15000 });
    assert.equal(rl.status, 0, rl.stderr);
    const lPaths = JSON.parse(rl.stdout).results.map((x) => x.path).sort();
    assert.deepEqual(lPaths, ['a\\b.md', 'quote"name.md']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── SA-12: DSH sessions traversal skips symlinked project/session dirs in both JS and Python ──
test('SA-12 dsh-session-health.mjs and indexer.py skip symlinked session directories', { skip: !POSIX }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa12-'));
  try {
    const dshHome = path.join(tmp, 'dsh');
    const realSess = path.join(dshHome, 'sessions', 'proj-real', 'session-aaa111');
    const outsideSess = path.join(tmp, 'outside', 'session-bbb222');
    fs.mkdirSync(realSess, { recursive: true });
    fs.mkdirSync(outsideSess, { recursive: true });
    fs.writeFileSync(path.join(realSess, 'session.v4.jsonl'), JSON.stringify({ version: 4, id: 'aaa111' }) + '\n', 'utf8');
    fs.writeFileSync(path.join(outsideSess, 'session.jsonl'), JSON.stringify({ version: 1, id: 'bbb222' }) + '\n', 'utf8');
    fs.symlinkSync(path.join(tmp, 'outside'), path.join(dshHome, 'sessions', 'proj-link'));
    fs.symlinkSync(outsideSess, path.join(dshHome, 'sessions', 'proj-real', 'session-link'));

    const jsRes = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'dsh-session-health.mjs'), '--check', '--dsh-home', dshHome, '--json'], {
      encoding: 'utf8',
      env: cleanEnv,
      timeout: 15000,
    });
    assert.equal(jsRes.status, 0, jsRes.stderr);
    const jsReport = JSON.parse(jsRes.stdout);
    assert.equal(jsReport.sessions.total, 1, 'JS scanner must ignore symlinked proj/session dirs');
    assert.equal(jsReport.sessions.legacy_remaining, 0);

    const pyCode = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})`,
      'import indexer',
      `print(json.dumps(indexer.inspect_dsh_sessions_health(${JSON.stringify(dshHome)})))`,
    ].join('\n');
    const pyRes = spawnSync(PY, ['-c', pyCode], { encoding: 'utf8', env: cleanEnv, timeout: 15000 });
    assert.equal(pyRes.status, 0, pyRes.stderr);
    const pyReport = JSON.parse(pyRes.stdout);
    assert.equal(pyReport.version_counts.v4, 1);
    assert.equal(pyReport.legacy_sessions, 0, 'Python scanner must ignore symlinked proj/session dirs');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── SA-15: setup.sh and setup-macos.sh handle empty GITEA_OWNERS cleanly without unbound-array crash ──
test('SA-15 setup.sh and setup-macos.sh return CONFIG_ERROR (rc=2) when GITEA_OWNERS is unset/empty', { skip: !POSIX }, () => {
  for (const script of ['scripts/setup.sh', 'scripts/setup-macos.sh']) {
    const r = spawnSync('bash', [path.join(ROOT, script)], {
      encoding: 'utf8',
      env: { ...cleanEnv, GITEA_OWNERS: '' },
      timeout: 10000,
    });
    assert.equal(r.status, 2, `${script} must exit 2 (not unbound variable) on empty GITEA_OWNERS`);
    assert.match(r.stderr, /CONFIG_ERROR/);
    assert.doesNotMatch(r.stderr, /unbound variable/i);
  }
});

// ── SA-18: session-export-incremental.py msg_text handles string data.message for assistant/message ──
test('SA-18 session-export-incremental.py extracts string data.message for assistant/message', () => {
  const pyCode = [
    'import importlib.util, json',
    `spec = importlib.util.spec_from_file_location('exp', ${JSON.stringify(path.join(ROOT, 'scripts', 'session-export-incremental.py'))})`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'u = mod.msg_text({"type": "user/message", "data": {"source": {"kind": "user"}, "message": "hello user"}})',
    'a = mod.msg_text({"type": "assistant/message", "data": {"message": "hello assistant"}})',
    'print(json.dumps({"u": u, "a": a}))',
  ].join('\n');
  const r = spawnSync(PY, ['-c', pyCode], { encoding: 'utf8', env: cleanEnv, timeout: 10000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.u, ['user', 'hello user']);
  assert.deepEqual(out.a, ['assistant', 'hello assistant']);
});

// ── SA-19: dsh-session-health.mjs preserves node:sqlite errors instead of masking via sqlite3 ENOENT ──
test('SA-19 dsh-session-health.mjs preserves real SQLite schema error instead of masking behind sqlite3 fallback', async () => {
  let hasNodeSqlite = false;
  try {
    await import('node:sqlite');
    hasNodeSqlite = true;
  } catch {
    hasNodeSqlite = false;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa19-'));
  try {
    const dshHome = path.join(tmp, 'dsh');
    fs.mkdirSync(path.join(dshHome, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(dshHome, 'session-query.sqlite'), 'not a valid sqlite database', 'utf8');
    // When node:sqlite is built in (Node 22.5+), point PATH to empty tmp so sqlite3 CLI is guaranteed absent
    // even when process.execPath lives in /usr/bin alongside /usr/bin/sqlite3.
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'dsh-session-health.mjs'), '--check', '--dsh-home', dshHome, '--json'], {
      encoding: 'utf8',
      env: {
        ...cleanEnv,
        PATH: hasNodeSqlite ? tmp : cleanEnv.PATH,
        ...(hasNodeSqlite ? { DSH_LOCK_PROBE_PYTHON: path.join(tmp, 'missing-python') } : {}),
      },
      timeout: 15000,
    });
    assert.equal(r.status, 0, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.ok(report.sqlite.error, 'corrupt sqlite must surface sqlite.error');
    assert.doesNotMatch(report.sqlite.error, /ENOENT/i, 'must report real SQLite error rather than sqlite3 CLI ENOENT');
    if (hasNodeSqlite) {
      assert.equal(report.sqlite.engine, 'node:sqlite', 'native node:sqlite failure must never fall back to CLI or Python');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── SA-20 & SA-22 & SA-23: doctor-mcp.ps1 embedded Python cp1252 safety, empty $gts guard, numeric Python3xx sort ──
test('SA-20/22/23 doctor-mcp.ps1 embedded Python survives cp1252 on v1 DB and Python3xx sorting is numeric', () => {
  const ps1Path = path.join(ROOT, 'scripts', 'doctor-mcp.ps1');
  const ps1 = fs.readFileSync(ps1Path, 'utf8').replace(/^\uFEFF/, '');
  assert.match(ps1, /if\s*\(-not\s+\$mirrorRoot\s+-and\s+\$gts\s+-and\s+\(Test-Path\s+-LiteralPath\s+\$gts/, 'doctor-mcp.ps1 must guard $gts non-empty');
  const m = ps1.match(/\$checkCode\s*=\s*@'\r?\n([\s\S]*?)\r?\n'@/);
  assert.ok(m, 'doctor-mcp.ps1 must contain $checkCode embedded Python');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa22-'));
  try {
    const dbPath = path.join(tmp, 'gitea-fts.sqlite');
    const mk = spawnSync(PY, ['-c', `
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute('PRAGMA user_version = 1')
c.execute('CREATE VIRTUAL TABLE docs_fts USING fts5(title)')
c.execute("INSERT INTO docs_fts VALUES ('hello')")
c.commit(); c.close()
`, dbPath], { encoding: 'utf8', env: cleanEnv, timeout: 10000 });
    assert.equal(mk.status, 0, mk.stderr);
    // Simulate English Windows cp1252 console encoding; without reconfigure() the Chinese WARN throws UnicodeEncodeError.
    const res = spawnSync(PY, ['-c', m[1], dbPath], {
      encoding: 'utf8',
      env: { ...cleanEnv, PYTHONIOENCODING: 'cp1252:strict', PYTHONUTF8: '0' },
      timeout: 10000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /PRAGMA user_version=1/, 'must print v1 upgrade WARN instead of failing with UnicodeEncodeError');
    assert.doesNotMatch(res.stdout, /unable to inspect SQLite FTS5 index/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Numeric sort contract for Python3xx directories (Python313 must beat Python39)
  const serverSrc = fs.readFileSync(path.join(ROOT, 'lib', 'server.mjs'), 'utf8');
  assert.match(serverSrc, /Number\(b\.slice\(7\)\)\s*-\s*Number\(a\.slice\(7\)\)/, 'server.mjs must sort Python3xx numerically');
  const sorted = ['Python39', 'Python312', 'Python313', 'Python310'].sort((a, b) => Number(b.slice(7)) - Number(a.slice(7)));
  assert.deepEqual(sorted, ['Python313', 'Python312', 'Python310', 'Python39']);
});

// ── SA-21: Python 3.8 runtime compatibility (no str.removeprefix) and doctor-mcp.sh # path URI ──
test('SA-21 runtime Python files avoid Py3.9+ removeprefix and doctor-mcp.sh handles # in DB path', { skip: !POSIX }, () => {
  for (const rel of ['bin/gts', 'lib/indexer.py', 'lib/config.py', 'lib/mirror_state.py', 'scripts/doctor-mcp.sh']) {
    const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(txt, /\.(?:removeprefix|removesuffix)\(/, `${rel} must remain Python 3.8 compatible`);
  }
  const shTxt = fs.readFileSync(path.join(ROOT, 'scripts', 'doctor-mcp.sh'), 'utf8');
  const pyBlock = shTxt.match(/<<'PY'\n([\s\S]*?)\nPY/);
  assert.ok(pyBlock, 'doctor-mcp.sh must contain embedded Python SQLite check');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa21#hash-'));
  try {
    const dbPath = path.join(tmp, 'gitea-fts.sqlite');
    const mk = spawnSync(PY, ['-c', "import sqlite3, sys; c=sqlite3.connect(sys.argv[1]); c.execute('PRAGMA user_version=2'); c.commit(); c.close()", dbPath], { encoding: 'utf8', env: cleanEnv });
    assert.equal(mk.status, 0, mk.stderr);
    const res = spawnSync(PY, ['-', dbPath], { input: pyBlock[1], encoding: 'utf8', env: cleanEnv, timeout: 10000 });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /user_version=2 \(OK\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── SA-24: parseAuditLogs excludes read_file from isZeroHit symmetrically with Layer-2 parsers ──
test('SA-24 audit-usage parseAuditLogs never marks read_file (even hits=0 blocked_sensitive) as isZeroHit', async () => {
  const { parseAuditLogs } = await import(new URL('../scripts/audit-usage.mjs', import.meta.url).href);
  const auditFile = path.join(tmpDir, 'audit-2026-11.jsonl');
  fs.writeFileSync(auditFile, [
    JSON.stringify({ schema: 1, ts: '2026-11-27T01:00:01Z', started_ts: '2026-11-27T01:00:00Z', proc_session_id: 'sa24', client: 't3', tool: 'read_file', raw_tool: 'read_file', hits: 0, blocked_sensitive: 1, is_error: true, elapsed_ms: 5, resp_bytes: 120 }),
    JSON.stringify({ schema: 1, ts: '2026-11-27T01:00:02Z', started_ts: '2026-11-27T01:00:02Z', proc_session_id: 'sa24', client: 't3', tool: 'search_code', raw_tool: 'search_code', hits: 0, is_error: false, elapsed_ms: 8, resp_bytes: 60 }),
  ].join('\n') + '\n');
  const parsed = parseAuditLogs([auditFile]);
  assert.equal(parsed.sessions.length, 1);
  const calls = parsed.sessions[0].calls;
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tool, 'read_file');
  assert.equal(calls[0].isZeroHit, false, 'Layer-1 audit_log read_file must match Layer-2 and never be marked isZeroHit');
  assert.equal(calls[1].tool, 'search_code');
  assert.equal(calls[1].isZeroHit, true, 'search_code with hits=0 must still be marked isZeroHit');
});

// ── SA-25: quickstart-local.sh cleans TMP_SRC on SIGTERM (rc=143) ──
test('SA-25 quickstart-local.sh cleans up TMP_SRC when terminated by SIGTERM', { skip: !POSIX }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sa25-'));
  try {
    const targetMirror = path.join(tmp, 'mirror');
    const cfgPath = path.join(tmp, 'config.json');
    const fakeBin = path.join(tmp, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const marker = path.join(tmp, 'git-started');
    const tmpSrcRecord = path.join(tmp, 'tmp-src-path');
    fs.writeFileSync(path.join(fakeBin, 'git'), `#!/bin/sh\necho "$2" > "${tmpSrcRecord}"\ntouch "${marker}"\nexec sleep 30\n`, { mode: 0o755 });
    const child = spawn('bash', [path.join(ROOT, 'scripts', 'quickstart-local.sh'), targetMirror], {
      detached: true,
      env: { ...cleanEnv, PATH: `${fakeBin}:${process.env.PATH}`, GITEA_SEARCH_CONFIG: cfgPath },
      stdio: 'ignore',
    });
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(marker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(marker), 'quickstart-local.sh must reach git init');
    const recordedTmpSrc = fs.readFileSync(tmpSrcRecord, 'utf8').trim();
    assert.ok(recordedTmpSrc.startsWith('/tmp/demo-src-') && fs.existsSync(recordedTmpSrc), `expected TMP_SRC to exist: ${recordedTmpSrc}`);
    const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    process.kill(-child.pid, 'SIGTERM');
    const { code, signal } = await exitPromise;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    assert.equal(code, 143, `quickstart-local.sh must exit 143 via TERM trap (got code=${code}, signal=${signal})`);
    assert.equal(fs.existsSync(recordedTmpSrc), false, `SIGTERM leaked TMP_SRC: ${recordedTmpSrc}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
