// SPDX-License-Identifier: Apache-2.0
import os from 'node:os';
import path from 'node:path';
export function expandHome(p, homeDir = os.homedir()) {
  if (!p) return p;
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir, p.slice(2));
  return p;
}
