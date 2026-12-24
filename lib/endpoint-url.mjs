// SPDX-License-Identifier: Apache-2.0
import { VectorAdapterError } from './vector-errors.mjs';

const SECRET_QUERY_KEY_RE = /(?:^|[_.-])(?:token|key|apikey|secret|pass(?:word|wd)?|pwd|auth(?:orization)?|bearer|cred(?:ential)?s?|sig(?:nature)?)s?(?:$|[_.-])/i;
const SECRET_QUERY_VAL_RE = /(?:^(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}|^(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}|^glpat-[A-Za-z0-9_-]{8,}|^xox[baprs]-|^AKIA[0-9A-Z]{16}|^AIza[0-9A-Za-z_-]{20,}|^Bearer\s+)/i;

export function assertSafeEndpointUrl(rawUrl, fieldLabel, prefix) {
  const s = String(rawUrl || '').trim();
  if (!s) {
    throw new VectorAdapterError(prefix + '_NOT_CONFIGURED', `${fieldLabel} is empty`);
  }
  if (/[\s\x00-\x1f\x7f]/.test(s)) {
    throw new VectorAdapterError(prefix + '_BAD_URL', `${fieldLabel} contains whitespace or control characters`);
  }
  if (s.includes('#')) {
    throw new VectorAdapterError(prefix + '_BAD_URL', `${fieldLabel} must not contain URL fragments (#)`);
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(s);
  if (!schemeMatch || !['http', 'https'].includes(schemeMatch[1].toLowerCase())) {
    throw new VectorAdapterError(prefix + '_BAD_URL', `${fieldLabel} must use http:// or https://`);
  }
  const authority = s.slice(schemeMatch[0].length).split(/[/?#]/, 1)[0];
  if (!authority || authority.includes('@')) {
    throw new VectorAdapterError(prefix + '_BAD_URL', `${fieldLabel} must include a hostname without embedded credentials`);
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new VectorAdapterError(prefix + '_BAD_URL', `${fieldLabel} is not a valid http(s) URL`);
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    throw new VectorAdapterError(prefix + '_BAD_URL', `${fieldLabel} must include a hostname without embedded credentials`);
  }
  for (const [qk, qv] of parsed.searchParams.entries()) {
    const normKey = String(qk || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2');
    if (SECRET_QUERY_KEY_RE.test(normKey) || SECRET_QUERY_VAL_RE.test(qv)) {
      throw new VectorAdapterError(prefix + '_BAD_URL', `${fieldLabel} must not contain embedded credentials in query parameters`);
    }
  }
  return s;
}
