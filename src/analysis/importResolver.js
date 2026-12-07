/**
 * Import resolver.
 *
 * Resolves raw import specifiers to project files (or classifies them as
 * external packages / builtins) using the ACTUAL file set of the project, so
 * graph edges are only ever created to files that exist.
 *
 * JS/TS: relative paths, extensionless imports, directory index files,
 *        `.js` → `.ts` (TS ESM convention), tsconfig/jsconfig `baseUrl` + `paths`,
 *        npm workspace packages, node builtins (`fs`, `node:fs`).
 * Python: relative (`from .a import b`) and absolute (`import pkg.mod`) modules,
 *        including `src/` layouts, submodule imports (`from pkg import mod`), stdlib.
 */

import fs from 'fs';
import path from 'path';
import { builtinModules } from 'module';

const posix = path.posix;
const NODE_BUILTINS = new Set(builtinModules.map(m => m.replace(/^node:/, '')));

const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.d.ts'];
const JS_EXT_SWAP = {
  '.js': ['.ts', '.tsx', '.jsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts']
};

const PY_STDLIB = new Set(('abc argparse array ast asyncio base64 binascii bisect builtins bz2 calendar cgi ' +
  'cmath cmd codecs collections colorsys concurrent configparser contextlib contextvars copy copyreg csv ' +
  'ctypes curses dataclasses datetime dbm decimal difflib dis doctest email encodings enum errno faulthandler ' +
  'fcntl filecmp fileinput fnmatch fractions ftplib functools gc getopt getpass gettext glob graphlib grp gzip ' +
  'hashlib heapq hmac html http imaplib importlib inspect io ipaddress itertools json keyword linecache locale ' +
  'logging lzma mailbox marshal math mimetypes mmap multiprocessing netrc numbers operator optparse os pathlib ' +
  'pdb pickle pkgutil platform plistlib poplib posix pprint profile pstats pty pwd py_compile queue random re ' +
  'readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site ' +
  'smtplib socket socketserver sqlite3 ssl stat statistics string stringprep struct subprocess symtable sys ' +
  'sysconfig syslog tarfile tempfile termios textwrap threading time timeit tkinter token tokenize tomllib trace ' +
  'traceback tracemalloc tty turtle types typing unicodedata unittest urllib uuid venv warnings wave weakref ' +
  'webbrowser winreg winsound wsgiref xml xmlrpc zipapp zipfile zipimport zlib zoneinfo __future__ typing_extensions').split(/\s+/));

/** Strip comments and trailing commas so tsconfig-style JSON can be parsed. */
function parseLooseJson(text) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === '\\') { out += text[++i] ?? ''; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2); if (i === -1) break; i++; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export class ImportResolver {
  /**
   * @param {string} rootDir - project root
   * @param {string[]} projectFiles - POSIX relative paths of ALL project files
   */
  constructor(rootDir, projectFiles) {
    this.rootDir = rootDir;
    this.files = new Set(projectFiles);
    this.dirs = new Set();
    for (const f of projectFiles) {
      const parts = f.split('/');
      for (let i = 1; i < parts.length; i++) this.dirs.add(parts.slice(0, i).join('/'));
    }
    this.aliases = this._loadTsPaths();
    this.workspaces = this._loadWorkspacePackages(projectFiles);
    this.pyRoots = this._pythonRoots(projectFiles);
  }

  _loadTsPaths() {
    const aliases = [];
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      if (!this.files.has(name)) continue;
      try {
        const cfg = parseLooseJson(fs.readFileSync(path.join(this.rootDir, name), 'utf8'));
        const opts = cfg.compilerOptions || {};
        const baseUrl = opts.baseUrl ? posix.normalize(String(opts.baseUrl).replace(/\\/g, '/')) : null;
        const base = baseUrl && baseUrl !== '.' ? baseUrl.replace(/^\.\//, '') : '';
        for (const [pattern, targets] of Object.entries(opts.paths || {})) {
          aliases.push({
            pattern,
            targets: (targets || []).map(t => posix.normalize(posix.join(base || '.', t)))
          });
        }
        if (baseUrl) aliases.push({ baseUrl: base });
      } catch { /* unparsable config: ignore */ }
    }
    return aliases;
  }

  _loadWorkspacePackages(projectFiles) {
    const map = new Map();
    for (const f of projectFiles) {
      if (!f.endsWith('package.json') || f === 'package.json') continue;
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(this.rootDir, f), 'utf8'));
        if (pkg.name) map.set(pkg.name, { dir: posix.dirname(f), pkg });
      } catch { /* ignore */ }
    }
    return map;
  }

  _pythonRoots(projectFiles) {
    const roots = new Set(['']);
    for (const f of projectFiles) {
      if (f.startsWith('src/') && f.endsWith('.py')) roots.add('src');
    }
    return [...roots];
  }

  _tryFile(candidate) {
    const c = posix.normalize(candidate).replace(/^\.\//, '');
    if (c.startsWith('../')) return null;
    return this.files.has(c) ? c : null;
  }

  /** Resolve an extension-less / extension-swapped JS path to an existing file. */
  _resolveJsPath(base) {
    let hit = this._tryFile(base);
    if (hit) return hit;
    const ext = posix.extname(base);
    if (JS_EXT_SWAP[ext]) {
      const stem = base.slice(0, -ext.length);
      for (const e of JS_EXT_SWAP[ext]) if ((hit = this._tryFile(stem + e))) return hit;
    }
    for (const e of JS_EXTS) if ((hit = this._tryFile(base + e))) return hit;
    for (const e of JS_EXTS) if ((hit = this._tryFile(posix.join(base, 'index' + e)))) return hit;
    // Directory with its own package.json "main"
    const pkgJson = posix.join(base, 'package.json');
    if (this.files.has(pkgJson)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(this.rootDir, pkgJson), 'utf8'));
        const entry = pkg.source || pkg.main || pkg.module;
        if (entry && (hit = this._resolveJsPath(posix.join(base, entry)))) return hit;
      } catch { /* ignore */ }
    }
    return null;
  }

  /**
   * Resolve a JS/TS import specifier.
   * @returns {{kind: 'internal'|'external'|'builtin'|'unresolved'|'asset', target: string}}
   */
  resolveJs(spec, fromFile) {
    const clean = spec.split('?')[0].split('#')[0];

    if (clean.startsWith('node:')) return { kind: 'builtin', target: clean.slice(5).split('/')[0] };

    if (clean.startsWith('.') || clean.startsWith('/')) {
      const base = clean.startsWith('/') ? clean.slice(1) : posix.join(posix.dirname(fromFile), clean);
      const hit = this._resolveJsPath(base);
      if (hit) return { kind: 'internal', target: hit };
      return { kind: 'unresolved', target: posix.normalize(base) };
    }

    // tsconfig paths aliases (`@/x`, `~/x`, `@app/x`)
    for (const alias of this.aliases) {
      if (!alias.pattern) continue;
      const star = alias.pattern.indexOf('*');
      let rest = null;
      if (star === -1) {
        if (clean === alias.pattern) rest = '';
      } else {
        const prefix = alias.pattern.slice(0, star);
        const suffix = alias.pattern.slice(star + 1);
        if (clean.startsWith(prefix) && clean.endsWith(suffix) && clean.length >= prefix.length + suffix.length) {
          rest = clean.slice(prefix.length, clean.length - suffix.length);
        }
      }
      if (rest === null) continue;
      for (const t of alias.targets) {
        const hit = this._resolveJsPath(t.replace('*', rest));
        if (hit) return { kind: 'internal', target: hit };
      }
    }

    // Workspace packages (monorepos)
    const pkgName = clean.startsWith('@') ? clean.split('/').slice(0, 2).join('/') : clean.split('/')[0];
    if (this.workspaces.has(pkgName)) {
      const { dir, pkg } = this.workspaces.get(pkgName);
      const sub = clean.slice(pkgName.length).replace(/^\//, '');
      const candidates = sub ? [posix.join(dir, sub), posix.join(dir, 'src', sub)]
        : [pkg.source, pkg.types, pkg.module, pkg.main].filter(Boolean).map(e => posix.join(dir, e))
          .concat([posix.join(dir, 'src/index'), posix.join(dir, 'index')]);
      for (const c of candidates) {
        const hit = this._resolveJsPath(c);
        if (hit) return { kind: 'internal', target: hit };
      }
    }

    // baseUrl-relative bare imports (`components/Button` with baseUrl "src")
    for (const alias of this.aliases) {
      if (alias.baseUrl === undefined) continue;
      const hit = this._resolveJsPath(alias.baseUrl ? posix.join(alias.baseUrl, clean) : clean);
      if (hit) return { kind: 'internal', target: hit };
    }

    if (NODE_BUILTINS.has(pkgName)) return { kind: 'builtin', target: pkgName };
    return { kind: 'external', target: pkgName };
  }

  /**
   * Resolve a Go import path. Packages inside this module (go.mod) map to every
   * non-test .go file in the package directory.
   */
  resolveGo(spec) {
    if (this.goModule === undefined) {
      this.goModule = null;
      if (this.files.has('go.mod')) {
        try {
          const m = fs.readFileSync(path.join(this.rootDir, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m);
          if (m) this.goModule = m[1];
        } catch { /* ignore */ }
      }
    }
    if (this.goModule && (spec === this.goModule || spec.startsWith(this.goModule + '/'))) {
      const dir = spec === this.goModule ? '' : spec.slice(this.goModule.length + 1);
      const hits = [...this.files].filter(f => f.endsWith('.go') && !f.endsWith('_test.go') &&
        posix.dirname(f) === (dir || '.'));
      if (hits.length) return hits.sort().map(target => ({ kind: 'internal', target }));
      return [{ kind: 'unresolved', target: dir || spec }];
    }
    const first = spec.split('/')[0];
    if (!first.includes('.')) return [{ kind: 'builtin', target: spec }];
    const parts = spec.split('/');
    const target = /^(github\.com|gitlab\.com|bitbucket\.org)$/.test(first) ? parts.slice(0, 3).join('/') : spec;
    return [{ kind: 'external', target }];
  }

  _pyModuleFile(dottedPath, baseDir) {
    const rel = dottedPath.replace(/\./g, '/');
    const base = baseDir ? posix.join(baseDir, rel) : rel;
    return this._tryFile(base + '.py') || this._tryFile(posix.join(base, '__init__.py'));
  }

  /**
   * Resolve a Python module specifier. Returns a list because
   * `from pkg import a, b` may import submodules a and b.
   */
  resolvePython(spec, fromFile, items = []) {
    const results = [];
    const dotMatch = spec.match(/^(\.*)(.*)$/);
    const dots = dotMatch[1].length;
    const rest = dotMatch[2];

    let candidates;
    if (dots > 0) {
      let dir = posix.dirname(fromFile);
      for (let i = 1; i < dots; i++) dir = posix.dirname(dir);
      candidates = [dir === '.' ? '' : dir];
    } else {
      // Absolute: project roots, then the importing file's own directory (script-style imports)
      const ownDir = posix.dirname(fromFile);
      candidates = [...this.pyRoots, ownDir === '.' ? '' : ownDir];
    }

    for (const base of candidates) {
      const target = rest ? this._pyModuleFile(rest, base) : this._tryFile(posix.join(base || '.', '__init__.py'));
      const fromItems = items.filter(it => it.type !== 'namespace' || it.imported === '*');
      const subHits = [];
      let needsTarget = fromItems.length === 0; // plain `import a.b`
      for (const it of fromItems) {
        const sub = it.imported && it.imported !== '*'
          ? this._pyModuleFile(rest ? `${rest}.${it.imported}` : it.imported, base)
          : null;
        if (sub) subHits.push(sub);
        else needsTarget = true; // a name defined inside the module/package itself
      }
      if (subHits.length || (needsTarget && target)) {
        if (needsTarget && target) results.push({ kind: 'internal', target });
        for (const s of subHits) if (!results.some(r => r.target === s)) results.push({ kind: 'internal', target: s });
        return results;
      }
    }

    if (dots > 0) return [{ kind: 'unresolved', target: spec }];
    const top = rest.split('.')[0];
    return [{ kind: PY_STDLIB.has(top) ? 'builtin' : 'external', target: top }];
  }
}
