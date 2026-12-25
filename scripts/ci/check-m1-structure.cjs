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
function fail(id, file) { errors.push(id + ':' + file); }
function walk(node, fn, context = '', depth = 0) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier'
    && ['FunctionExpression', 'ArrowFunctionExpression'].includes(node.init?.type)) {
    fn(node, context, depth);
    walk(node.id, fn, context, depth);
    walk(node.init, fn, node.id.name, depth + 1);
    return;
  }
  const isFn = /Function/.test(node.type) || node.type === 'ArrowFunctionExpression';
  const next = isFn ? (node.id?.name || '') : context;
  const nextDepth = isFn ? depth + 1 : depth;
  if (node.type) fn(node, next, nextDepth);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(x => walk(x, fn, next, nextDepth));
    else if (value && typeof value === 'object') walk(value, fn, next, nextDepth);
  }
}
function literalKey(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0]?.value?.cooked;
  return null;
}
function importedName(spec) {
  return spec.imported?.name ?? spec.imported?.value ?? null;
}
function hasJsonContentKey(arg) {
  if (!arg) return false;
  const raw = literalKey(arg);
  if (typeof raw !== 'string') return false;
  try {
    const parsed = JSON.parse(raw);
    const seen = new Set();
    const scan = (val) => {
      if (!val || typeof val !== 'object' || seen.has(val)) return false;
      seen.add(val);
      if (!Array.isArray(val) && Object.prototype.hasOwnProperty.call(val, 'content')) return true;
      return Object.values(val).some(scan);
    };
    return scan(parsed);
  } catch {
    return false;
  }
}
const RESTRICTED_MODULES = /^(node:)?(child_process|module)$/;
const PROCESS_MODULES = /^(node:)?process$/;
const ALLOWED_TOP_LEVEL_TRUNCATE = new Set(['loadFullCommitSubject', 'readFile', 'detachClippedUtf8']);
for (const file of files.sort()) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  const staticStrings = new Set(ast.body.filter(n => n.type === 'VariableDeclaration').flatMap(n => n.declarations)
    .filter(d => d.id.type === 'Identifier' && d.init?.type === 'Literal' && typeof d.init.value === 'string').map(d => d.id.name));
  const createCallAliases = new Set(['createCallToolResult']);
  const truncateAliases = new Set(['truncateUtf8']);
  const mcpRespNamespaces = new Set();
  const utf8Namespaces = new Set();
  const processNamespaces = new Set();
  const moduleNamespaces = new Set();
  const builtinAliases = new Set();
  const createRequireAliases = new Set(['createRequire']);
  // Pre-collect static import/export bindings so aliases declared below callers are checked (P3-01).
  for (const stmt of ast.body) {
    if ((stmt.type === 'ImportDeclaration' || stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportAllDeclaration') && stmt.source) {
      const mod = stmt.source.value;
      if (/^(node:)?module$/.test(mod || '')) {
        for (const s of stmt.specifiers || []) {
          if (s.type === 'ImportNamespaceSpecifier') moduleNamespaces.add(s.local.name);
          else if (importedName(s) === 'createRequire') createRequireAliases.add(s.local?.name || 'createRequire');
        }
      }
      if (PROCESS_MODULES.test(mod || '')) {
        for (const s of stmt.specifiers || []) {
          if (s.type === 'ImportNamespaceSpecifier') processNamespaces.add(s.local.name);
          else if (importedName(s) === 'getBuiltinModule') builtinAliases.add(s.local?.name || 'getBuiltinModule');
        }
      }
      if (stmt.type === 'ImportDeclaration') {
        for (const s of stmt.specifiers || []) {
          if (s.type === 'ImportNamespaceSpecifier') {
            if (mod === './mcp-response.mjs') mcpRespNamespaces.add(s.local.name);
            if (mod === './utf8.mjs') utf8Namespaces.add(s.local.name);
            continue;
          }
          const imp = importedName(s);
          if (imp === 'createCallToolResult') createCallAliases.add(s.local.name);
          if (imp === 'truncateUtf8') truncateAliases.add(s.local.name);
        }
      }
    }
  }
  walk(ast, (node, context, depth) => {
    const childProcess = value => /^(node:)?child_process$/.test(value || '');
    const isModuleSpec = value => /^(node:)?module$/.test(value || '');
    if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source) {
      const mod = node.source.value;
      if (childProcess(mod) && file !== 'lib/process-runtime.mjs') fail('SPLIT-1', file);
      if (isModuleSpec(mod)) {
        for (const s of node.specifiers || []) {
          if (s.type === 'ImportNamespaceSpecifier') moduleNamespaces.add(s.local.name);
          else if (importedName(s) === 'createRequire') {
            createRequireAliases.add(s.local?.name || 'createRequire');
            fail('SPLIT-1', file);
          }
        }
      }
      if (PROCESS_MODULES.test(mod || '')) {
        for (const s of node.specifiers || []) {
          if (s.type === 'ImportNamespaceSpecifier') processNamespaces.add(s.local.name);
          else if (importedName(s) === 'getBuiltinModule') {
            builtinAliases.add(s.local?.name || 'getBuiltinModule');
            fail('SPLIT-1', file);
          }
        }
      }
      if (node.type === 'ImportDeclaration') {
        for (const s of node.specifiers || []) {
          if (s.type === 'ImportNamespaceSpecifier') {
            if (mod === './mcp-response.mjs') mcpRespNamespaces.add(s.local.name);
            if (mod === './utf8.mjs') utf8Namespaces.add(s.local.name);
            continue;
          }
          const imp = importedName(s);
          if (imp === 'createCallToolResult') {
            createCallAliases.add(s.local.name);
            if (file !== 'lib/server.mjs') fail('SPLIT-2', file);
          }
          if (imp === 'truncateUtf8') truncateAliases.add(s.local.name);
          if (imp === 'clipSearchLine' && !(file === 'lib/response-budget.mjs' && mod === './line-clipping.mjs')) fail('SPLIT-3', file);
          if (imp === 'budgetSearchResponse' && !(file === 'lib/server.mjs' && mod === './response-budget.mjs')) fail('SPLIT-3', file);
        }
      }
    }
    if (node.type === 'ImportExpression') {
      const url = node.source.type === 'MemberExpression' && node.source.property.name === 'href' && node.source.object;
      const local = file === 'bin/mcp-server' && url?.type === 'NewExpression' && url.callee.name === 'URL' && ['../lib/server.mjs', '../lib/config.mjs', '../src/index.js'].includes(url.arguments[0]?.value);
      const srcVal = literalKey(node.source);
      if (!local && (srcVal === null || RESTRICTED_MODULES.test(srcVal)) && file !== 'lib/process-runtime.mjs') fail('SPLIT-1', file);
    }
    if (node.type === 'VariableDeclarator' && node.id?.type === 'ObjectPattern' && node.init) {
      const isDynMod = node.init.type === 'AwaitExpression' && node.init.argument?.type === 'ImportExpression'
        && isModuleSpec(literalKey(node.init.argument.source));
      const isDynProc = node.init.type === 'AwaitExpression' && node.init.argument?.type === 'ImportExpression'
        && PROCESS_MODULES.test(literalKey(node.init.argument.source) || '');
      for (const prop of node.id.properties) {
        const key = prop.key?.name ?? prop.key?.value;
        if ((isDynMod && key === 'createRequire') || (isDynProc && key === 'getBuiltinModule')) fail('SPLIT-1', file);
      }
    }
    if (node.type === 'CallExpression') {
      const callee = node.callee;
      const calleeName = callee.type === 'Identifier' ? callee.name : null;
      const propName = callee.type === 'MemberExpression' ? (callee.computed ? literalKey(callee.property) : callee.property?.name) : null;
      const objName = callee.type === 'MemberExpression' && callee.object?.type === 'Identifier' ? callee.object.name : null;
      if (calleeName === 'require' || createRequireAliases.has(calleeName) || builtinAliases.has(calleeName)
        || propName === 'createRequire' || propName === 'getBuiltinModule') {
        fail('SPLIT-1', file);
      }
      if (objName === 'JSON' && propName === 'parse' && hasJsonContentKey(node.arguments[0]) && file !== 'lib/mcp-response.mjs') {
        fail('SPLIT-2', file);
      }
      if ((truncateAliases.has(calleeName) || (objName && utf8Namespaces.has(objName) && propName === 'truncateUtf8'))
        && file === 'lib/server.mjs' && !(depth === 1 && ALLOWED_TOP_LEVEL_TRUNCATE.has(context))) {
        fail('SPLIT-3', file + ':' + (context || 'top-level'));
      }
      if ((createCallAliases.has(calleeName) || (objName && mcpRespNamespaces.has(objName) && propName === 'createCallToolResult'))
        && file !== 'lib/server.mjs') {
        fail('SPLIT-2', file);
      }
    }
    if (node.type === 'MemberExpression') {
      const propName = node.computed ? literalKey(node.property) : node.property?.name;
      if (propName === 'getBuiltinModule' || propName === 'createRequire') fail('SPLIT-1', file);
    }
    if (node.type === 'ObjectExpression') {
      const hasContent = node.properties.some(p => {
        const key = p.computed ? literalKey(p.key) : p.key?.name || p.key?.value;
        return key === 'content' || (p.computed && p.key?.type === 'Identifier' && staticStrings.has(p.key.name));
      });
      if (hasContent && file !== 'lib/mcp-response.mjs') fail('SPLIT-2', file);
    }
  });
  if (file === 'lib/server.mjs') {
    let outlets = 0;
    walk(ast, node => {
      if (node.type !== 'CallExpression') return;
      const callee = node.callee;
      const calleeName = callee.type === 'Identifier' ? callee.name : null;
      const objName = callee.type === 'MemberExpression' && callee.object?.type === 'Identifier' ? callee.object.name : null;
      const propName = callee.type === 'MemberExpression' ? (callee.computed ? literalKey(callee.property) : callee.property?.name) : null;
      if (createCallAliases.has(calleeName) || (objName && mcpRespNamespaces.has(objName) && propName === 'createCallToolResult')) outlets += 1;
    });
    if (outlets !== 1) fail('SPLIT-2:outlet-count', file);
  }
  if (!file.startsWith('lib/')) continue;
  for (let node of ast.body) {
    if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') node = node.declaration;
    if (!node) continue;
    const names = node.type === 'FunctionDeclaration' && node.id ? [node.id.name] : node.type === 'VariableDeclaration'
      ? node.declarations.filter(d => ['FunctionExpression', 'ArrowFunctionExpression'].includes(d.init?.type)).map(d => d.id.name) : [];
    for (const name of names) {
      if (['clipSearchLine', 'budgetSearchResponse'].includes(name)
        && !((name === 'clipSearchLine' && file === 'lib/line-clipping.mjs') || (name === 'budgetSearchResponse' && file === 'lib/response-budget.mjs'))) fail('SPLIT-3', file);
      if (!symbols.has(name)) symbols.set(name, []);
      symbols.get(name).push(file);
    }
  }
}
for (const [name, locations] of symbols) {
  if (locations.length < 2) continue;
  fail('SPLIT-4:' + name, locations.join(','));
}
if (errors.length) { console.error([...new Set(errors)].join('\n')); process.exitCode = 1; }
else console.log('M1_STRUCTURE_OK files=' + files.length);
