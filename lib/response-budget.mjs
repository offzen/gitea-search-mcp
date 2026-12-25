// SPDX-License-Identifier: Apache-2.0
import { clipSearchLine } from './line-clipping.mjs';
import { truncateUtf8 } from './utf8.mjs';

/** 截断到字节上限，并退掉残缺的 UTF-8 序列（**含孤立首字节**，否则切出半个汉字会漏 U+FFFD）。 */
export const SEARCH_STATUS_PRIORITY = Object.freeze({ error: 1, syncMoved: 2, repoUnmatched: 3, guardrail: 4, security: 5 });

function searchGuardrailNotice(tool, clipped, dropped, budget) {
  const guide = tool === 'search_code'
    ? '要全部命中请缩小 max_results、限定 repo，或用 files_only=true 只列文件后再 read_file；护栏上限可经 env GITEA_MAX_SEARCH_BYTES 调大。'
    : '要全部命中请缩小 max_results 或限定 repo；护栏上限可经 env GITEA_MAX_SEARCH_BYTES 调大。';
  return `⚠️ 输出护栏：截断 ${clipped} 行，省略 ${dropped} 项（预算 ${budget}B）。${guide}`;
}

export function budgetSearchResponse({ header, pre = [], units = [], post = [], tool, maxLineBytes = 2000 }, budget = 131072) {
  const counter = { clipped: 0 };
  const clipBlock = (text) => String(text).split('\n').map((line) => clipSearchLine(line, counter, maxLineBytes)).join('\n');
  const norm = (entry) => (typeof entry === 'string' ? { text: entry } : entry);
  const contextEntry = (e) => ({ ...e, text: e.wholeLine
    ? clipSearchLine(String(e.text), counter, maxLineBytes, true) : clipBlock(e.text) });
  const preE = pre.map(norm).map(contextEntry).filter((e) => e.text !== null);
  const postE = post.map(norm).map(contextEntry).filter((e) => e.text !== null);
  const rawUnits = units.map((u) => String(u)).filter((u) => u.trim().length > 0);
  const hasVisibleUnitContent = (u) => u.replace(/^[\s•]+/gm, '').trim().length > 0;
  const unitTexts = rawUnits.map((unit) => {
    const clipped = clipBlock(unit);
    // Keep the entire document label, including paths with spaces.
    const label = tool === 'search_docs' ? unit.split('\n', 1)[0] : null;
    return label && clipped.split('\n', 1)[0] !== label ? '' : clipped;
  }).filter(hasVisibleUnitContent);
  const bytes = (t) => Buffer.byteLength(t);
  const assemble = (headerText, preLines, unitLines, postLines, notice) => {
    const out = [];
    if (headerText !== null) out.push(headerText);
    out.push(...preLines, ...unitLines, ...postLines);
    if (notice !== null) out.push(notice);
    return out.join('\n');
  };

  // 全部放得下且没有截断任何行：原样输出，不加护栏提示。
  if (counter.clipped === 0) {
    const all = assemble(header(unitTexts.length).full, preE.map((e) => e.text), unitTexts, postE.map((e) => e.text), null);
    if (bytes(all) <= budget) return { text: all, kept: unitTexts.length, truncated: false };
  }

  // 需要护栏提示：它本身是 4 级状态行。
  const statusEntries = [...preE, ...postE].filter((e) => e.priority);
  const notice = { priority: SEARCH_STATUS_PRIORITY.guardrail, code: '⚠️ OUTPUT_TRUNCATED', text: null };
  statusEntries.push(notice);
  for (const e of statusEntries) e.state = 'full';
  let headerState = 'full';
  const maxUnits = unitTexts.length;
  const reservedNotice = searchGuardrailNotice(tool, counter.clipped, unitTexts.length, budget);
  const statusText = (e) => {
    if (e.state === 'omit') return null;
    if (e === notice) return e.state === 'full' ? reservedNotice : e.code;
    return e.state === 'full' ? e.text : e.code;
  };
  // 必保部分的字节数（不含结果单元和说明行）：每行加 1 个换行分隔，最后整体减 1。
  const headerText = (n) => (headerState === 'omit' ? null : header(n)[headerState]);
  // 首行按所有可能的 N（0…单元数）中最长的一种预留：位数和措辞（如“还有更多”）都可能随 N 变化。
  const headerMax = { full: 0, short: 0 };
  for (let n = 0; n <= maxUnits; n++) {
    const h = header(n);
    headerMax.full = Math.max(headerMax.full, bytes(h.full));
    headerMax.short = Math.max(headerMax.short, bytes(h.short));
  }
  const mandatoryCost = () => {
    let total = 0;
    let lines = 0;
    if (headerState !== 'omit') { total += headerMax[headerState]; lines += 1; }
    for (const e of statusEntries) {
      const t = statusText(e);
      if (t === null) continue;
      total += bytes(t); lines += 1;
    }
    return { total: total + Math.max(0, lines - 1), lines };
  };
  // 降级顺序：首行改短 → 状态行按优先级从低到高缩写为状态码 → 低优先级状态行（5..2）按优先级从低到高省略
  // → 去掉首行（此时已放不下任何结果单元，N 为 0）→ 最高优先级状态行（1），但至少留下优先级最高的一行，由最终的字节截断处理。
  const steps = [() => { headerState = 'short'; }];
  for (let p = 5; p >= 1; p--) {
    for (const e of statusEntries) if (e.priority === p) steps.push(() => { e.state = 'code'; });
  }
  for (let p = 5; p >= 2; p--) {
    for (const e of statusEntries) if (e.priority === p) steps.push(() => { e.state = 'omit'; });
  }
  steps.push(() => { headerState = 'omit'; });
  for (const e of statusEntries) if (e.priority === 1) steps.push(() => { e.state = 'omit'; });
  let cost = mandatoryCost();
  for (const step of steps) {
    if (cost.total <= budget || cost.lines <= 1) break;
    step();
    cost = mandatoryCost();
  }

  // 去掉了首行时不放入任何结果单元和说明行（没有首行就没有可见的 N）；之后若空间允许，恢复 N=0 的短首行。
  const headerless = headerState === 'omit';
  if (headerless && cost.total + bytes(header(0).short) + 1 <= budget) {
    headerState = 'short';
    cost = mandatoryCost();
  }
  // 结果单元按顺序整体放入（前缀语义）；放不下的单元连同其后的单元整体丢弃。
  let used = cost.total;
  const keptUnits = [];
  for (const u of headerless ? [] : unitTexts) {
    const add = bytes(u) + 1;
    if (used + add > budget) break;
    keptUnits.push(u);
    used += add;
  }
  // 说明行：剩余预算放得下就保留，放不下就省略。
  const keepContext = new Set();
  for (const e of headerless ? [] : [...preE, ...postE]) {
    if (e.priority) continue;
    const add = bytes(e.text) + 1;
    if (used + add > budget) continue;
    keepContext.add(e);
    used += add;
  }
  const kept = keptUnits.length;
  const dropped = unitTexts.length - kept;
  const realNotice = notice.state === 'full' ? searchGuardrailNotice(tool, counter.clipped, dropped, budget) : statusText(notice);
  const lineOf = (e) => (e.priority ? statusText(e) : (keepContext.has(e) ? e.text : null));
  const text = assemble(
    headerText(kept),
    preE.map(lineOf).filter((t) => t !== null),
    keptUnits,
    postE.map(lineOf).filter((t) => t !== null),
    realNotice,
  );
  if (bytes(text) <= budget) return { text, kept, truncated: true };
  // 字节上限是硬承诺：连状态码都放不下时（此时只剩一行状态，没有结果单元），按 UTF-8 字符边界截断。
  const mandatoryOnly = assemble(
    headerText(0),
    preE.filter((e) => e.priority).map(statusText).filter((t) => t !== null),
    [],
    postE.filter((e) => e.priority).map(statusText).filter((t) => t !== null),
    statusText(notice),
  );
  // lastResort 供测试断言：正确预留时，只有剩一行状态才会走到这里。
  return { text: truncateUtf8(mandatoryOnly, budget).toString('utf8'), kept: 0, truncated: true, lastResort: true };
}
