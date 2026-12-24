// SPDX-License-Identifier: Apache-2.0
import { truncateUtf8 } from './utf8.mjs';
export function createCallToolResult(result, { isSearch = false, maxSearchBytes = 131072 } = {}) {
  let response = result;
  if (isSearch && Buffer.byteLength(response.text) > maxSearchBytes) {
    response = { ...response, text: truncateUtf8(response.text, maxSearchBytes).toString('utf8'),
      _audit: { ...response._audit, guardrailTruncated: true, truncated: true } };
  }
  return { result: response, callToolResult: { content: [{ type: 'text', text: response.text }], ...(response.isError ? { isError: true } : {}) } };
}
