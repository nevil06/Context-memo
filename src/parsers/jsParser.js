/**
 * JavaScript/TypeScript AST Parser
 * Uses Babel parser for accurate symbol extraction.
 *
 * Handles: ESM imports/exports, re-exports (`export * from`, `export {a} from`),
 * dynamic `import()`, CommonJS `require()` / `module.exports` / `exports.x`,
 * and TypeScript interfaces, type aliases, enums and namespaces.
 *
 * Import `source` values are the RAW specifiers as written in the code; path
 * resolution against the project file set is done by analysis/importResolver.js.
 */

import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';

const traverse = traverseModule.default || traverseModule;

function pluginsFor(filePath) {
  const ext = (filePath.match(/\.[^.]+$/) || [''])[0].toLowerCase();
  const common = ['decorators-legacy', 'classProperties', 'dynamicImport', 'exportDefaultFrom',
    'importAttributes', 'topLevelAwait'];
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return [...common, 'typescript'];
  if (ext === '.tsx') return [...common, 'typescript', 'jsx'];
  return [...common, 'jsx'];
}

function parseAst(content, filePath) {
  const base = { errorRecovery: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true };
  const attempts = [
    { ...base, sourceType: 'module', plugins: pluginsFor(filePath) },
    { ...base, sourceType: 'script', plugins: pluginsFor(filePath) },
    // .js files that are really TypeScript/Flow-free JSX etc.
    { ...base, sourceType: 'module', plugins: ['typescript', 'jsx', 'decorators-legacy', 'importAttributes'] }
  ];
  let lastError;
  for (const opts of attempts) {
    try {
      return parse(content, opts);
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Failed to parse: ${lastError?.message}`);
}

const nameOf = (node) => (node ? (node.type === 'StringLiteral' ? node.value : node.name) : undefined);

/** Collect binding names from a destructuring pattern. */
function patternNames(pattern, out = []) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern.name); break;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') patternNames(prop.argument, out);
        else patternNames(prop.value, out);
      }
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements) patternNames(el, out);
      break;
    case 'AssignmentPattern': patternNames(pattern.left, out); break;
    case 'RestElement': patternNames(pattern.argument, out); break;
    default: break;
  }
  return out;
}

/**
 * Parse JavaScript/TypeScript file
 * @param {string} content - Source code
 * @param {string} filePath - File path
 * @returns {Object} Extracted symbols
 */
export async function parseJavaScript(content, filePath) {
  const symbols = {
    imports: [],
    exports: [],
    functions: [],
    classes: [],
    variables: [],
    interfaces: [],
    types: [],
    envVars: []
  };

  const ast = parseAst(content, filePath);
  const exportNames = new Set();
  const addExport = (name, type, line) => {
    const key = type === 'default' ? `default:${name}` : name;
    if (!name || exportNames.has(key)) return;
    exportNames.add(key);
    symbols.exports.push({ name, type, line: line || 0 });
  };
  const addImport = (source, items, line, kind = 'static') => {
    if (typeof source !== 'string') return;
    symbols.imports.push({ source, items, line: line || 0, kind });
  };
  const envSet = new Set();
  const addEnv = (name) => {
    if (name && /^[A-Z_][A-Z0-9_]*$/.test(name) && !envSet.has(name)) {
      envSet.add(name);
      symbols.envVars.push(name);
    }
  };

  traverse(ast, {
    ImportDeclaration(p) {
      const node = p.node;
      const items = [];
      for (const s of node.specifiers) {
        if (s.type === 'ImportDefaultSpecifier') items.push({ name: s.local.name, type: 'default' });
        else if (s.type === 'ImportNamespaceSpecifier') items.push({ name: s.local.name, type: 'namespace' });
        else if (s.type === 'ImportSpecifier') items.push({ name: s.local.name, imported: nameOf(s.imported), type: 'named' });
      }
      addImport(node.source.value, items, node.loc?.start.line, node.importKind === 'type' ? 'type' : 'static');
    },

    ExportNamedDeclaration(p) {
      const node = p.node;
      const line = node.loc?.start.line;
      if (node.declaration) extractExportedDeclaration(node.declaration, addExport);
      for (const s of node.specifiers || []) {
        const exported = nameOf(s.exported);
        if (s.type === 'ExportNamespaceSpecifier') addExport(exported, 'namespace', line);
        else if (s.type === 'ExportDefaultSpecifier') addExport(exported, 'default', line);
        else addExport(exported, exported === 'default' ? 'default' : 'named', line);
      }
      if (node.source) {
        const items = (node.specifiers || []).map(s => ({ name: nameOf(s.exported), imported: nameOf(s.local), type: 'reexport' }));
        addImport(node.source.value, items, line, 'reexport');
      }
    },

    ExportAllDeclaration(p) {
      const node = p.node;
      addImport(node.source.value, [{ name: '*', type: 'reexport' }], node.loc?.start.line, 'reexport');
    },

    ExportDefaultDeclaration(p) {
      const decl = p.node.declaration;
      const line = p.node.loc?.start.line;
      if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) addExport(decl.id.name, 'default', line);
      else if (decl.type === 'Identifier') addExport(decl.name, 'default', line);
      else addExport('default', 'default', line);
    },

    TSExportAssignment(p) {
      const expr = p.node.expression;
      addExport(expr.type === 'Identifier' ? expr.name : 'default', 'default', p.node.loc?.start.line);
    },

    CallExpression(p) {
      const node = p.node;
      const arg = node.arguments[0];
      const isStr = arg && (arg.type === 'StringLiteral' || (arg.type === 'TemplateLiteral' && arg.expressions.length === 0));
      const spec = isStr ? (arg.type === 'StringLiteral' ? arg.value : arg.quasis[0].value.cooked) : null;

      // Dynamic import()
      if (node.callee.type === 'Import' && spec) {
        addImport(spec, [], node.loc?.start.line, 'dynamic');
        return;
      }
      // CommonJS require()
      if (node.callee.type === 'Identifier' && node.callee.name === 'require' && spec && !p.scope.hasBinding('require')) {
        const items = [];
        const parent = p.parentPath;
        if (parent.isVariableDeclarator() && parent.node.init === node) {
          const id = parent.node.id;
          if (id.type === 'Identifier') items.push({ name: id.name, type: 'default' });
          else if (id.type === 'ObjectPattern') {
            for (const prop of id.properties) {
              if (prop.type === 'ObjectProperty') {
                const local = patternNames(prop.value)[0];
                items.push({ name: local, imported: nameOf(prop.key), type: 'named' });
              }
            }
          }
        } else if (parent.isMemberExpression() && parent.node.object === node && !parent.node.computed) {
          items.push({ name: parent.node.property.name, imported: parent.node.property.name, type: 'named' });
        }
        addImport(spec, items, node.loc?.start.line, 'require');
      }
      // os-style env lookups in JS are rare; process.env handled in MemberExpression
    },

    AssignmentExpression(p) {
      const { left, right } = p.node;
      if (left.type !== 'MemberExpression') return;
      const line = p.node.loc?.start.line;
      // Only consider top-level (program-scope) CommonJS export assignments
      if (p.scope.block.type !== 'Program') return;
      const obj = left.object;
      const prop = left.computed ? (left.property.type === 'StringLiteral' ? left.property.value : null) : left.property.name;

      const isModuleExports = (n) => n.type === 'MemberExpression' && n.object.type === 'Identifier' &&
        n.object.name === 'module' && !n.computed && n.property.name === 'exports';

      if (obj.type === 'Identifier' && obj.name === 'module' && prop === 'exports') {
        // module.exports = ...
        if (right.type === 'ObjectExpression') {
          for (const pr of right.properties) {
            if ((pr.type === 'ObjectProperty' || pr.type === 'ObjectMethod') && !pr.computed) addExport(nameOf(pr.key), 'cjs', line);
          }
        } else if (right.type === 'Identifier') {
          addExport(right.name, 'default', line);
        } else if ((right.type === 'FunctionExpression' || right.type === 'ClassExpression') && right.id) {
          addExport(right.id.name, 'default', line);
        } else {
          addExport('default', 'default', line);
        }
      } else if (((obj.type === 'Identifier' && obj.name === 'exports' && !p.scope.hasBinding('exports')) || isModuleExports(obj)) && prop) {
        // exports.foo = ... / module.exports.foo = ...
        addExport(prop, 'cjs', line);
      }
    },

    MemberExpression(p) {
      // process.env.FOO / process.env['FOO'] / import.meta.env.FOO
      const node = p.node;
      const obj = node.object;
      const isProcessEnv = obj.type === 'MemberExpression' && !obj.computed &&
        obj.object.type === 'Identifier' && obj.object.name === 'process' && obj.property.name === 'env';
      const isImportMetaEnv = obj.type === 'MemberExpression' && !obj.computed &&
        obj.object.type === 'MetaProperty' && obj.property.name === 'env';
      if (isProcessEnv || isImportMetaEnv) {
        if (!node.computed) addEnv(node.property.name);
        else if (node.property.type === 'StringLiteral') addEnv(node.property.value);
      }
    },

    VariableDeclarator(p) {
      const node = p.node;
      // const { FOO, BAR } = process.env
      if (node.id.type === 'ObjectPattern' && node.init && node.init.type === 'MemberExpression' &&
          !node.init.computed && node.init.object.type === 'Identifier' && node.init.object.name === 'process' &&
          node.init.property.name === 'env') {
        for (const prop of node.id.properties) {
          if (prop.type === 'ObjectProperty') addEnv(nameOf(prop.key));
        }
      }
      if (node.id.type === 'Identifier' && node.init &&
          (node.init.type === 'ArrowFunctionExpression' || node.init.type === 'FunctionExpression')) {
        symbols.functions.push({
          name: node.id.name,
          params: node.init.params.map(getParamName),
          async: node.init.async,
          arrow: node.init.type === 'ArrowFunctionExpression',
          line: node.loc?.start.line || 0
        });
      } else if (p.scope.block.type === 'Program') {
        for (const name of patternNames(node.id)) {
          symbols.variables.push({ name, line: node.loc?.start.line || 0 });
        }
      }
    },

    FunctionDeclaration(p) {
      const node = p.node;
      if (node.id) {
        symbols.functions.push({
          name: node.id.name,
          params: node.params.map(getParamName),
          async: node.async,
          generator: node.generator,
          line: node.loc?.start.line || 0
        });
      }
    },

    'ClassDeclaration|ClassExpression'(p) {
      const node = p.node;
      const name = node.id?.name || (p.parentPath.isVariableDeclarator() ? p.parentPath.node.id.name : null);
      if (!name) return;
      const methods = [];
      for (const item of node.body.body) {
        if (['ClassMethod', 'ClassProperty', 'ClassPrivateMethod', 'ClassPrivateProperty', 'TSDeclareMethod'].includes(item.type)) {
          const keyName = item.key?.type === 'PrivateName' ? `#${item.key.id.name}` : (item.key?.name ?? item.key?.value);
          methods.push({ name: keyName, kind: item.kind || 'property', static: !!item.static, line: item.loc?.start.line || 0 });
        }
      }
      symbols.classes.push({ name, methods, superClass: node.superClass?.name || null, line: node.loc?.start.line || 0 });
    },

    TSInterfaceDeclaration(p) {
      symbols.interfaces.push({ name: p.node.id.name, line: p.node.loc?.start.line || 0 });
    },

    TSTypeAliasDeclaration(p) {
      symbols.types.push({ name: p.node.id.name, line: p.node.loc?.start.line || 0 });
    },

    TSEnumDeclaration(p) {
      symbols.types.push({ name: p.node.id.name, kind: 'enum', line: p.node.loc?.start.line || 0 });
    }
  });

  return symbols;
}

/**
 * Extract names from an exported declaration
 */
function extractExportedDeclaration(decl, addExport) {
  const line = decl.loc?.start.line;
  switch (decl.type) {
    case 'FunctionDeclaration':
    case 'TSDeclareFunction':
      if (decl.id) addExport(decl.id.name, 'function', line);
      break;
    case 'ClassDeclaration':
      if (decl.id) addExport(decl.id.name, 'class', line);
      break;
    case 'VariableDeclaration':
      for (const d of decl.declarations) {
        for (const name of patternNames(d.id)) addExport(name, 'variable', line);
      }
      break;
    case 'TSInterfaceDeclaration':
      addExport(decl.id.name, 'interface', line);
      break;
    case 'TSTypeAliasDeclaration':
      addExport(decl.id.name, 'type', line);
      break;
    case 'TSEnumDeclaration':
      addExport(decl.id.name, 'enum', line);
      break;
    case 'TSModuleDeclaration':
      if (decl.id) addExport(nameOf(decl.id), 'namespace', line);
      break;
    default:
      break;
  }
}

/**
 * Get parameter name from AST node
 */
function getParamName(param) {
  if (param.type === 'Identifier') return param.name;
  if (param.type === 'RestElement' && param.argument.type === 'Identifier') return `...${param.argument.name}`;
  if (param.type === 'AssignmentPattern' && param.left.type === 'Identifier') return param.left.name;
  if (param.type === 'TSParameterProperty') return getParamName(param.parameter);
  if (param.type === 'ObjectPattern') return '{...}';
  if (param.type === 'ArrayPattern') return '[...]';
  return 'unknown';
}
