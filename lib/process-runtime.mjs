// SPDX-License-Identifier: Apache-2.0
import { execFileSync as rawExecFileSync, spawn as rawSpawn, spawnSync as rawSpawnSync } from 'node:child_process';
import { stripCredentialEnv } from './security.mjs';

// Only the explicit sync operation may inherit credentials. An env override alone
// never disables filtering; the caller's object and process.env stay untouched.
function childOptions(options = {}) {
  const { allowSyncCredentials = false, ...rest } = options;
  return { ...rest, env: allowSyncCredentials ? (rest.env || process.env) : stripCredentialEnv(rest.env || process.env) };
}
export function spawn(command, args, options) {
  return rawSpawn(command, args, childOptions(options));
}
export function spawnSync(command, args, options) {
  return rawSpawnSync(command, args, childOptions(options));
}
export function execFileSync(command, args, options) {
  return rawExecFileSync(command, args, childOptions(options));
}
export const execFileSyncReadOnly = execFileSync;
export const spawnSyncReadOnly = spawnSync;
