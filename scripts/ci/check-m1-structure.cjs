#!/usr/bin/env node
// Development-only parser: Node's bundled Acorn, exposed explicitly by the gate.
// Parser failure is an infrastructure error and cannot count as a mutation kill.
const fs = require('node:fs');
const path = require('node:path');
const { parse } = require('internal/deps/acorn/acorn/dist/acorn');
const root = path.resolve(__dirname, '../..');
const files = [];
function inventory(dir, ext) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = dir + '/' + entry.name;
    if (entry.isDirectory()) inventory(file, ext);
    else if (file.endsWith(ext)) files.push(file);
  }
}
inventory('lib', '.mjs'); inventory('src', '.js'); files.push('bin/mcp-server');
const symbols = new Map();
const errors = [];
const split = process.argv.includes('--split');
function fail(id, file) { errors.push(id + ':' + file); }
function walk(node, fn, context = '') {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier'
    && ['FunctionExpression', 'ArrowFunctionExpression'].includes(node.init?.type)) {
    fn(node, context);
    walk(node.id, fn, context);
    walk(node.init, fn, node.id.name);
    return;
  }
  let next = context;
  if (/Function/.test(node.type) || node.type === 'ArrowFunctionExpression') {
    next = node.id?.name || (node.type === 'ArrowFunctionExpression' && node.parentName) || context;
  }
  if (node.type) fn(node, next);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(x => walk(x, fn, next));
    else if (value && typeof value === 'object') walk(value, fn, next);
  }
}
function literalKey(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0]?.value?.cooked;
  return null;
}
for (const file of files.sort()) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  const staticStrings = new Set(ast.body.filter(n => n.type === 'VariableDeclaration').flatMap(n => n.declarations)
    .filter(d => d.id.type === 'Identifier' && d.init?.type === 'Literal' && typeof d.init.value === 'string').map(d => d.id.name));
  walk(ast, (node, context) => {
    const childProcess = value => /^(node:)?child_process$/.test(value || '');
    if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source) {
      if (childProcess(node.source.value) && file !== 'lib/process-runtime.mjs') fail('SPLIT-1', file);
      if (/^(node:)?module$/.test(node.source.value) && node.specifiers?.some(s => s.imported?.name === 'createRequire' || s.imported?.value === 'createRequire')) fail('SPLIT-1', file);
    }
    if (node.type === 'ImportExpression') {
      const url = node.source.type === 'MemberExpression' && node.source.property.name === 'href' && node.source.object;
      const local = file === 'bin/mcp-server' && url?.type === 'NewExpression' && url.callee.name === 'URL' && ['../lib/server.mjs', '../lib/config.mjs', '../src/index.js'].includes(url.arguments[0]?.value);
      if (!local && (node.source.type !== 'Literal' || childProcess(node.source.value)) && file !== 'lib/process-runtime.mjs') fail('SPLIT-1', file);
    }
    if (node.type === 'CallExpression' && (node.callee.name === 'require' || node.callee.name === 'createRequire' || node.callee.property?.name === 'createRequire' || node.callee.property?.name === 'getBuiltinModule')) fail('SPLIT-1', file);
    if (node.type === 'MemberExpression' && node.property?.name === 'getBuiltinModule') fail('SPLIT-1', file);
    if (node.type === 'ObjectExpression') {
      const hasContent = node.properties.some(p => {
        const key = p.computed ? literalKey(p.key) : p.key?.name || p.key?.value;
        return key === 'content' || (p.computed && p.key?.type === 'Identifier' && staticStrings.has(p.key.name));
      });
      if (hasContent && file !== 'lib/mcp-response.mjs') fail('SPLIT-2', file);
    }
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'truncateUtf8'
      && file === 'lib/server.mjs' && !['loadFullCommitSubject', 'readFile', 'detachClippedUtf8'].includes(context)) fail('SPLIT-3', file + ':' + (context || 'top-level'));
    if (node.type === 'ImportDeclaration' && node.specifiers.some(s => ['clipSearchLine', 'budgetSearchResponse'].includes(s.imported?.name))) {
      const good = node.specifiers.every(s => {
        if (s.imported?.name === 'clipSearchLine') return file === 'lib/response-budget.mjs' && node.source.value === './line-clipping.mjs';
        if (s.imported?.name === 'budgetSearchResponse') return file === 'lib/server.mjs' && node.source.value === './response-budget.mjs';
        return true;
      });
      if (!good) fail('SPLIT-3', file);
    }
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'createCallToolResult' && file !== 'lib/server.mjs') fail('SPLIT-2', file);
  });
  if (file === 'lib/server.mjs') {
    const outlets = [];
    walk(ast, node => { if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'createCallToolResult') outlets.push(node); });
    if (outlets.length !== 1) fail('SPLIT-2:outlet-count', file);
  }
  if (!file.startsWith('lib/')) continue;
  for (let node of ast.body) {
    if (node.type === 'ExportNamedDeclaration') node = node.declaration;
    if (!node) continue;
    const names = node.type === 'FunctionDeclaration' ? [node.id.name] : node.type === 'VariableDeclaration'
      ? node.declarations.filter(d => ['FunctionExpression', 'ArrowFunctionExpression'].includes(d.init?.type)).map(d => d.id.name) : [];
    for (const name of names) {
      if (['clipSearchLine', 'budgetSearchResponse'].includes(name)
        && !((name === 'clipSearchLine' && file === 'lib/line-clipping.mjs') || (name === 'budgetSearchResponse' && file === 'lib/response-budget.mjs'))) fail('SPLIT-3', file);
      if (!symbols.has(name)) symbols.set(name, []);
      symbols.get(name).push(file);
    }
  }
}
// Only the split checkpoint retains these two identical legacy URL validators until I-2.
const splitException = { assertSafeEndpointUrl: ['lib/vector-embed.mjs', 'lib/vector-store.mjs'] };
for (const [name, locations] of symbols) {
  if (locations.length < 2) continue;
  const allowed = split && JSON.stringify(locations) === JSON.stringify(splitException[name]);
  if (!allowed) fail('SPLIT-4:' + name, locations.join(','));
}
if (errors.length) { console.error([...new Set(errors)].join('\n')); process.exitCode = 1; }
else console.log('M1_STRUCTURE_OK files=' + files.length);
