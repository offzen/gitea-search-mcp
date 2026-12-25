// SPDX-License-Identifier: Apache-2.0
import { getSystemErrorMap } from 'node:util';

const NETWORK_CODES = new Set([
  ...Array.from(getSystemErrorMap().values(), ([code]) => code),
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

export class VectorAdapterError extends Error {
  constructor(code, detail, { status, networkCode, retryAfterMs, beforeDispatch, cause } = {}) {
    super(`${code}${networkCode ? ` [${networkCode}]` : ''}: ${detail}`, cause !== undefined ? { cause } : undefined);
    this.code = code;
    this.stage = code.startsWith('EMBED_') ? 'embed' : 'vector';
    if (status !== undefined) this.status = status;
    if (networkCode) this.networkCode = networkCode;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    if (beforeDispatch !== undefined) this.beforeDispatch = beforeDispatch;
  }
}

export function networkError(prefix, detail, err, status) {
  const code = err?.cause?.code || err?.code;
  // Only runtime-defined codes may cross this boundary. Fetch errors can
  // contain endpoint URLs, credentials or headers in their messages and causes.
  return new VectorAdapterError(`${prefix}_NETWORK_ERROR`, detail, {
    status,
    networkCode: NETWORK_CODES.has(code) ? code : undefined,
  });
}
