// SPDX-License-Identifier: Apache-2.0
import { truncateUtf8 } from './utf8.mjs';

export function clipSearchLine(line, counter, maxLineBytes, whole = false) {
  const originalBytes = Buffer.byteLength(line);
  if (originalBytes <= maxLineBytes) return line;
  if (whole) return null;
  counter.clipped += 1;
  const tag = `[…${originalBytes}B]`;
  const tagBytes = Buffer.byteLength(tag);
  if (tagBytes >= maxLineBytes) return truncateUtf8(line, maxLineBytes).toString('utf8');
  return truncateUtf8(line, maxLineBytes - tagBytes).toString('utf8') + tag;
}
