"""v2.0.7 M1-1 (A2 / X-06): credential helpers are disabled on the sync token path.

Standalone gate (no dependency on the A1 credential-file fixtures). Runs the shipped
scripts/sync.sh against a real Git smart-HTTP server that answers 401 to missing or wrong
Basic credentials. HOME carries a plaintext `store` helper plus a logging stub helper.

Token path (root and subpath forge): every git call carries `-c credential.helper=`, the
helpers are consulted zero times, no ~/.git-credentials is written, and a stale helper entry
cannot shadow the askpass token. Controls (no token; token set but foreign remote origin):
the configured helper is still consulted.
"""
import base64
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
SYNC = ROOT / 'scripts' / 'sync.sh'
GIT = shutil.which('git')
BASH = shutil.which('bash')
CANARY = 'gts-a2-' + 'H3LP3R-' + 'tok'
USER = 'git'
POSIX = os.name == 'posix' and sys.platform != 'cygwin'


class GitHttpHandler(BaseHTTPRequestHandler):
    """Basic-auth gate in front of `git http-backend`; an optional path prefix emulates a subpath forge."""
    protocol_version = 'HTTP/1.0'

    def log_message(self, *_a):
        pass

    def _authorized(self):
        hdr = self.headers.get('Authorization', '')
        if not hdr.startswith('Basic '):
            return False
        try:
            user, _, pw = base64.b64decode(hdr[6:]).decode().partition(':')
        except Exception:
            return False
        return user == USER and pw == self.server.token

    def _plain(self, status, extra=()):
        self.send_response(status)
        for k, v in extra:
            self.send_header(k, v)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def _handle(self):
        url = urlsplit(self.path)
        path = url.path
        prefix = self.server.prefix
        if prefix:
            if not (path == prefix or path.startswith(prefix + '/')):
                self._plain(404)
                return
            path = path[len(prefix):] or '/'
        if not self._authorized():
            with self.server.lock:
                self.server.denied += 1
            self._plain(401, (('WWW-Authenticate', 'Basic realm="fixture"'),))
            return
        if path.startswith('/api/'):
            self._plain(404)
            return
        length = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(length) if length else b''
        env = {
            'PATH': os.defpath, 'GIT_PROJECT_ROOT': str(self.server.project_root),
            'GIT_HTTP_EXPORT_ALL': '1', 'PATH_INFO': path, 'QUERY_STRING': url.query,
            'REQUEST_METHOD': self.command, 'REMOTE_USER': USER, 'REMOTE_ADDR': '127.0.0.1',
            'CONTENT_TYPE': self.headers.get('Content-Type', ''), 'CONTENT_LENGTH': str(len(body)),
            'HOME': str(self.server.project_root), 'GIT_CONFIG_NOSYSTEM': '1',
        }
        if self.headers.get('Content-Encoding'):
            env['HTTP_CONTENT_ENCODING'] = self.headers['Content-Encoding']
        if self.headers.get('Git-Protocol'):
            env['GIT_PROTOCOL'] = self.headers['Git-Protocol']
        out = subprocess.run([GIT, 'http-backend'], input=body, env=env, capture_output=True).stdout
        head, _, payload = out.partition(b'\r\n\r\n')
        status = 200
        headers = []
        for line in head.split(b'\r\n'):
            k, _, v = line.decode('latin-1').partition(':')
            if k.lower() == 'status':
                status = int(v.strip().split()[0])
            elif k:
                headers.append((k, v.strip()))
        self.send_response(status)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = _handle
    do_POST = _handle


class Fixture:
    def __init__(self, tmp):
        self.d = Path(tmp)
        self.project_root = self.d / 'srv'
        self.mirror = self.d / 'mirror'
        self.home = self.d / 'home'
        self.bin = self.d / 'bin'
        for p in (self.project_root, self.home, self.bin, self.d / 'tmp'):
            p.mkdir(parents=True)
        self.home.chmod(0o700)
        self.helper_log = self.d / 'helper.log'
        self.argv_log = self.d / 'git-argv.log'
        self.servers = []
        self._wrappers()

    def serve(self, prefix=''):
        srv = ThreadingHTTPServer(('127.0.0.1', 0), GitHttpHandler)
        srv.project_root = self.project_root
        srv.token = CANARY
        srv.prefix = prefix
        srv.lock = threading.Lock()
        srv.denied = 0
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.servers.append(srv)
        return srv, f'http://127.0.0.1:{srv.server_address[1]}'

    def close(self):
        for srv in self.servers:
            srv.shutdown()
            srv.server_close()

    def _write(self, path, text):
        path.write_text(text)
        path.chmod(0o755)

    def _wrappers(self):
        # git wrapper: records argv then execs real git (the token only reaches git through askpass env, never argv).
        self._write(self.bin / 'git', f'''#!/bin/sh
printf 'ARGV:%s\\n' "$*" >> "$FIXTURE_ARGV_LOG"
exec {GIT} "$@"
''')
        # Logging helper: records every operation; answers `get` only when FIXTURE_HELPER_PASS is set.
        self._write(self.bin / 'cred-helper', '''#!/bin/sh
echo "$1" >> "$FIXTURE_HELPER_LOG"
cat >/dev/null
if [ "$1" = get ] && [ -n "${FIXTURE_HELPER_PASS:-}" ]; then
  printf 'username=%s\\npassword=%s\\n' "${FIXTURE_HELPER_USER:-git}" "$FIXTURE_HELPER_PASS"
fi
''')

    def configure_helpers(self):
        """HOME carries a plaintext `store` helper and a logging stub helper."""
        (self.home / '.gitconfig').write_text(
            '[credential]\n\thelper = store\n\thelper = "!' + str(self.bin / 'cred-helper') + '"\n')

    def git_env(self):
        return {'PATH': os.defpath, 'HOME': str(self.d / 'tmp'), 'GIT_CONFIG_NOSYSTEM': '1',
                'GIT_CONFIG_GLOBAL': os.devnull}

    def upstream(self, owner, repo):
        bare = self.project_root / owner / f'{repo}.git'
        work = self.d / 'work' / owner / repo
        env = self.git_env()
        subprocess.run([GIT, 'init', '-q', '--bare', str(bare)], check=True, env=env)
        subprocess.run([GIT, '--git-dir', str(bare), 'symbolic-ref', 'HEAD', 'refs/heads/main'], check=True, env=env)
        subprocess.run([GIT, 'init', '-q', str(work)], check=True, env=env)
        subprocess.run([GIT, '-C', str(work), 'checkout', '-q', '-b', 'main'], check=True, env=env)
        (work / 'README.md').write_text(f'{owner}/{repo} a2 fixture\n')
        subprocess.run([GIT, '-C', str(work), 'add', 'README.md'], check=True, env=env)
        subprocess.run([GIT, '-C', str(work), '-c', 'user.name=F', '-c', 'user.email=f@example.invalid',
                        'commit', '-qm', 'init'], check=True, env=env)
        subprocess.run([GIT, '-C', str(work), 'push', '-q', str(bare), 'main'], check=True, env=env)
        return bare

    def sync_env(self, gitea_url, token=True, extra=None):
        base = {k: v for k, v in os.environ.items()
                if not re.match(r'^(GITEA_|GITQ_|GTS_|GIT_|XDG_CONFIG_HOME$|API_TOKEN$)', k)}
        (self.d / 'no-config.json').write_text('{}')
        env = dict(base)
        env.update({
            'PATH': f'{self.bin}{os.pathsep}{base.get("PATH", os.defpath)}',
            'HOME': str(self.home), 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_TERMINAL_PROMPT': '0',
            'TMPDIR': str(self.d / 'tmp'), 'GITEA_SEARCH_CONFIG': str(self.d / 'no-config.json'),
            'GITEA_MIRROR_ROOT': str(self.mirror), 'GITEA_OWNERS': 'acme', 'GITEA_URL': gitea_url,
            'GITQ_TRANSPORT': 'https', 'GITQ_ENUM': 'api', 'GITQ_JOBS': '1', 'GITQ_PYTHON': sys.executable,
            'GITEA_ALLOW_NO_JIEBA': '1', 'FIXTURE_HELPER_LOG': str(self.helper_log),
            'FIXTURE_ARGV_LOG': str(self.argv_log),
        })
        if token:
            env['GITEA_TOKEN'] = CANARY
        if extra:
            env.update(extra)
        return env

    def run_sync(self, env, *args, timeout=120):
        return subprocess.run([BASH, str(SYNC), *args], env=env, capture_output=True, text=True,
                              encoding='utf-8', errors='replace', timeout=timeout)

    def helper_calls(self):
        return self.helper_log.read_text().split() if self.helper_log.exists() else []

    def network_git_argv(self):
        if not self.argv_log.exists():
            return []
        return [ln for ln in self.argv_log.read_text().splitlines()
                if re.search(r'\b(clone --mirror|remote update)\b', ln)]

    def mirror_head(self, owner, repo):
        return subprocess.run([GIT, '--git-dir', str(self.mirror / owner / f'{repo}.git'), 'rev-parse', '--verify', '-q', 'refs/heads/main'],
                              env=self.git_env(), capture_output=True, text=True, encoding='utf-8', errors='replace').stdout.strip()


class A2StaticContractTest(unittest.TestCase):
    """Platform-neutral (runs on Windows too): the token-path wrapper resets credential helpers."""

    def test_run_git_with_https_auth_injects_empty_credential_helper(self):
        src = SYNC.read_text(encoding='utf-8')
        m = re.search(r'^run_git_with_https_auth\(\) \{\n(.*?)^\}', src, re.S | re.M)
        self.assertIsNotNone(m, 'run_git_with_https_auth() not found')
        body = m.group(1)
        self.assertIn('_args+=(-c credential.helper=)', body)
        self.assertIn('GITQ_ASKPASS_TOKEN="$API_TOKEN"', body, 'A2 keeps the v2.0.6 GITQ_ASKPASS_TOKEN channel')
        self.assertNotIn('GITQ_ASKPASS_TOKEN_FILE', body, 'A1 token-file channel is out of scope for v2.0.7')
        # helper reset precedes the subpath useHttpPath injection and is unconditional on the token path
        self.assertLess(body.index('_args+=(-c credential.helper=)'), body.index('_args+=(-c credential.useHttpPath=true)'))
        # exactly one invocation path (no un-reset branch left behind)
        self.assertEqual(body.count('"${_args[@]}"'), 1)
        self.assertNotRegex(body, r'\n\s+"\$@"\s*$')


@unittest.skipUnless(POSIX and GIT and BASH, 'POSIX-only: requires bash, git and git http-backend')
class A2CredentialHelperTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='gts-a2-')
        self.fx = Fixture(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(self.fx.close)
        self.fx.configure_helpers()

    def assert_ok(self, res):
        self.assertEqual(res.returncode, 0, (res.stdout + res.stderr)[-2000:])
        self.assertNotIn(CANARY, res.stdout + res.stderr, 'token leaked into sync output')

    def assert_token_path_isolated(self):
        fx = self.fx
        with self.subTest(invariant='helper-not-called'):
            self.assertEqual(fx.helper_calls(), [], 'credential helper was consulted on the token path')
        with self.subTest(invariant='credentials-not-persisted'):
            self.assertFalse((fx.home / '.git-credentials').exists(), 'store helper persisted the token')
        argv = fx.network_git_argv()
        self.assertTrue(argv, 'no networked git call was observed')
        for line in argv:
            self.assertTrue(line.startswith('ARGV:-c credential.helper= '), f'token-path git call without helper reset: {line}')

    def test_token_path_clone_and_fetch_never_consult_or_persist_helpers(self):
        fx = self.fx
        fx.upstream('acme', 'alpha')
        _srv, url = fx.serve()
        env = fx.sync_env(url)
        self.assert_ok(fx.run_sync(env, '-q', '-r', 'alpha'))          # clone --mirror
        self.assertTrue(fx.mirror_head('acme', 'alpha'), 'mirror was not cloned')
        self.assert_ok(fx.run_sync(env, '-q', '-r', 'alpha'))          # remote update --prune
        argv = fx.network_git_argv()
        self.assertTrue(any('clone --mirror' in ln for ln in argv), argv)
        self.assertTrue(any('remote update' in ln for ln in argv), argv)
        self.assertFalse(any('credential.useHttpPath' in ln for ln in argv), 'root forge must not set useHttpPath')
        self.assert_token_path_isolated()

    def test_subpath_forge_token_path_resets_helpers_before_use_http_path(self):
        fx = self.fx
        fx.upstream('acme', 'alpha')
        _srv, url = fx.serve(prefix='/gitea')
        env = fx.sync_env(url + '/gitea')
        self.assert_ok(fx.run_sync(env, '-q', '-r', 'alpha'))
        self.assertTrue(fx.mirror_head('acme', 'alpha'), 'subpath mirror was not cloned')
        self.assert_ok(fx.run_sync(env, '-q', '-r', 'alpha'))
        for line in fx.network_git_argv():
            self.assertTrue(line.startswith('ARGV:-c credential.helper= -c credential.useHttpPath=true '), line)
        self.assert_token_path_isolated()

    def test_stale_helper_credentials_do_not_shadow_the_token(self):
        fx = self.fx
        fx.upstream('acme', 'alpha')
        srv, url = fx.serve()
        stale = f'http://git:stale-wrong@127.0.0.1%3a{srv.server_address[1]}\n'
        (fx.home / '.git-credentials').write_text(stale)
        # The logging helper would also answer with a wrong password if it were consulted.
        env = fx.sync_env(url, extra={'FIXTURE_HELPER_PASS': 'wrong-helper-password'})
        self.assert_ok(fx.run_sync(env, '-q', '-r', 'alpha'))
        self.assertTrue(fx.mirror_head('acme', 'alpha'), 'stale helper credentials shadowed the askpass token')
        self.assertEqual(fx.helper_calls(), [], 'credential helper was consulted on the token path')
        self.assertEqual((fx.home / '.git-credentials').read_text(), stale, 'store file was modified on the token path')

    def test_control_without_token_still_uses_credential_helper(self):
        fx = self.fx
        fx.upstream('acme', 'alpha')
        srv, url = fx.serve()
        env = fx.sync_env(url, token=False, extra={'GITQ_ENUM': 'ssh', 'GITQ_SSH_HOST': '', 'FIXTURE_HELPER_PASS': CANARY})
        res = fx.run_sync(env, '-q', '-r', 'alpha')
        self.assertEqual(res.returncode, 0, (res.stdout + res.stderr)[-2000:])
        self.assertIn('get', fx.helper_calls(), 'without a token the configured helper must be consulted')
        self.assertTrue(fx.mirror_head('acme', 'alpha'))
        self.assertTrue(all(not ln.startswith('ARGV:-c credential.helper=') for ln in fx.network_git_argv()),
                        'helper reset must be confined to the token path')
        self.assertGreater(srv.denied, 0, 'the server must have challenged the anonymous request')

    def test_control_foreign_remote_origin_keeps_helpers(self):
        fx = self.fx
        bare = fx.upstream('acme', 'alpha')
        _api_srv, api_url = fx.serve()
        _foreign_srv, foreign_url = fx.serve()
        dest = fx.mirror / 'acme' / 'alpha.git'
        dest.parent.mkdir(parents=True)
        genv = fx.git_env()
        subprocess.run([GIT, 'clone', '-q', '--mirror', str(bare), str(dest)], check=True, env=genv)
        subprocess.run([GIT, '--git-dir', str(dest), 'remote', 'set-url', 'origin', f'{foreign_url}/acme/alpha.git'],
                       check=True, env=genv)
        env = fx.sync_env(api_url, extra={'FIXTURE_HELPER_PASS': CANARY})
        fx.run_sync(env, '-q', '-r', 'alpha')
        self.assertIn('get', fx.helper_calls(), 'a foreign-origin remote must keep using the configured helper')
        for line in fx.network_git_argv():
            if 'remote update' in line:
                self.assertFalse(line.startswith('ARGV:-c credential.helper='), line)


if __name__ == '__main__':
    unittest.main()
