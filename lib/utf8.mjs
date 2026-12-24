// SPDX-License-Identifier: Apache-2.0
/** Trim byte buffers only at complete UTF-8 character boundaries. */
export function truncateUtf8(s, maxBytes) {
  const bytes = Buffer.from(s);
  let end = Math.min(bytes.length, Math.max(0, maxBytes));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end);
}
