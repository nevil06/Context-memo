/**
 * Python parser (dependency-free, line-based).
 *
 * Extracts:
 *  - imports: `import a.b as c`, `from .x import y`, `from pkg import (a, b)` (multi-line)
 *  - exports: `__all__` when declared, otherwise all public (non-underscore) top-level
 *    functions, classes and assigned names
 *  - functions/classes with line numbers, env vars (os.environ / os.getenv)
 *
 * Import `source` values are dotted module specifiers (relative ones keep their
 * leading dots); resolution happens in analysis/importResolver.js.
 */

/** Blank out string/comment content while preserving line structure. */
function stripStringsAndComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    // Triple-quoted strings (docstrings) -> keep newlines only
    if ((ch === '"' || ch === "'") && src.slice(i, i + 3) === ch.repeat(3)) {
      const q = ch.repeat(3);
      const end = src.indexOf(q, i + 3);
      const stop = end === -1 ? n : end + 3;
      out += q + src.slice(i + 3, stop - 3).replace(/[^\n]/g, ' ') + (end === -1 ? '' : q);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && src[j] !== ch && src[j] !== '\n') {
        if (src[j] === '\\') j++;
        j++;
      }
      // keep short single-line strings intact (needed for os.getenv("X") and __all__)
      out += src.slice(i, Math.min(j + 1, n));
      i = j + 1;
      continue;
    }
    if (ch === '#') {
      while (i < n && src[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export async function parsePython(content, filePath) {
  const symbols = {
    imports: [], exports: [], functions: [], classes: [], variables: [],
    interfaces: [], types: [], envVars: []
  };

  const clean = stripStringsAndComments(content);
  const lines = clean.split('\n');

  // Join parenthesised / backslash-continued import statements
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const lineNo = i + 1;
    const trimmed = line.trim();

    if (/^(from\s+\S+\s+import|import)\b/.test(trimmed)) {
      let stmt = trimmed;
      if (stmt.includes('(') && !stmt.includes(')')) {
        while (i + 1 < lines.length && !lines[i].includes(')')) {
          i++;
          stmt += ' ' + lines[i].trim();
        }
      }
      while (stmt.endsWith('\\') && i + 1 < lines.length) {
        i++;
        stmt = stmt.slice(0, -1) + ' ' + lines[i].trim();
      }
      stmt = stmt.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();

      let m;
      if ((m = stmt.match(/^from\s+(\.*[\w.]*)\s+import\s+(.+)$/))) {
        const module = m[1];
        const names = m[2].split(',').map(s => s.trim()).filter(Boolean);
        const items = names.map(n => {
          const [imported, local] = n.split(/\s+as\s+/);
          return { name: (local || imported).trim(), imported: imported.trim(), type: imported.trim() === '*' ? 'namespace' : 'named' };
        });
        symbols.imports.push({ source: module, items, line: lineNo, kind: 'python' });
      } else if ((m = stmt.match(/^import\s+(.+)$/))) {
        for (const part of m[1].split(',')) {
          const [mod, alias] = part.trim().split(/\s+as\s+/);
          if (!mod) continue;
          symbols.imports.push({
            source: mod.trim(),
            items: [{ name: (alias || mod.split('.')[0]).trim(), type: 'namespace' }],
            line: lineNo,
            kind: 'python'
          });
        }
      }
      continue;
    }

    // Top-level definitions only for exports (no indentation)
    let m;
    if ((m = line.match(/^(async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)/))) {
      symbols.functions.push({
        name: m[2],
        params: m[3].split(',').map(s => s.trim().split(/[:=]/)[0].trim()).filter(Boolean),
        async: !!m[1],
        line: lineNo
      });
    } else if ((m = line.match(/^class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/))) {
      const methods = [];
      let bodyIndent = null;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (l.trim() === '') continue;
        if (!/^\s/.test(l)) break; // dedent: class body ended
        const indent = l.match(/^\s*/)[0].length;
        if (bodyIndent === null) bodyIndent = indent;
        if (indent !== bodyIndent) continue; // nested function, not a method
        const mm = l.match(/^\s+(async\s+)?def\s+([A-Za-z_]\w*)/);
        if (mm) methods.push({ name: mm[2], kind: 'method', static: false, line: j + 1 });
      }
      symbols.classes.push({ name: m[1], methods, superClass: m[2] ? m[2].split(',')[0].trim() : null, line: lineNo });
    } else if ((m = line.match(/^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/))) {
      symbols.variables.push({ name: m[1], line: lineNo });
    }
  }

  // Env vars: os.environ["X"], os.environ.get("X"), os.getenv("X"), environ["X"]
  const envRe = /(?:os\.)?(?:environ\s*\[\s*|environ\.get\(\s*|getenv\(\s*)["']([A-Z_][A-Z0-9_]*)["']/g;
  const envSet = new Set();
  let em;
  while ((em = envRe.exec(clean))) envSet.add(em[1]);
  symbols.envVars = [...envSet];

  // Exports: __all__ wins when declared
  const allMatch = clean.match(/^__all__\s*(?::[^=]+)?=\s*[[(]([\s\S]*?)[\])]/m);
  if (allMatch) {
    const names = [...allMatch[1].matchAll(/["']([A-Za-z_]\w*)["']/g)].map(x => x[1]);
    for (const name of names) symbols.exports.push({ name, type: 'named', line: 0 });
  } else {
    const seen = new Set();
    const add = (name, type, line) => {
      if (name.startsWith('_') || seen.has(name)) return;
      seen.add(name);
      symbols.exports.push({ name, type, line });
    };
    for (const f of symbols.functions) add(f.name, 'function', f.line);
    for (const c of symbols.classes) add(c.name, 'class', c.line);
    for (const v of symbols.variables) add(v.name, 'variable', v.line);
    symbols.exports.sort((a, b) => a.line - b.line);
  }

  return symbols;
}
