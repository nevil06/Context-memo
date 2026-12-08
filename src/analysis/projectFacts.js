/**
 * Deterministic project facts.
 *
 * Everything here is computed directly from files on disk so it is verifiable
 * and never hallucinated: project name/description, entry points, environment
 * variables (with where they are read), stack & dependencies, run scripts and
 * TODO/FIXME markers.
 */

import fs from 'fs';
import path from 'path';

const posix = path.posix;

// Well-known packages -> human-readable framework names
const FRAMEWORKS = {
  react: 'React', 'react-dom': 'React', next: 'Next.js', vue: 'Vue', nuxt: 'Nuxt', svelte: 'Svelte',
  '@sveltejs/kit': 'SvelteKit', '@angular/core': 'Angular', 'solid-js': 'SolidJS', astro: 'Astro',
  '@remix-run/react': 'Remix', express: 'Express', fastify: 'Fastify', koa: 'Koa', '@nestjs/core': 'NestJS',
  hono: 'Hono', 'socket.io': 'Socket.IO', graphql: 'GraphQL', '@apollo/server': 'Apollo Server',
  prisma: 'Prisma', '@prisma/client': 'Prisma', mongoose: 'Mongoose', sequelize: 'Sequelize', typeorm: 'TypeORM',
  'drizzle-orm': 'Drizzle ORM', knex: 'Knex', pg: 'PostgreSQL (pg)', mysql2: 'MySQL', sqlite3: 'SQLite',
  'better-sqlite3': 'SQLite', redis: 'Redis', ioredis: 'Redis', electron: 'Electron', 'react-native': 'React Native',
  expo: 'Expo', tailwindcss: 'Tailwind CSS', vite: 'Vite', webpack: 'webpack', jest: 'Jest', vitest: 'Vitest',
  mocha: 'Mocha', '@playwright/test': 'Playwright', cypress: 'Cypress', typescript: 'TypeScript',
  commander: 'Commander.js', yargs: 'yargs', '@babel/parser': 'Babel parser', openai: 'OpenAI SDK',
  '@anthropic-ai/sdk': 'Anthropic SDK', '@google/generative-ai': 'Google Generative AI SDK', '@google/genai': 'Google GenAI SDK',
  stripe: 'Stripe', firebase: 'Firebase', '@supabase/supabase-js': 'Supabase', zod: 'Zod', axios: 'axios',
  // Python
  django: 'Django', flask: 'Flask', fastapi: 'FastAPI', starlette: 'Starlette', sqlalchemy: 'SQLAlchemy',
  pydantic: 'Pydantic', celery: 'Celery', pandas: 'pandas', numpy: 'NumPy', torch: 'PyTorch',
  tensorflow: 'TensorFlow', 'scikit-learn': 'scikit-learn', pytest: 'pytest', requests: 'requests',
  httpx: 'httpx', click: 'Click', typer: 'Typer', uvicorn: 'Uvicorn', gunicorn: 'Gunicorn', streamlit: 'Streamlit',
  langchain: 'LangChain', 'google-generativeai': 'Google Generative AI SDK', boto3: 'AWS SDK (boto3)',
  // Go
  'github.com/gin-gonic/gin': 'Gin', 'github.com/go-chi/chi/v5': 'chi', 'github.com/labstack/echo/v4': 'Echo',
  'github.com/gofiber/fiber/v2': 'Fiber', 'github.com/jackc/pgx/v5': 'pgx (PostgreSQL)', 'gorm.io/gorm': 'GORM',
  'github.com/redis/go-redis/v9': 'go-redis', 'github.com/spf13/cobra': 'Cobra', 'google.golang.org/grpc': 'gRPC'
};

const LANGUAGE_NAMES = {
  javascript: 'JavaScript', typescript: 'TypeScript', python: 'Python', go: 'Go', rust: 'Rust', java: 'Java',
  kotlin: 'Kotlin', csharp: 'C#', ruby: 'Ruby', php: 'PHP', swift: 'Swift', dart: 'Dart', cpp: 'C++', c: 'C',
  scala: 'Scala', vue: 'Vue SFC', svelte: 'Svelte', shell: 'Shell'
};

// A statement that marks a function body as not implemented
const STUB_MARKERS = [
  /\bthrow\s+(?:new\s+)?\w*Error\(\s*[`'"][^`'"]*\b(?:not\s+(?:yet\s+)?implemented|unimplemented|todo|stub|coming soon)\b/i,
  /\braise\s+NotImplementedError\b/,
  /\bpanic\(\s*"[^"]*\b(?:not\s+(?:yet\s+)?implemented|unimplemented|todo)\b/i,
  /\b(?:todo|unimplemented)!\(/,
  /\bthrow\s+new\s+(?:UnsupportedOperationException|NotImplementedException|NotImplementedError)\b/
];

/** Language-agnostic function header: returns the declared name or null */
function functionNameAt(line) {
  const pats = [
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/,
    /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
    /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/,
    /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
    /^\s*(?:public|private|protected|static|async|override|\s)*\s*(?:[\w<>[\],\s]+\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[\w<>[\]|, ]+)?\s*\{\s*$/
  ];
  for (const re of pats) {
    const m = line.match(re);
    if (m && !['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else'].includes(m[1])) return m[1];
  }
  return null;
}

/**
 * Functions whose body is a "not implemented" placeholder. A function counts as
 * a stub when such a marker appears within the first few statements of its body.
 * @returns {Array<{file, function, line}>}
 */
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|__mocks__|fixtures?|testdata)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+$/;
// Messages that describe a deliberate design, not unfinished work
const NOT_A_STUB_MSG = /subclass|must (?:provide|implement|override|define|be implemented)|should (?:be )?(?:implement|override)|abstract|override|doesn't provide|does not provide|not supported|unsupported|does not support|doesn't support|cannot be|can't be|read-?only|not allowed|intentionally|\buse\s+[\w.]+|\binstead\b/i;

export function detectStubs(files, graph) {
  const stubs = [];
  // Names defined more than once are polymorphic (a base method overridden elsewhere): not stubs
  const defCount = new Map();
  const inc = (n) => n && defCount.set(String(n).replace(/^#/, ''), (defCount.get(String(n).replace(/^#/, '')) || 0) + 1);
  for (const n of graph?.nodes || []) {
    for (const f of n.functions || []) inc(f.name);
    for (const c of n.classes || []) for (const m of c.methods || []) inc(m.name);
  }
  for (const file of files.code || []) {
    const text = file.fullContent || '';
    if (TEST_PATH.test(file.path)) continue;
    if (!STUB_MARKERS.some(re => re.test(text))) continue;
    const lines = text.split('\n');
    const node = graph?.nodes?.find(n => n.file === file.path);
    const known = [];
    for (const f of node?.functions || []) if (f.line) known.push({ name: f.name, line: f.line });
    for (const c of node?.classes || []) for (const m of c.methods || []) if (m.line) known.push({ name: String(m.name).replace(/^#/, ''), line: m.line });
    for (let i = 0; i < lines.length; i++) {
      if (!STUB_MARKERS.some(re => re.test(lines[i]))) continue;
      // Nearest enclosing declaration within 6 lines above (body = marker + optional comments)
      let name = null;
      let declLine = 0;
      const fromParser = known.filter(k => k.line <= i + 1 && i + 1 - k.line <= 6).sort((a, b) => b.line - a.line)[0];
      if (fromParser) {
        name = fromParser.name;
        declLine = fromParser.line;
      } else {
        for (let j = i; j >= Math.max(0, i - 6); j--) {
          const n = functionNameAt(lines[j]);
          if (n) {
            name = n;
            declLine = j + 1;
            break;
          }
        }
      }
      if (!name) continue;
      // Everything between the declaration and the marker must be comments / blank / docstrings
      const between = lines.slice(declLine, i).filter(l => l.trim() && !/^\s*(\/\/|#|\*|\/\*|"""|'''|"[^"]*"$|'[^']*'$)/.test(l));
      if (between.length > 1) continue;
      // message may span a few lines: raise NotImplementedError(\n "subclasses must ..."\n)
      const message = lines.slice(i, i + 4).join(' ');
      if (NOT_A_STUB_MSG.test(message)) continue;
      // decorators / modifiers on the declaration
      const declArea = lines.slice(Math.max(0, declLine - 3), declLine).join(' ');
      if (/@abstractmethod|@abc\.abstractmethod|\babstract\b/.test(declArea)) continue;
      // inside an abstract class (TS/Java/C#)
      const enclosingClass = lines.slice(0, i).reverse().find(l => /\bclass\s+\w+/.test(l)) || '';
      if (/\babstract\s+class\b/.test(enclosingClass)) continue;
      if ((defCount.get(name) || 0) > 1) continue;
      // dunder / magic methods deliberately refuse an operation
      if (/^__\w+__$/.test(name)) continue;
      // an indented method of a class that inherits from a base class overrides it on purpose
      const inheritsBase = /\bclass\s+\w+\s*\(\s*(?!object\s*\))[\w.]+/.test(enclosingClass) || /\b(extends|implements)\b/.test(enclosingClass);
      if (enclosingClass && inheritsBase && /^\s+/.test(lines[declLine - 1] || '')) continue;
      if (!stubs.some(s => s.file === file.path && s.function === name)) stubs.push({ file: file.path, function: name, line: i + 1 });
    }
  }
  return stubs.slice(0, 100);
}

function readText(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8');
  } catch {
    return null;
  }
}

function readJson(root, rel) {
  const t = readText(root, rel);
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

/** Minimal TOML section reader: returns { 'section.name': { key: rawValue } } */
function parseTomlLite(text) {
  const out = {};
  let section = '';
  let pendingKey = null;
  let pendingVal = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (pendingKey) {
      pendingVal += ' ' + line;
      if (line.includes(']')) {
        out[section][pendingKey] = pendingVal;
        pendingKey = null;
      }
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[\[?([^\]]+)\]\]?$/);
    if (sec) {
      section = sec[1].trim();
      out[section] = out[section] || {};
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_.\-"]+)\s*=\s*(.*)$/);
    if (kv) {
      out[section] = out[section] || {};
      const key = kv[1].replace(/"/g, '');
      if (kv[2].startsWith('[') && !kv[2].includes(']')) {
        pendingKey = key;
        pendingVal = kv[2];
      } else {
        out[section][key] = kv[2];
      }
    }
  }
  return out;
}

const unquote = (v) => (v || '').trim().replace(/^["']|["']$/g, '');
const tomlList = (v) => [...String(v || '').matchAll(/["']([^"']+)["']/g)].map(m => m[1]);
const reqName = (spec) => spec.trim().split(/[\s<>=!~;\[(@]/)[0].toLowerCase();

function firstParagraph(markdown) {
  if (!markdown) return '';
  const lines = markdown.split('\n');
  const para = [];
  let inCode = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('```')) { inCode = !inCode; continue; }
    if (inCode) continue;
    if (!line) {
      if (para.length) break;
      continue;
    }
    if (/^(#|!\[|\[!\[|<|---|\|)/.test(line)) {
      if (para.length) break;
      continue;
    }
    para.push(line.replace(/\*\*/g, ''));
  }
  return para.join(' ').slice(0, 400);
}

/**
 * Compute deterministic facts.
 * @param {string} root
 * @param {{code: Array, config: Array, docs: Array, all: string[]}} files
 * @param {Object} graph - from buildKnowledgeGraphV2
 */
export function computeProjectFacts(root, files, graph) {
  const all = new Set(files.all || []);
  const exists = (p) => all.has(p) || fs.existsSync(path.join(root, p));
  const facts = {
    name: path.basename(root),
    description: '',
    languages: [],
    stack: [],
    dependencies: { runtime: [], dev: [] },
    entry_points: [],
    scripts: {},
    environment_vars: [],
    todos: [],
    test_files: 0,
    package_manager: null
  };

  // ---- Manifests -------------------------------------------------------
  const pkg = readJson(root, 'package.json');
  const deps = new Set();
  if (pkg) {
    if (pkg.name) facts.name = pkg.name;
    if (pkg.description) facts.description = pkg.description;
    facts.dependencies.runtime = Object.keys(pkg.dependencies || {}).concat(Object.keys(pkg.peerDependencies || {}));
    facts.dependencies.dev = Object.keys(pkg.devDependencies || {});
    facts.dependencies.runtime.forEach(d => deps.add(d));
    facts.dependencies.dev.forEach(d => deps.add(d));
    facts.scripts = pkg.scripts || {};
    if (pkg.type === 'module') facts.module_system = 'ESM';
    facts.package_manager = all.has('pnpm-lock.yaml') ? 'pnpm' : all.has('yarn.lock') ? 'yarn'
      : all.has('bun.lockb') ? 'bun' : 'npm';

    const addEntry = (p) => {
      if (typeof p !== 'string') return;
      const n = posix.normalize(p.replace(/\\/g, '/')).replace(/^\.\//, '');
      if (exists(n) && !facts.entry_points.includes(n)) facts.entry_points.push(n);
    };
    if (typeof pkg.bin === 'string') addEntry(pkg.bin);
    else if (pkg.bin) Object.values(pkg.bin).forEach(addEntry);
    addEntry(pkg.main);
    addEntry(pkg.module);
    const exp = pkg.exports;
    if (typeof exp === 'string') addEntry(exp);
    else if (exp && typeof exp === 'object') {
      const dot = exp['.'] ?? exp;
      if (typeof dot === 'string') addEntry(dot);
      else if (dot && typeof dot === 'object') ['import', 'require', 'default', 'node'].forEach(k => typeof dot[k] === 'string' && addEntry(dot[k]));
    }
    // `node path/to/file.js` / `tsx src/x.ts` style scripts
    for (const s of ['start', 'dev', 'serve']) {
      const cmd = facts.scripts[s];
      if (!cmd) continue;
      const m = cmd.match(/(?:node|tsx|ts-node|nodemon|bun|deno run)\s+(?:--?\S+\s+)*([\w./-]+\.(?:m?[jt]sx?|cjs))/);
      if (m) addEntry(m[1]);
    }
  }

  // Workspace / nested packages (monorepos): their dependencies and entry points count too
  const NON_PROJECT_DIR = /(^|\/)(tests?|__tests__|spec|fixtures?|examples?|samples?|playgrounds?|benchmarks?|e2e|demos?|docs?|testdata|__fixtures__)\//;
  const nestedManifests = [...all].filter(f => f.endsWith('/package.json') && !f.includes('node_modules/') && !NON_PROJECT_DIR.test(f)).sort();
  const workspaceNames = new Set();
  for (const m of nestedManifests) {
    const p = readJson(root, m);
    if (p?.name) workspaceNames.add(p.name);
  }
  for (const m of nestedManifests) {
    const p = readJson(root, m);
    if (!p) continue;
    const dir = posix.dirname(m);
    for (const d of Object.keys({ ...p.dependencies, ...p.peerDependencies })) {
      if (!workspaceNames.has(d) && !deps.has(d)) { deps.add(d); facts.dependencies.runtime.push(d); }
    }
    for (const d of Object.keys(p.devDependencies || {})) {
      if (!workspaceNames.has(d) && !deps.has(d)) { deps.add(d); facts.dependencies.dev.push(d); }
    }
    const nestedEntries = [];
    if (typeof p.bin === 'string') nestedEntries.push(p.bin);
    else if (p.bin) nestedEntries.push(...Object.values(p.bin));
    if (p.main) nestedEntries.push(p.main);
    for (const e of nestedEntries) {
      let n = posix.normalize(posix.join(dir, String(e).replace(/\\/g, '/')));
      // TypeScript packages publish index.js compiled from an index.ts next to it
      if (!exists(n) && /\.js$/.test(n)) n = ['.ts', '.tsx', '.mts'].map(x => n.replace(/\.js$/, x)).find(exists) || n;
      if (exists(n) && !facts.entry_points.includes(n)) facts.entry_points.push(n);
    }
  }

  const pyproject = readText(root, 'pyproject.toml');
  if (pyproject) {
    const t = parseTomlLite(pyproject);
    const proj = t.project || t['tool.poetry'] || {};
    if (!pkg && proj.name) facts.name = unquote(proj.name);
    if (!facts.description && proj.description) facts.description = unquote(proj.description);
    for (const d of tomlList(proj.dependencies)) deps.add(reqName(d)) && facts.dependencies.runtime.push(reqName(d));
    for (const k of Object.keys(t['tool.poetry.dependencies'] || {})) {
      if (k !== 'python') { deps.add(k.toLowerCase()); facts.dependencies.runtime.push(k.toLowerCase()); }
    }
    const scripts = t['project.scripts'] || t['tool.poetry.scripts'] || {};
    for (const [name, target] of Object.entries(scripts)) facts.scripts[name] = unquote(target);
  }
  for (const req of ['requirements.txt', 'requirements-dev.txt']) {
    const text = readText(root, req);
    if (!text) continue;
    for (const line of text.split('\n')) {
      const l = line.trim();
      if (!l || l.startsWith('#') || l.startsWith('-')) continue;
      const n = reqName(l);
      if (n && !deps.has(n)) {
        deps.add(n);
        (req === 'requirements.txt' ? facts.dependencies.runtime : facts.dependencies.dev).push(n);
      }
    }
  }
  const cargo = readText(root, 'Cargo.toml');
  if (cargo && !pkg) {
    const t = parseTomlLite(cargo);
    if (t.package?.name) facts.name = unquote(t.package.name);
    if (!facts.description && t.package?.description) facts.description = unquote(t.package.description);
    facts.dependencies.runtime.push(...Object.keys(t.dependencies || {}));
  }
  const gomod = readText(root, 'go.mod');
  if (gomod) {
    const m = gomod.match(/^module\s+(\S+)/m);
    if (m && !pkg) facts.name = m[1].split('/').pop();
    const goVer = gomod.match(/^go\s+(\S+)/m);
    if (goVer) facts.go_version = goVer[1];
    const reqs = [];
    for (const block of gomod.matchAll(/^require\s*\(([\s\S]*?)^\)/gm)) {
      for (const l of block[1].split('\n')) {
        const r = l.trim().match(/^(\S+)\s+v\S+(\s*\/\/\s*indirect)?/);
        if (r && !r[2]) reqs.push(r[1]);
      }
    }
    for (const r of gomod.matchAll(/^require\s+(\S+)\s+v\S+\s*$/gm)) reqs.push(r[1]);
    facts.dependencies.runtime.push(...reqs);
  }

  if (!facts.description) {
    const readme = (files.docs || []).find(d => /^readme(\.\w+)?$/i.test(d.path));
    if (readme) facts.description = firstParagraph(readText(root, readme.path));
  }

  // ---- Languages & stack ----------------------------------------------
  const langCounts = graph.stats.languages || {};
  facts.languages = Object.entries(langCounts)
    .filter(([l]) => l !== 'unknown')
    .sort((a, b) => b[1] - a[1])
    .map(([l, count]) => ({ language: LANGUAGE_NAMES[l] || l, files: count }));

  const stack = [];
  for (const { language } of facts.languages) {
    if (language === 'Shell' && facts.languages.length > 1) continue;
    stack.push(language);
  }
  if (pkg) stack.push(`Node.js${pkg.engines?.node ? ` (${pkg.engines.node})` : ''}`);
  if (facts.go_version && stack.includes('Go')) stack[stack.indexOf('Go')] = `Go ${facts.go_version}`;
  // Only list frameworks the code actually imports or the manifest declares
  const importedPackages = new Set(graph.edges.filter(e => e.kind === 'external').map(e => e.to.toLowerCase()));
  const seenFw = new Set();
  for (const dep of [...facts.dependencies.runtime, ...facts.dependencies.dev]) {
    const fw = FRAMEWORKS[dep] || FRAMEWORKS[dep.toLowerCase()];
    if (fw && !seenFw.has(fw) && !stack.includes(fw)) {
      seenFw.add(fw);
      stack.push(fw);
    }
  }
  for (const p of importedPackages) {
    const fw = FRAMEWORKS[p];
    if (fw && !seenFw.has(fw) && !stack.includes(fw)) {
      seenFw.add(fw);
      stack.push(fw);
    }
  }
  facts.stack = stack;

  // ---- Entry points (code-level) ---------------------------------------
  const codeFiles = (files.code || []).map(f => f.path);
  for (const f of codeFiles) {
    const base = posix.basename(f);
    const content = (files.code.find(c => c.path === f) || {}).fullContent || '';
    const isPyMain = f.endsWith('.py') && /^if\s+__name__\s*==\s*["']__main__["']\s*:/m.test(content);
    const isRootEntry = ['manage.py', 'main.py', 'app.py', '__main__.py', 'main.go', 'main.rs', 'wsgi.py', 'asgi.py'].includes(base)
      && f.split('/').length <= 3;
    const isTestFile = /(^|\/)(tests?|__tests__|spec|fixtures?|examples?|samples?|benchmarks?|integration|e2e|testdata|playgrounds?)\/|[._-](test|spec)\.[^/]+$|(^|\/)test[-_][^/]+$|(^|\/)runtests\.py$/.test(f);
    const hasShebang = !isTestFile && /^#!.*\b(node|python3?|bun|deno)\b/.test(content);
    // A module that starts a server at top level (`app.listen(...)` not inside a function)
    const startsServer = !isTestFile && /\.(m?[jt]sx?|cjs)$/.test(f) &&
      /^(?:await\s+)?(?:\w+\.)*listen\(/m.test(content);
    if (!isTestFile && (isPyMain || isRootEntry || hasShebang || startsServer) && !facts.entry_points.includes(f)) facts.entry_points.push(f);
  }
  // Browser apps (Vite etc.): <script type="module" src="/src/main.tsx"> in index.html
  const indexHtml = readText(root, 'index.html');
  if (indexHtml) {
    for (const m of indexHtml.matchAll(/<script[^>]*\bsrc=["']\/?([^"']+)["']/g)) {
      const p = posix.normalize(m[1]);
      if (codeFiles.includes(p) && !facts.entry_points.includes(p)) facts.entry_points.push(p);
    }
  }
  if (facts.entry_points.length === 0) {
    for (const cand of ['index.js', 'index.ts', 'server.js', 'server.ts', 'app.js', 'app.ts', 'main.js', 'main.ts',
      'src/index.js', 'src/index.ts', 'src/index.tsx', 'src/main.ts', 'src/main.tsx', 'src/main.js', 'src/server.js',
      'src/server.ts', 'src/app.js', 'src/app.ts']) {
      if (codeFiles.includes(cand)) facts.entry_points.push(cand);
    }
  }

  // ---- Environment variables -------------------------------------------
  const envMap = new Map();
  for (const node of graph.nodes) {
    for (const v of node.envVars || []) {
      if (!envMap.has(v)) envMap.set(v, new Set());
      envMap.get(v).add(node.file);
    }
  }
  // Languages without a full parser: common env-var accessors
  const GENERIC_ENV = [
    /System\.getenv\(\s*"([A-Z_][A-Z0-9_]*)"/g, // Java/Kotlin
    /env::var(?:_os)?\(\s*"([A-Z_][A-Z0-9_]*)"/g, // Rust
    /ENV(?:\.fetch\(\s*|\[\s*)["']([A-Z_][A-Z0-9_]*)["']/g, // Ruby
    /getenv\(\s*["']([A-Z_][A-Z0-9_]*)["']/g, // PHP / C
    /\$_ENV\[\s*["']([A-Z_][A-Z0-9_]*)["']/g, // PHP
    /Environment\.GetEnvironmentVariable\(\s*"([A-Z_][A-Z0-9_]*)"/g, // C#
    /Platform\.environment\[\s*["']([A-Z_][A-Z0-9_]*)["']/g // Dart
  ];
  for (const file of files.code || []) {
    const node = graph.nodes.find(n => n.file === file.path);
    if (node?.parsed) continue;
    for (const re of GENERIC_ENV) {
      for (const m of (file.fullContent || '').matchAll(re)) {
        if (!envMap.has(m[1])) envMap.set(m[1], new Set());
        envMap.get(m[1]).add(file.path);
      }
    }
  }

  for (const envFile of ['.env.example', '.env.sample', '.env.template']) {
    const text = readText(root, envFile);
    if (!text) continue;
    for (const line of text.split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/);
      if (m) {
        if (!envMap.has(m[1])) envMap.set(m[1], new Set());
        envMap.get(m[1]).add(envFile);
      }
    }
  }
  // Ignore generic runtime vars that are not project configuration
  const IGNORE_ENV = new Set(['NODE_ENV_TEST', 'HOME', 'PATH', 'PWD', 'USER', 'SHELL', 'TERM', 'CI', 'APPDATA', 'USERPROFILE', 'TEMP', 'TMP']);
  facts.environment_vars = [...envMap.entries()]
    .filter(([name]) => !IGNORE_ENV.has(name))
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, where]) => ({ name, used_in: [...where].sort() }));

  // ---- TODO / FIXME markers ----------------------------------------------
  const todoRe = /(?:\/\/|#|\/\*|\*|<!--)\s*(TODO|FIXME|HACK|XXX|BUG)\b[:\s-]*(.*)$/;
  for (const file of files.code || []) {
    const lines = (file.fullContent || '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(todoRe);
      if (m) {
        const text = m[2].replace(/\*\/\s*$|-->\s*$/, '').trim();
        facts.todos.push({ file: file.path, line: i + 1, tag: m[1], text: text.slice(0, 160) });
      }
    }
  }
  facts.todos = facts.todos.slice(0, 60);

  facts.stubs = detectStubs(files, graph);

  facts.test_files = codeFiles.filter(f => /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$/.test(f)).length;

  return facts;
}
