// SPDX-License-Identifier: Apache-2.0
// read_file / sync_mirror 错误提示：REF_NOT_FOUND、PATH_NOT_FOUND、owner 未配置、相近仓库建议。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const POSIX = process.platform !== 'win32';
// 拼接生成的假 token，避免源码里出现可被扫描器识别的完整凭据字面量。
const FAKE_TOKEN = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');

// 模块顶层只创建跨平台安全的夹具路径（Windows 不允许目录名含 `"`，见 Stage 1b P2-3）；
// 含双引号的路径只在 POSIX 用例内部单独建仓。
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-error-hints-'));
const mirror = path.join(root, 'mirror');
const work = path.join(root, 'work');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
const commitAll = (cwd) => {
  git(cwd, 'add', '.');
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
};
fs.mkdirSync(path.join(work, 'docs', FAKE_TOKEN), { recursive: true });
git(work, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(work, 'docs', 'Guide.md'), 'hello\n');
fs.writeFileSync(path.join(work, 'docs', FAKE_TOKEN, 'Guide.md'), 'hello\n');
commitAll(work);
git(work, 'tag', 'v1.0');
git(work, 'branch', `leak/${FAKE_TOKEN}`);
fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });
git(root, 'clone', '-q', '--mirror', work, path.join(mirror, 'acme', 'demo-viewer.git'));

process.env.GITEA_MIRROR_ROOT = mirror;
process.env.GITEA_OWNERS = 'acme';
delete process.env.GITEA_SEARCH_CONFIG;
const { readFile, searchDocs, syncMirror, _internal } = await import('../lib/server.mjs');

test('unknown ref reports REF_NOT_FOUND with available refs', async () => {
  const r = await readFile({ repo: 'acme/demo-viewer', path: 'docs/Guide.md', ref: 'nope' });
  assert.equal(r.isError, true);
  assert.match(r.text, /^REF_NOT_FOUND: /);
  assert.match(r.text, /main/);
  assert.match(r.text, /v1\.0/);
  assert.doesNotMatch(r.text, /Needed a single revision/);
  // Stage 1b P1-1：仓库提供的 ref 名进入错误响应前做凭据脱敏。
  assert.ok(!r.text.includes(FAKE_TOKEN), r.text);
  assert.match(r.text, /leak\/\[SECRET_REDACTED:github_token\]/);
});

test('missing path reports PATH_NOT_FOUND and same-name candidates', async () => {
  const r = await readFile({ repo: 'acme/demo-viewer', path: 'guide.md' });
  assert.equal(r.isError, true);
  assert.match(r.text, /^PATH_NOT_FOUND: /);
  assert.match(r.text, /相近路径：docs\/Guide\.md/);
  // Stage 1b P1-1：路径黑名单之外，展示的候选路径同样做凭据脱敏。
  assert.ok(!r.text.includes(FAKE_TOKEN), r.text);
  assert.match(r.text, /docs\/\[SECRET_REDACTED:github_token\]\/Guide\.md/);
});

test('missing path never discloses quoted sensitive paths and formats quoted non-sensitive hints', { skip: !POSIX && 'POSIX-only: Windows paths cannot contain "' }, async () => {
  const qwork = path.join(root, 'work-quote');
  fs.mkdirSync(path.join(qwork, 'sub"quote'), { recursive: true });
  git(qwork, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(qwork, 'sub"quote', '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(qwork, 'sub"quote', 'Note.txt'), 'ok\n');
  fs.mkdirSync(path.join(qwork, 'sub"quote', `api_key=${FAKE_TOKEN}\nctrl`), { recursive: true });
  fs.writeFileSync(path.join(qwork, 'sub"quote', `api_key=${FAKE_TOKEN}\nctrl`, 'Note.txt'), 'ok\n');
  commitAll(qwork);
  git(root, 'clone', '-q', '--mirror', qwork, path.join(mirror, 'acme', 'quote-demo.git'));

  const sec = await readFile({ repo: 'acme/quote-demo', path: '.env"' });
  assert.equal(sec.isError, true);
  assert.match(sec.text, /^PATH_NOT_FOUND: /);
  assert.doesNotMatch(sec.text, /相近路径/);
  assert.doesNotMatch(sec.text, /sub\\?"quote/);

  const ok = await readFile({ repo: 'acme/quote-demo', path: 'note.txt' });
  assert.equal(ok.isError, true);
  assert.match(ok.text, /^PATH_NOT_FOUND: /);
  assert.match(ok.text, /相近路径：sub"quote\/Note\.txt/);
  assert.ok(!ok.text.includes(FAKE_TOKEN), ok.text);
  assert.match(ok.text, /\[SECRET_REDACTED:/);
});

test('missing path without candidates omits the suggestion line', async () => {
  const r = await readFile({ repo: 'acme/demo-viewer', path: 'zzz/none.txt' });
  assert.match(r.text, /^PATH_NOT_FOUND: /);
  assert.doesNotMatch(r.text, /相近路径/);
});

test('unconfigured owner is named explicitly', async () => {
  const r = await readFile({ repo: 'other/demo-viewer', path: 'x' });
  assert.match(r.text, /REPO_NOT_IN_MIRROR: other\/demo-viewer —— owner "other" 不在 GITEA_OWNERS（acme）/);
});

test('unknown repo suggests similar mirrored repos', async () => {
  const r = await readFile({ repo: 'session-viewer', path: 'x' });
  assert.match(r.text, /REPO_NOT_IN_MIRROR: session-viewer；相近仓库：acme\/demo-viewer/);
});

test('similar-repo suggestions skip *.git entries that are regular files (Stage 1b P3-2)', async () => {
  const fake = path.join(mirror, 'acme', 'viewer-notes.git');
  fs.writeFileSync(fake, 'not a repository\n');
  try {
    const r = await readFile({ repo: 'session-viewer', path: 'x' });
    assert.match(r.text, /相近仓库：acme\/demo-viewer/);
    assert.doesNotMatch(r.text, /viewer-notes/);
  } finally {
    fs.rmSync(fake, { force: true });
  }
});

test('resolveRefOid separates git execution errors from a missing ref (Stage 1b P2-2)', async () => {
  const fakeRun = (res) => async () => ({ out: '', err: '', timedOut: false, aborted: false, outputTruncated: false, ...res });
  const missing = await _internal.resolveRefOid('/x', 'nope', undefined, fakeRun({ code: 128, err: 'fatal: Needed a single revision' }));
  assert.equal(missing.notFound, true);
  assert.equal(missing.execError, undefined);
  for (const res of [
    { code: null, timedOut: true },
    { code: -1, err: 'Error: spawn git ENOENT' },
    { code: 127, err: 'git: not found' },
    { code: 128, err: "fatal: not a git repository: '/x'" },
    { code: 128, err: "fatal: detected dubious ownership in repository at '/x'" },
    { code: 128, err: '' },
    { code: null },
  ]) {
    const r = await _internal.resolveRefOid('/x', 'main', undefined, fakeRun(res));
    assert.equal(r.oid, undefined, JSON.stringify(res));
    assert.equal(r.notFound, undefined, JSON.stringify(res));
    assert.ok(r.execError, JSON.stringify(res));
  }
  const oid = 'a'.repeat(40);
  assert.deepEqual(await _internal.resolveRefOid('/x', 'main', undefined, fakeRun({ code: 0, out: `${oid}\n` })), { oid });
});

test('listPathHints drops the trailing incomplete record of truncated ls-tree -z output (Stage 1b P1-2)', async () => {
  const truncated = (out) => async () => ({ code: null, out, err: '', timedOut: false, aborted: false, outputTruncated: true });
  // 截断落在 "y/Guide.md.orig" 中间：残片 "y/Guide.md" 不得被当作完整路径匹配。
  assert.equal(await _internal.listPathHints('/x', 'a'.repeat(40), 'Guide.md', undefined, truncated('x/Other.txt\0y/Guide.md')), '');
  assert.equal(
    await _internal.listPathHints('/x', 'a'.repeat(40), 'guide.md', undefined, truncated('x/Guide.md\0y/Guide.md')),
    'x/Guide.md',
  );
  assert.deepEqual(_internal.splitNulRecords('a\0b\0'), ['a', 'b']);
  assert.deepEqual(_internal.splitNulRecords('a\0b\0partial'), ['a', 'b']);
  assert.deepEqual(_internal.splitNulRecords('partial'), []);
  assert.deepEqual(_internal.splitNulRecords(''), []);
  // 非截断的失败（真实错误）不给候选。
  const failed = async () => ({ code: 128, out: 'x/Guide.md\0', err: 'fatal', timedOut: false, aborted: false, outputTruncated: false });
  assert.equal(await _internal.listPathHints('/x', 'a'.repeat(40), 'Guide.md', undefined, failed), '');
});

test('lexicalEmptyHints ignores invalid requested kinds when deciding full vs partial absence (Stage 1b P3-1)', () => {
  const r = _internal.lexicalEmptyHints({ results: [], unindexed_kinds: ['session', 'Bad!'] }, 'session,Bad!');
  assert.equal(r.suppressZeroScopeHint, true);
  assert.match(r.lines.join('\n'), /KIND_NOT_INDEXED: .*kind=session/);
  assert.doesNotMatch(r.lines.join('\n'), /其余已请求 kind 仍有索引|Bad!/);
});

test('hybrid hints: KIND_NOT_INDEXED only when the vector path degraded to FTS (Stage 1b P2-1)', () => {
  const lex = { results: [], unindexed_kinds: ['session'], missing_term_positions: [1] };
  // ① / ③ 双路均成功（零命中或向量有命中）：不报 KIND_NOT_INDEXED、不抑制换词提示，分词诊断保留。
  const ok = _internal.hybridEmptyHints(lex, 'session', { vectorOk: true });
  assert.equal(ok.suppressZeroScopeHint, false);
  assert.doesNotMatch(ok.lines.join('\n'), /KIND_NOT_INDEXED/);
  assert.match(ok.lines.join('\n'), /FTS5：第 1 个分词/);
  // ② 向量不可用且实际降级为 FTS：适用 FTS 的 KIND_NOT_INDEXED。
  const degraded = _internal.hybridEmptyHints(lex, 'session', { vectorOk: false });
  assert.equal(degraded.suppressZeroScopeHint, true);
  assert.match(degraded.lines.join('\n'), /KIND_NOT_INDEXED/);
});

test('syncMirror reports OWNER_NOT_CONFIGURED for unconfigured owner', async () => {
  const r = await syncMirror({ repo: 'other/demo-viewer' });
  assert.equal(r.isError, true);
  assert.match(r.text, /^SYNC_FAILED: OWNER_NOT_CONFIGURED /);
});

test('searchDocs renders KIND_NOT_INDEXED and suppresses generic reword hint', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const prevNoJieba = process.env.GITEA_ALLOW_NO_JIEBA;
  process.env.GITEA_ALLOW_NO_JIEBA = '1';
  try {
    execFileSync(py, [path.join(repoRoot, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '--build'], {
      stdio: 'pipe',
      env: { ...process.env, GITEA_ALLOW_NO_JIEBA: '1' },
    });
    const r = await searchDocs({ query: 'hello', kind: 'session' });
    assert.match(r.text, /KIND_NOT_INDEXED/);
    assert.match(r.text, /换关键词重试不会产生命中/);
    assert.doesNotMatch(r.text, /FTS 仅覆盖每仓默认分支/);

    const mixed = await searchDocs({ query: 'zzzabsent', kind: 'doc,session' });
    assert.match(mixed.text, /KIND_NOT_INDEXED/);
    assert.match(mixed.text, /kind=session/);
    assert.doesNotMatch(mixed.text, /换关键词重试不会产生命中/);
    assert.match(mixed.text, /FTS 仅覆盖每仓默认分支/);

    // Stage 1b P2-1：多词混合 kind，部分缺失提示与两词分词诊断同时保留。
    const multi = await searchDocs({ query: 'zzzabsent hello', kind: 'doc,session' });
    assert.match(multi.text, /KIND_NOT_INDEXED: .*kind=session.*其余已请求 kind 仍有索引/);
    assert.doesNotMatch(multi.text, /kind=doc/);
    assert.match(multi.text, /FTS5：第 1 个分词在当前搜索范围内没有命中/);
    assert.match(multi.text, /FTS 仅覆盖每仓默认分支/);

    // 向量未启用时 hybrid 实际降级为 FTS（情形 ②）：照常报告 KIND_NOT_INDEXED 并抑制换词提示。
    const hyb = await searchDocs({ query: 'hello', kind: 'session', mode: 'hybrid' });
    assert.match(hyb.text, /VECTOR_DEGRADED/);
    assert.match(hyb.text, /KIND_NOT_INDEXED/);
    assert.doesNotMatch(hyb.text, /FTS 仅覆盖每仓默认分支/);
  } finally {
    if (prevNoJieba === undefined) delete process.env.GITEA_ALLOW_NO_JIEBA;
    else process.env.GITEA_ALLOW_NO_JIEBA = prevNoJieba;
  }
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
