// SPDX-License-Identifier: Apache-2.0
/**
 * lib/vector-rrf.mjs — Reciprocal Rank Fusion (RRF) merger for FTS5 + Vector recall.
 *
 * Merges candidates by 3D canonical doc key (`owner/repo\0ref\0path`), scores with
 * `score = sum(1 / (k + rank_i))`, applies gentle backup-repo/path downranking aligned
 * with FTS5 BM25 behavior, and annotates each hit with its dual-source rank tag.
 */

import crypto from 'node:crypto';
import { getSecurityPolicy, redactSecrets } from './security.mjs';

const BACKUP_REPO_RE = /(?:^|\/|[-_])(?:backup|archive|legacy|old)(?:$|[-_])/i;
const BACKUP_PATH_RE = /(?:^|\/)(?:backup|backups|archive|archives)\//i;

export function canonicalDocKey(row) {
  const repo = String(row?.repo || '').trim();
  const p = typeof row?.path === 'string' ? row.path : String(row?.path ?? '');
  if (!repo || !p || /[\0\r\n]/.test(p)) return '';
  let ref;
  if (typeof row?.identity_ref === 'string' && row.identity_ref) {
    ref = row.identity_ref;
  } else {
    const rawRef = String(row?.ref || 'main').trim() || 'main';
    const sec = getSecurityPolicy();
    const rr = redactSecrets(rawRef, { enabled: sec.redactSecrets });
    ref = rr.count > 0
      ? `${rr.text || 'main'}#${crypto.createHash('sha256').update(rawRef).digest('hex').slice(0, 12)}`
      : rawRef;
  }
  return `${repo}\0${ref}\0${p}`;
}

function isBackupRow(row) {
  if (row?.is_backup === true) return true;
  if (BACKUP_REPO_RE.test(String(row?.repo || ''))) return true;
  return BACKUP_PATH_RE.test(String(row?.path || ''));
}

/**
 * Fuse FTS5 lexical rows and vector search rows via Reciprocal Rank Fusion.
 * @param {Array<object>} ftsRows
 * @param {Array<object>} vecRows
 * @param {{ k?: number, limit?: number, backupFactor?: number }} opts
 */
export function fuseRrf(ftsRows = [], vecRows = [], opts = {}) {
  const k = Number(opts.k) >= 1 ? Number(opts.k) : 60;
  const limit = Number(opts.limit) >= 1 ? Number(opts.limit) : 5;
  const backupFactor = typeof opts.backupFactor === 'number' ? opts.backupFactor : 0.65;

  const byKey = new Map();

  for (let i = 0; i < ftsRows.length; i += 1) {
    const r = ftsRows[i];
    const key = canonicalDocKey(r);
    if (!key) continue;
    const rank = i + 1;
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        doc_key: key,
        repo: String(r.repo).trim(),
        ref: String(r.ref || 'main').trim() || 'main',
        path: String(r.path),
        title: r.title || '',
        kind: r.kind || 'doc',
        snippet: r.snippet || '',
        redacted_count: Number(r.redacted_count) || 0,
        redacted_rules: Array.isArray(r.redacted_rules) ? [...r.redacted_rules] : [],
        is_backup: isBackupRow(r),
        ftsRank: rank,
        vecRank: null,
        vecScore: null,
      };
      byKey.set(key, entry);
    } else if (entry.ftsRank === null) {
      entry.ftsRank = rank;
    }
  }

  for (let i = 0; i < vecRows.length; i += 1) {
    const r = vecRows[i];
    const key = canonicalDocKey(r);
    if (!key) continue;
    const rank = i + 1;
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        doc_key: key,
        repo: String(r.repo).trim(),
        ref: String(r.ref || 'main').trim() || 'main',
        path: String(r.path),
        title: r.title || '',
        kind: r.kind || 'doc',
        snippet: r.snippet || '',
        redacted_count: Number(r.redacted_count) || 0,
        redacted_rules: Array.isArray(r.redacted_rules) ? [...r.redacted_rules] : [],
        is_backup: isBackupRow(r),
        ftsRank: null,
        vecRank: rank,
        vecScore: typeof r.score === 'number' ? r.score : null,
      };
      byKey.set(key, entry);
    } else {
      if (entry.vecRank === null) {
        entry.vecRank = rank;
        entry.vecScore = typeof r.score === 'number' ? r.score : null;
      }
      let adoptedVecText = false;
      if (!entry.title && r.title) {
        entry.title = r.title;
        adoptedVecText = true;
      }
      if (!entry.snippet && r.snippet) {
        entry.snippet = r.snippet;
        adoptedVecText = true;
      }
      if (adoptedVecText && (Number(r.redacted_count) || 0) > 0) {
        entry.redacted_count += Number(r.redacted_count) || 0;
        if (Array.isArray(r.redacted_rules)) {
          const mergedRules = new Set([...entry.redacted_rules, ...r.redacted_rules]);
          entry.redacted_rules = [...mergedRules];
        }
      }
      if (isBackupRow(r)) entry.is_backup = true;
    }
  }

  const merged = [];
  for (const entry of byKey.values()) {
    let rawScore = 0;
    if (entry.ftsRank !== null) rawScore += 1 / (k + entry.ftsRank);
    if (entry.vecRank !== null) rawScore += 1 / (k + entry.vecRank);
    const rrfScore = entry.is_backup ? rawScore * backupFactor : rawScore;

    let fusionTag;
    if (entry.ftsRank !== null && entry.vecRank !== null) {
      fusionTag = `FTS5#${entry.ftsRank}+向量#${entry.vecRank}`;
    } else if (entry.ftsRank !== null) {
      fusionTag = `仅FTS5#${entry.ftsRank}`;
    } else {
      fusionTag = `仅向量#${entry.vecRank}`;
    }

    merged.push({
      ...entry,
      rrf_score: rrfScore,
      fusion_tag: fusionTag,
    });
  }

  merged.sort((a, b) => {
    if (b.rrf_score !== a.rrf_score) return b.rrf_score - a.rrf_score;
    const aFtsRank = a.ftsRank ?? Infinity;
    const bFtsRank = b.ftsRank ?? Infinity;
    const aBest = Math.min(aFtsRank, a.vecRank ?? Infinity);
    const bBest = Math.min(bFtsRank, b.vecRank ?? Infinity);
    if (aBest !== bBest) return aBest - bBest;
    if (aFtsRank !== bFtsRank) return aFtsRank - bFtsRank;
    return a.doc_key.localeCompare(b.doc_key);
  });

  return {
    results: merged.slice(0, limit),
    totalMerged: merged.length,
  };
}
