/**
 * Memory verifier.
 *
 * Checks every concrete reference the AI makes (file paths, function/class
 * names) against the real project and:
 *  - fixes references that unambiguously identify a real file (unique basename)
 *  - removes list items / prose sentences whose references cannot be verified
 *  - validates continue_here (file must exist; location must exist in that file)
 * and returns a report of what was checked, fixed and removed.
 */

import path from 'path';

const posix = path.posix;

const FILE_EXT = '(?:m?[jt]sx?|cjs|cts|mts|py|go|rs|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|dart|scala|vue|svelte|sh|json|ya?ml|toml|md|mdx|txt|html|css|scss|sql|lock|env|example|gradle|xml|ini|cfg|bat)';
// Path-like tokens: optional dirs + name + extension, or dir/dir/name without extension
const FILE_RE = new RegExp(`(?<![\\w@/.:-])((?:\\.{1,2}/)?(?:[\\w.-]+/)*[\\w.-]*\\.${FILE_EXT})(?::\\d+(?::\\d+)?)?(?![\\w/])`, 'g');
const DIR_PATH_RE = /(?<![\w@/.:-])((?:[\w-]+\/){1,}[\w-]+)\/?(?![\w./(-])/g;
const CALL_RE = /(?<![\w$.])((?:[A-Za-z_$][\w$]*\.)?[A-Za-z_$][\w$]*)\(\)?/g;
const BACKTICK_RE = /`([^`\n]{1,80})`/g;

// Globals / builtins / very common library calls that are not project symbols
const KNOWN_GLOBALS = new Set(('require import fetch setTimeout setInterval clearTimeout parseInt parseFloat print len range ' +
  'open isinstance super console log error warn JSON parse stringify Object keys values entries Array Promise all ' +
  'Math Date now map filter reduce forEach push pop slice join split replace match test exec then catch finally ' +
  'resolve reject toString includes startsWith endsWith trim async await main getenv environ get dump load loads dumps ' +
  'readFile writeFile readFileSync writeFileSync existsSync mkdir readdir stat execSync spawn exec execFile ' +
  'useState useEffect useMemo useCallback useRef useContext useReducer render listen use route app express Router ' +
  'self cls init __init__ __main__ __name__ str int dict list set tuple bool float type dir vars sorted enumerate zip ' +
  'describe it expect beforeEach afterEach beforeAll afterAll assert strictEqual deepEqual equal ok jest vi').split(/\s+/));

// Technology names that look like file names ("Node.js") but are not file references
const TECH_NAMES = new Set(['node', 'next', 'nuxt', 'vue', 'react', 'express', 'nest', 'three', 'd3', 'chart', 'ember',
  'backbone', 'angular', 'socket', 'p5', 'anime', 'moment', 'day', 'pdf', 'video', 'ml5', 'brain', 'tensorflow', 'solid',
  'alpine', 'preact', 'deno', 'bun', 'electron', 'gatsby', 'remix', 'svelte', 'meteor', 'knockout', 'handlebars',
  'mustache', 'phaser', 'pixi', 'leaflet', 'mapbox', 'commander', 'immutable', 'lodash', 'underscore', 'jquery', 'require',
  'ts-node', 'web3', 'ethers', 'zod', 'chai', 'sinon', 'cheerio', 'puppeteer', 'playwright', 'vite', 'esbuild']);

export function isTechName(token) {
  if (token.includes('/')) return false;
  const m = token.match(/^([\w-]+)\.(js|io|ts)$/i);
  return !!m && TECH_NAMES.has(m[1].toLowerCase());
}

const NEW_FILE_CONTEXT = /\b(create|creating|add(?:ing)? (?:a )?new|new (?:file|module)|missing|does not exist|doesn't exist|do not exist|not exist|non-?existent|not found|absent|unresolved|broken import)\b/i;

const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=[A-Z0-9`"'(\[])/;

export class MemoryVerifier {
  /**
   * @param {Object} graph - knowledge graph (nodes with exports/functions/classes)
   * @param {string[]} allFiles - every project file (POSIX relative)
   * @param {Object} facts - deterministic project facts
   */
  constructor(graph, allFiles, facts = {}) {
    this.files = new Set(allFiles);
    this.dirs = new Set();
    for (const f of allFiles) {
      const parts = f.split('/');
      for (let i = 1; i < parts.length; i++) this.dirs.add(parts.slice(0, i).join('/'));
    }
    this.byBasename = new Map();
    for (const f of allFiles) {
      const b = posix.basename(f).toLowerCase();
      if (!this.byBasename.has(b)) this.byBasename.set(b, []);
      this.byBasename.get(b).push(f);
    }

    this.symbols = new Set();
    this.symbolsByFile = new Map();
    for (const node of graph.nodes) {
      const s = new Set();
      node.exports?.forEach(n => s.add(n));
      node.functions?.forEach(f => s.add(f.name));
      node.classes?.forEach(c => {
        s.add(c.name);
        c.methods?.forEach(m => m.name && s.add(String(m.name).replace(/^#/, '')));
      });
      node.interfaces?.forEach(n => s.add(n));
      node.types?.forEach(n => s.add(n));
      this.symbolsByFile.set(node.file, s);
      s.forEach(n => this.symbols.add(n));
      // module/file names are legitimate references too (e.g. "scanner")
      this.symbols.add(posix.basename(node.file, posix.extname(node.file)));
    }
    // Registry-level variables (top-level consts) count as symbols too
    if (graph.registry?.symbols) {
      for (const sym of Object.values(graph.registry.symbols)) {
        sym.variables?.forEach(v => this.symbols.add(v.name));
      }
    }
    this.packages = new Set([
      ...(facts.dependencies?.runtime || []), ...(facts.dependencies?.dev || []),
      ...graph.edges.filter(e => e.kind !== 'internal').map(e => e.to)
    ].map(p => p.toLowerCase()));
    // Import targets that do not exist: talking about them ("lib/cache.js is missing") is accurate
    this.missingTargets = new Set();
    for (const e of graph.edges) {
      if (e.kind !== 'unresolved') continue;
      const t = String(e.to).replace(/^\.\//, '');
      this.missingTargets.add(t.toLowerCase());
      this.missingTargets.add(t.replace(/\.[^./]+$/, '').toLowerCase());
    }
    this.envVars = new Set((facts.environment_vars || []).map(e => e.name));
    this.scripts = new Set(Object.keys(facts.scripts || {}));

    this.report = { checked: 0, valid: 0, fixed: [], removed: [], cleared: [] };
  }

  // ---------------------------------------------------------------- refs ---

  /** Resolve a path-like token. Returns {status: 'valid'|'fixed'|'invalid'|'ignore', path} */
  checkPath(raw) {
    let p = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/:\d+(:\d+)?$/, '').replace(/[),.;:]+$/, '');
    if (!p || /^https?:/.test(p)) return { status: 'ignore' };
    // scoped / plain package names and URLs are not file references
    if (this.packages.has(p.toLowerCase())) return { status: 'ignore' };
    if (/^[\w-]+\.(com|org|io|dev|net|ai)(\/|$)/i.test(p)) return { status: 'ignore' };
    if (this.files.has(p) || this.dirs.has(p.replace(/\/$/, ''))) return { status: 'valid', path: p };
    if (isTechName(p) && !(this.byBasename.get(p.toLowerCase()) || []).length) return { status: 'ignore' };
    // process.env / import.meta.env and similar are code, not files
    if (/(^|\.)env$/i.test(p) && !p.startsWith('.') && !p.includes('/')) return { status: 'ignore' };
    if (this.missingTargets.has(p.toLowerCase()) || this.missingTargets.has(p.replace(/\.[^./]+$/, '').toLowerCase())) {
      return { status: 'missing-target', path: p };
    }
    // Config/home paths like ~/.recall/config.json or /etc/... are not project files
    if (raw.startsWith('~') || raw.startsWith('/')) return { status: 'ignore' };
    const candidates = this.byBasename.get(posix.basename(p).toLowerCase()) || [];
    if (candidates.length === 1) {
      // Only "fix" if the given directory part is consistent with the real path
      const real = candidates[0];
      const dir = posix.dirname(p);
      if (dir === '.' || real.toLowerCase().includes(dir.toLowerCase()) || real.split('/').length === 1) {
        return { status: 'fixed', path: real };
      }
    }
    if (candidates.length > 1) {
      // A suffix match such as "commands/scan.js" -> "src/commands/scan.js"
      const suffix = candidates.filter(c => c.toLowerCase().endsWith('/' + p.toLowerCase()));
      if (suffix.length === 1) return { status: 'fixed', path: suffix[0] };
    }
    return { status: 'invalid', path: p };
  }

  /** Check a symbol-like token. Returns 'valid' | 'invalid' | 'ignore' */
  checkSymbol(token) {
    const t = token.replace(/\(\)?$/, '');
    if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(t)) return 'ignore';
    const parts = t.split('.');
    const last = parts[parts.length - 1];
    const first = parts[0];
    if (KNOWN_GLOBALS.has(last) && parts.length === 1) return 'ignore';
    if (this.symbols.has(last) || this.symbols.has(t)) return 'valid';
    if (parts.length > 1 && (KNOWN_GLOBALS.has(first) || this.packages.has(first.toLowerCase()))) return 'ignore';
    if (this.envVars.has(t) || this.packages.has(t.toLowerCase()) || this.scripts.has(t)) return 'valid';
    if (KNOWN_GLOBALS.has(last)) return 'ignore';
    return 'invalid';
  }

  /**
   * Find and verify references in a text.
   * @returns {{text: string, invalid: string[]}} text with fixable paths rewritten
   */
  verifyText(text) {
    if (typeof text !== 'string' || !text) return { text, invalid: [] };
    const invalid = [];
    let out = text;

    // A sentence that explicitly talks about a file NOT existing yet ("create lib/cache.js",
    // "lib/cache.js is missing") may legitimately name a non-existent path.
    const aboutNewFile = NEW_FILE_CONTEXT.test(text);

    // File paths
    const replacements = [];
    for (const m of text.matchAll(FILE_RE)) {
      const token = m[1];
      const res = this.checkPath(token);
      if (res.status === 'ignore') continue;
      this.report.checked++;
      if (res.status === 'valid' || res.status === 'missing-target') this.report.valid++;
      else if (res.status === 'fixed') {
        this.report.valid++;
        this.report.fixed.push({ from: token, to: res.path });
        replacements.push([token, res.path]);
      } else if (aboutNewFile) this.report.valid++;
      else invalid.push(token);
    }
    // Directory-style paths without extension (src/foo/bar)
    for (const m of text.matchAll(DIR_PATH_RE)) {
      const token = m[1];
      if (FILE_RE.test(token)) { FILE_RE.lastIndex = 0; continue; }
      FILE_RE.lastIndex = 0;
      const top = token.split('/')[0];
      // Only treat as a project path when it starts with a real top-level dir
      if (!this.dirs.has(top)) continue;
      if (/\s/.test(token)) continue;
      this.report.checked++;
      if (this.dirs.has(token) || this.files.has(token) || this.missingTargets.has(token.toLowerCase()) || aboutNewFile) this.report.valid++;
      else {
        // maybe an extensionless module path: src/utils/scanner -> src/utils/scanner.js
        const hit = [...this.files].find(f => f.startsWith(token + '.') && !f.slice(token.length + 1).includes('/'));
        if (hit) this.report.valid++;
        else invalid.push(token);
      }
    }
    for (const [from, to] of replacements) {
      if (from !== to) out = out.split(from).join(to);
    }

    // Function-call style symbols: foo(), Foo.bar()
    const seen = new Set();
    for (const m of text.matchAll(CALL_RE)) {
      const token = m[1];
      if (seen.has(token)) continue;
      seen.add(token);
      // ignore prose like "e.g(" or words followed by parenthetical remarks: require "()" directly
      if (!text.slice(m.index + token.length).startsWith('()') && !/[a-z][A-Z]|_/.test(token)) continue;
      const r = this.checkSymbol(token);
      if (r === 'ignore') continue;
      this.report.checked++;
      if (r === 'valid') this.report.valid++;
      else invalid.push(token + '()');
    }
    // Backticked identifiers that look like code (camelCase, PascalCase, snake_case)
    for (const m of text.matchAll(BACKTICK_RE)) {
      const token = m[1].trim().replace(/\(\)$/, '');
      if (seen.has(token)) continue;
      seen.add(token);
      if (!/^[A-Za-z_$][\w$.]*$/.test(token)) continue;
      if (!/[a-z][A-Z]|^[A-Z][a-z]+[A-Z]|[a-z]_[a-z]/.test(token)) continue;
      if (/^[A-Z][A-Z0-9_]+$/.test(token)) continue; // env-var style handled elsewhere
      const r = this.checkSymbol(token);
      if (r === 'ignore') continue;
      this.report.checked++;
      if (r === 'valid') this.report.valid++;
      else invalid.push(token);
    }

    return { text: out, invalid };
  }

  // ------------------------------------------------------------ sanitise ---

  /** Verify a list of strings: drop items with unverifiable references */
  verifyList(list, field) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      if (typeof item !== 'string') {
        if (item && typeof item === 'object') out.push(item);
        continue;
      }
      const { text, invalid } = this.verifyText(item);
      if (invalid.length) this.report.removed.push({ field, claim: item, unverified: invalid });
      else if (text.trim()) out.push(text.trim());
    }
    return out;
  }

  /** Verify prose: drop only the sentences with unverifiable references */
  verifyProse(text, field) {
    if (typeof text !== 'string' || !text.trim()) return typeof text === 'string' ? text.trim() : '';
    const sentences = text.trim().split(SENTENCE_SPLIT);
    const kept = [];
    for (const s of sentences) {
      const { text: fixed, invalid } = this.verifyText(s);
      if (invalid.length) this.report.removed.push({ field, claim: s, unverified: invalid });
      else kept.push(fixed);
    }
    return kept.join(' ').trim();
  }

  /** Validate continue_here */
  verifyContinueHere(ch, graph) {
    const result = { file: '', location: '', instruction: '' };
    if (!ch || typeof ch !== 'object') return result;
    let file = typeof ch.file === 'string' ? ch.file.trim() : '';
    if (file) {
      this.report.checked++;
      const res = this.checkPath(file);
      if (res.status === 'valid' || res.status === 'fixed') {
        this.report.valid++;
        if (res.status === 'fixed') this.report.fixed.push({ from: file, to: res.path });
        file = res.path;
      } else {
        this.report.cleared.push({ field: 'task_state.continue_here.file', value: file });
        file = '';
      }
    }
    result.file = file;

    let location = typeof ch.location === 'string' ? ch.location.trim() : String(ch.location ?? '').trim();
    if (location && file) {
      const node = graph.nodes.find(n => n.file === file);
      const lineMatch = location.match(/^(?:line\s*)?(\d+)$/i);
      if (lineMatch && node) {
        this.report.checked++;
        if (Number(lineMatch[1]) <= node.loc) this.report.valid++;
        else {
          this.report.cleared.push({ field: 'task_state.continue_here.location', value: location });
          location = '';
        }
      } else if (node && this.symbolsByFile.has(file)) {
        const names = location.match(/[A-Za-z_$][\w$]*/g) || [];
        const fileSyms = this.symbolsByFile.get(file);
        const codeLike = names.filter(n => /[a-z][A-Z]|_|^[A-Z][a-z]+[A-Z]/.test(n) || fileSyms.has(n));
        if (codeLike.length) {
          this.report.checked++;
          if (codeLike.some(n => fileSyms.has(n))) this.report.valid++;
          else {
            this.report.cleared.push({ field: 'task_state.continue_here.location', value: location });
            location = '';
          }
        }
      }
    } else if (location && !file) {
      location = '';
    }
    result.location = location;
    result.instruction = this.verifyProse(typeof ch.instruction === 'string' ? ch.instruction : '', 'task_state.continue_here.instruction');
    return result;
  }

  summary() {
    const { checked, valid, fixed, removed, cleared } = this.report;
    return {
      references_checked: checked,
      references_verified: valid,
      references_auto_fixed: fixed.length,
      claims_removed: removed.length + cleared.length,
      // accuracy of the AI's raw references before sanitising
      raw_reference_accuracy: checked ? Number(((valid / checked) * 100).toFixed(1)) : 100,
      fixed: fixed.slice(0, 50),
      removed: removed.slice(0, 50),
      cleared
    };
  }
}
