/**
 * Go parser (dependency-free).
 *
 * Extracts imports (single and grouped, with aliases), exported top-level
 * identifiers (capitalised funcs, methods' receiver types, types, vars, consts)
 * and env vars read through os.Getenv / os.LookupEnv.
 *
 * Import `source` values are Go import paths; the resolver maps paths inside the
 * module (go.mod) to the .go files of that package directory.
 */

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, '$1');
}

export async function parseGo(content) {
  const symbols = {
    imports: [], exports: [], functions: [], classes: [], variables: [],
    interfaces: [], types: [], envVars: []
  };
  const clean = stripComments(content);
  const lines = clean.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    let m;

    if ((m = line.match(/^import\s+(?:([\w.]+)\s+)?"([^"]+)"/))) {
      symbols.imports.push({ source: m[2], items: [{ name: m[1] || m[2].split('/').pop(), type: 'namespace' }], line: lineNo, kind: 'go' });
      continue;
    }
    if (/^import\s*\(/.test(line)) {
      for (i = i + 1; i < lines.length && !/^\s*\)/.test(lines[i]); i++) {
        const im = lines[i].match(/^\s*(?:([\w.]+)\s+)?"([^"]+)"/);
        if (im) symbols.imports.push({ source: im[2], items: [{ name: im[1] || im[2].split('/').pop(), type: 'namespace' }], line: i + 1, kind: 'go' });
      }
      continue;
    }

    if ((m = line.match(/^func\s+(?:\(\s*\w*\s*\*?\s*(\w+)(?:\[[^\]]*\])?\s*\)\s*)?(\w+)\s*(?:\[[^\]]*\])?\(([^)]*)/))) {
      const receiver = m[1];
      const name = m[2];
      symbols.functions.push({
        name: receiver ? `${receiver}.${name}` : name,
        params: m[3].split(',').map(s => s.trim().split(/\s+/)[0]).filter(Boolean),
        line: lineNo
      });
      if (!receiver && /^[A-Z]/.test(name)) symbols.exports.push({ name, type: 'function', line: lineNo });
      continue;
    }
    if ((m = line.match(/^type\s+(\w+)\s+(struct|interface)?/))) {
      const name = m[1];
      if (m[2] === 'interface') symbols.interfaces.push({ name, line: lineNo });
      else symbols.classes.push({ name, methods: [], line: lineNo });
      if (/^[A-Z]/.test(name)) symbols.exports.push({ name, type: m[2] === 'interface' ? 'interface' : 'type', line: lineNo });
      continue;
    }
    if ((m = line.match(/^(?:var|const)\s+(\w+)/))) {
      symbols.variables.push({ name: m[1], line: lineNo });
      if (/^[A-Z]/.test(m[1])) symbols.exports.push({ name: m[1], type: 'variable', line: lineNo });
      continue;
    }
    if (/^(?:var|const)\s*\(/.test(line)) {
      for (i = i + 1; i < lines.length && !/^\s*\)/.test(lines[i]); i++) {
        const vm = lines[i].match(/^\s*(\w+)/);
        if (vm && vm[1] !== '_') {
          symbols.variables.push({ name: vm[1], line: i + 1 });
          if (/^[A-Z]/.test(vm[1])) symbols.exports.push({ name: vm[1], type: 'variable', line: i + 1 });
        }
      }
    }
  }

  // Attach methods to their receiver types
  for (const f of symbols.functions) {
    if (!f.name.includes('.')) continue;
    const [recv, method] = f.name.split('.');
    const cls = symbols.classes.find(c => c.name === recv);
    if (cls) cls.methods.push({ name: method, kind: 'method', static: false, line: f.line });
  }

  const env = new Set();
  for (const em of content.matchAll(/os\.(?:Getenv|LookupEnv)\(\s*"([A-Za-z_][A-Za-z0-9_]*)"/g)) env.add(em[1]);
  symbols.envVars = [...env];
  return symbols;
}
