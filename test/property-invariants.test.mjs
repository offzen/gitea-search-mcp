#!/usr/bin/env node
/**
 * Deterministic property-based / fuzz invariant tests (zero external deps).
 *
 * Covers:
 *   1. Cross-language isSensitivePath parity (lib/security.mjs vs lib/indexer.py)
 *   2. Cross-language PEM private-key masking parity & canary safety + linear time
 *   3. validRef option-injection / path-traversal fuzzing across CLI & MCP rules
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  isSensitivePath,
  redactSecrets,
  findPrivateKeyLineIndices,
  mightBePemBlockLine,
} from '../lib/security.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LIB_DIR = path.join(ROOT, 'lib');
const PY = process.platform === 'win32' ? 'python' : 'python3';

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function randString(rng, alphabet, minLen, maxLen) {
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i += 1) out += alphabet[Math.floor(rng() * alphabet.length)];
  return out;
}

const B64_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function makePemHeader(kind, isEnd = false) {
  const prefix = isEnd ? '-----END ' : '-----BEGIN ';
  const middle = kind ? `${kind} ` : '';
  return `${prefix}${middle}PRIVATE ` + 'KEY-----';
}

test('property: isSensitivePath matches Python lib/indexer.py across 180 randomized paths', () => {
  const rng = makeRng(0x204001);
  const dirs = ['', 'src', 'deploy/prod', '.aws', '.docker', '.kube', 'nested/.aws', 'config/deep'];
  const bases = [
    '.env', '.env.local', '.env.prod', 'id_rsa', 'id_ed25519', '.netrc', '.npmrc',
    'admin-credentials.txt', 'auth.json', 'credentials', 'credentials.json', 'config', 'config.json',
    'service-account-prod.json', 'kubeconfig', 'prod.tfstate', 'prod.tfstate.backup',
    'cert', 'archive', 'README', 'app', 'notes', 'server',
  ];
  const exts = ['', '.md', '.txt', '.json', '.yml', '.pem', '.key', '.p12', '.tgz', '.zip', '.token'];
  const safeSuffixes = ['', '.example', '.sample', '.template', '.tpl', '.dist', '.schema.json'];

  const paths = [
    '.aws/credentials',
    'home/.aws/credentials',
    '.docker/config.json',
    'nested/.docker/config.json',
    '.kube/config',
    'ops/.kube/config',
    'normal/credentials',
    'normal/config.json',
  ];
  for (let i = 0; i < 180; i += 1) {
    const dir = pick(rng, dirs);
    const base = pick(rng, bases);
    const ext = pick(rng, exts);
    const suf = pick(rng, safeSuffixes);
    const rel = dir ? `${dir}/${base}${ext}${suf}` : `${base}${ext}${suf}`;
    paths.push(rel);
  }

  const pyScript = `
import json, os, sys
sys.path.insert(0, sys.argv[1])
os.environ["GITEA_BLOCK_SENSITIVE_PATHS"] = "1"
import indexer
paths = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.stdout.buffer.write((json.dumps([indexer.is_sensitive_path(p) for p in paths]) + "\\n").encode("utf-8"))
`;
  const proc = spawnSync(PY, ['-c', pyScript, LIB_DIR], {
    input: JSON.stringify(paths),
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    timeout: 15_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const pyResults = JSON.parse(proc.stdout);
  assert.equal(pyResults.length, paths.length);

  for (let i = 0; i < paths.length; i += 1) {
    const jsVal = isSensitivePath(paths[i]);
    assert.equal(
      jsVal,
      pyResults[i],
      `parity mismatch at case #${i} path=${JSON.stringify(paths[i])}: js=${jsVal} py=${pyResults[i]}`,
    );
  }
  assert.equal(isSensitivePath('.aws/credentials'), true);
  assert.equal(isSensitivePath('.docker/config.json'), true);
  assert.equal(isSensitivePath('.kube/config'), true);
  assert.equal(isSensitivePath('normal/config.json'), false);
});

test('property: leading-slash base64 secrets with + or = are never exempted as filesystem paths', () => {
  const rng = makeRng(0x204004);
  for (let i = 0; i < 40; i += 1) {
    const seg1 = randString(rng, 'abcdefghijklmnopqrstuvwxyz', 4, 8);
    const seg2 = randString(rng, 'abcdefghijklmnopqrstuvwxyz', 4, 8);
    const seg3 = randString(rng, 'abcdefghijklmnopqrstuvwxyz', 4, 8);
    const secret = `/${seg1}/${seg2}+${seg3}=`;
    const res = redactSecrets(`api_token=${secret}\n`);
    assert.ok(!res.text.includes(secret), `base64-with-slash secret leaked: ${secret}`);
    assert.match(res.text, /\[SECRET_REDACTED:kv_secret\]/);
  }
  // Genuine filesystem paths remain unredacted.
  assert.equal(redactSecrets('private_key=/etc/ssl/certs/ca.crt\n').count, 0);
});

test('property: PEM private-key masking hides all canaries and matches Python across 90 randomized documents', () => {
  const rng = makeRng(0x204002);
  const keyKinds = ['', 'RSA', 'EC', 'OPENSSH', 'ENCRYPTED'];
  const wrappers = [
    (s) => s,
    (s) => `  "${s}",`,
    (s) => `# ${s}`,
    (s) => `key += "${s}"`,
  ];

  const cases = [];
  for (let i = 0; i < 90; i += 1) {
    const kind = pick(rng, keyKinds);
    const closed = rng() > 0.45;
    const wrap = closed ? (s) => s : pick(rng, wrappers);
    const canary = `K${i}X` + randString(rng, 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789', 26, 36);
    const bodyLines = [];
    const nLines = 2 + Math.floor(rng() * 3);
    for (let j = 0; j < nLines; j += 1) {
      const payload = j === 1 ? `${canary}==` : randString(rng, B64_ALPHA, 36, 48);
      bodyLines.push(wrap(payload));
    }
    const lines = [
      `intro line ${i}: safe text /etc/ssl/certs/ca.pem`,
      wrap(makePemHeader(kind, false)),
      ...bodyLines,
    ];
    if (closed) lines.push(wrap(makePemHeader(kind, true)));
    lines.push(`trailing_plain_marker_${i} = 42`);
    cases.push({ doc: lines.join('\n') + '\n', canary, trailer: `trailing_plain_marker_${i}` });
  }

  const pyScript = `
import json, os, sys
sys.path.insert(0, sys.argv[1])
os.environ["GITEA_REDACT_SECRETS"] = "1"
import indexer
docs = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.stdout.buffer.write((json.dumps([indexer._mask_private_key_blocks(d) for d in docs]) + "\\n").encode("utf-8"))
`;
  const proc = spawnSync(PY, ['-c', pyScript, LIB_DIR], {
    input: JSON.stringify(cases.map((c) => c.doc)),
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    timeout: 15_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const pyMasked = JSON.parse(proc.stdout);

  for (let i = 0; i < cases.length; i += 1) {
    const { doc, canary, trailer } = cases[i];
    const lines = doc.split('\n');
    const { indices } = findPrivateKeyLineIndices(lines);
    // Simulate server.mjs line-level PEM masking followed by redactSecrets().
    const jsLineMasked = lines.map((ln, idx) => (indices.has(idx) ? '[SECRET_REDACTED:private_key]' : ln)).join('\n');
    const jsMasked = redactSecrets(jsLineMasked).text;
    assert.ok(!jsMasked.includes(canary), `JS leaked canary on case #${i}`);
    assert.ok(!pyMasked[i].includes(canary), `Python leaked canary on case #${i}`);
    assert.ok(jsMasked.includes('[SECRET_REDACTED:private_key]'), `JS missing redaction marker on case #${i}`);
    assert.ok(pyMasked[i].includes('[SECRET_REDACTED:private_key]'), `Python missing redaction marker on case #${i}`);
    assert.ok(jsMasked.includes(trailer), `JS over-redacted trailer on case #${i}`);
    assert.ok(pyMasked[i].includes(trailer), `Python over-redacted trailer on case #${i}`);

    assert.ok(indices.has(1) && indices.has(2), `line index scan missed PEM body on case #${i}`);
    const bodyLine = lines[2];
    assert.equal(mightBePemBlockLine(bodyLine), true, `mightBePemBlockLine missed body on case #${i}: ${bodyLine}`);
  }
});

test('property: adversarial unclosed PEM flood completes in bounded linear time', () => {
  const begin = makePemHeader('RSA', false);
  const buildFlood = (n) => Array.from({ length: n }, (_, i) => `${begin}\nnot-a-key-line-${i}`).join('\n');
  redactSecrets(buildFlood(100)); // JIT warm-up
  const flood1x = buildFlood(600);
  const lines1x = flood1x.split('\n');
  const flood4x = buildFlood(2400);
  const lines4x = flood4x.split('\n');
  const s1 = [];
  const s4 = [];
  for (let i = 0; i < 5; i += 1) {
    let u0 = process.cpuUsage();
    const i1 = findPrivateKeyLineIndices(lines1x);
    const r1 = redactSecrets(flood1x);
    let du = process.cpuUsage(u0);
    s1.push((du.user + du.system) / 1000);
    assert.ok(i1.indices.size >= 600 && r1.count >= 600);

    u0 = process.cpuUsage();
    const i4 = findPrivateKeyLineIndices(lines4x);
    const r4 = redactSecrets(flood4x);
    du = process.cpuUsage(u0);
    s4.push((du.user + du.system) / 1000);
    assert.ok(i4.indices.size >= 2400 && r4.count >= 2400);
  }
  const t1 = Math.min(...s1);
  const t4 = Math.min(...s4);
  const ratio = t4 / Math.max(t1, process.platform === 'win32' ? 16 : 2);
  assert.ok(ratio < 10 && t4 < 10000, `expected linear-time PEM scan (ratio=${ratio.toFixed(2)}, t1=${t1.toFixed(1)}ms, t4=${t4.toFixed(1)}ms)`);
});

test('property: validRef and CLI valid_ref agree on 200 fuzzed inputs and block all option injections', () => {
  const rng = makeRng(0x204003);
  const safeParts = ['main', 'release', 'v2.0.4', '功能', '历史', 'HEAD~1', 'heads/main', 'refs/tags/v1.0', 'a_b-c'];
  const badFragments = ['-f', '--exec=sh', '/abs', '.hidden', 'a..b', 'a@{0}', 'a:b', 'a b', 'a\nb', 'a\x00b', 'a*b', 'a?b', 'a[0]', 'a\\b', 'a//b', 'trail/', 'trail.'];

  const samples = [...badFragments, ...safeParts];
  for (let i = 0; i < 180; i += 1) {
    if (rng() < 0.5) {
      samples.push(`${pick(rng, safeParts)}/${pick(rng, safeParts)}`);
    } else {
      samples.push(`${pick(rng, safeParts)}${pick(rng, badFragments)}`);
    }
  }

  // Replicate lib/server.mjs validRef and compare with bin/gts valid_ref directly.
  const REF_BAD_RE = /[\x00-\x1f\x7f\s:\\?*\[]|\.\./;
  const jsValidRef = (ref) => {
    if (typeof ref !== 'string' || !ref) return false;
    if (/^[-/.]/.test(ref) || /[/.]$/.test(ref)) return false;
    if (ref.includes('//') || ref.includes('@{')) return false;
    return !REF_BAD_RE.test(ref);
  };

  const pyScript = String.raw`
import json, pathlib, re, sys
src = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
m = re.search(r"(_REF_BAD_RE = [^\n]+\n+\s*def valid_ref\(ref\):[\s\S]*?return _REF_BAD_RE\.search\(ref\) is None)", src)
assert m, "valid_ref not found in bin/gts"
ns = {"re": re}
exec(m.group(1), ns)
refs = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.stdout.buffer.write((json.dumps([bool(ns["valid_ref"](r)) for r in refs]) + "\n").encode("utf-8"))
`;
  const proc = spawnSync(PY, ['-c', pyScript, path.join(ROOT, 'bin', 'gts')], {
    input: JSON.stringify(samples),
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    timeout: 15_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const pyResults = JSON.parse(proc.stdout);

  for (let i = 0; i < samples.length; i += 1) {
    const r = samples[i];
    const jv = jsValidRef(r);
    assert.equal(jv, pyResults[i], `validRef parity mismatch for ${JSON.stringify(r)}: js=${jv} py=${pyResults[i]}`);
    if (r.startsWith('-') || r.includes('..') || r.includes(':') || r.includes('@{') || /[\x00-\x1f\s]/.test(r)) {
      assert.equal(jv, false, `dangerous ref must be rejected: ${JSON.stringify(r)}`);
    }
  }
});

test('property: single-line redactSecrets matches Python indexer.redact_secrets_text across 120 randomized inputs', () => {
  const rng = makeRng(0x204008);
  const keyNames = ['API_KEY', 'MYSQL_ROOT_PASSWORD', 'client_secret', 'auth_token', 'private_key', 'password', 'token'];
  const safeValues = ['<YOUR_KEY>', 'changeme', '$SECRET_VAR', '/etc/ssl/certs/ca.crt', '/identity', 'config.api_key', 'password_input', 'next_token()'];
  const samples = [];
  for (let i = 0; i < 120; i += 1) {
    const k = pick(rng, keyNames);
    const mode = i % 5;
    if (mode === 0) {
      samples.push(`${k}=${pick(rng, safeValues)}`);
    } else if (mode === 1) {
      const secret = randString(rng, 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789', 14, 24);
      samples.push(`"${k}": "${secret}"`);
    } else if (mode === 2) {
      const sk = ['sk', 'proj', randString(rng, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 24, 30)].join('-');
      samples.push(`中文前缀${sk}尾部说明`);
    } else if (mode === 3) {
      const pw = randString(rng, 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789', 10, 16);
      samples.push(`DATABASE_URL=postgres://svc:${pw}@db.internal:5432/app`);
    } else {
      const bearer = randString(rng, 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789._-', 16, 28);
      samples.push(`Authorization: Bearer ${bearer}`);
    }
  }

  const pyScript = `
import json, os, sys
sys.path.insert(0, sys.argv[1])
os.environ["GITEA_REDACT_SECRETS"] = "1"
import indexer
items = json.loads(sys.stdin.buffer.read().decode("utf-8"))
out = []
for s in items:
    txt, cnt, rules = indexer.redact_secrets_text(s)
    out.append({"text": txt, "count": cnt, "rules": rules})
sys.stdout.buffer.write((json.dumps(out) + "\\n").encode("utf-8"))
`;
  const proc = spawnSync(PY, ['-c', pyScript, LIB_DIR], {
    input: JSON.stringify(samples),
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    timeout: 15_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const pyOut = JSON.parse(proc.stdout);

  for (let i = 0; i < samples.length; i += 1) {
    const jsRes = redactSecrets(samples[i], { enabled: true });
    assert.equal(
      jsRes.text,
      pyOut[i].text,
      `redactSecrets text mismatch at #${i} input=${JSON.stringify(samples[i])}: js=${jsRes.text} py=${pyOut[i].text}`,
    );
    assert.equal(jsRes.count, pyOut[i].count, `redactSecrets count mismatch at #${i}`);
    assert.deepEqual(jsRes.rules, pyOut[i].rules, `redactSecrets rules mismatch at #${i}`);
  }
});
