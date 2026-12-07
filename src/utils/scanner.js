import fs from 'fs/promises';
import path from 'path';
import { execFileSync } from 'child_process';

/**
 * Project scanner.
 *
 * Produces the complete, deterministic file inventory of a project. Every code
 * file is returned (no silent caps) so the knowledge graph is always complete;
 * prompt-size budgeting happens later, in the prompt builder.
 *
 * All paths are POSIX-style and relative to the project root on every OS.
 */

export const SKIP_DIRS = new Set([
  'node_modules', '.git', '.recall', 'dist', 'build', '__pycache__',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.vercel',
  'venv', '.venv', 'env', '.env', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache',
  '.cache', 'coverage', '.nyc_output', 'target', 'out', 'vendor', 'bower_components',
  '.idea', '.vscode', '.gradle', 'Pods', 'DerivedData', '.dart_tool', '.expo',
  'site-packages', '.eggs'
]);

export const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.py', '.java', '.go', '.rs',
  '.cpp', '.cc', '.c', '.h', '.hpp', '.cs', '.rb', '.php', '.swift', '.kt', '.vue', '.svelte',
  '.dart', '.scala', '.sh'
]);

const CONFIG_FILES = new Set([
  'package.json', 'requirements.txt', 'requirements-dev.txt', 'Pipfile', 'setup.py', 'setup.cfg',
  'pyproject.toml', 'Cargo.toml', 'go.mod', 'Makefile', 'docker-compose.yml', 'docker-compose.yaml',
  'compose.yml', 'compose.yaml', 'Dockerfile', 'tsconfig.json', 'jsconfig.json', 'deno.json',
  '.env.example', '.env.sample', '.env.template', 'pnpm-workspace.yaml', 'turbo.json', 'nx.json',
  'composer.json', 'Gemfile', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'pubspec.yaml',
  'vercel.json', 'netlify.toml', 'fly.toml', 'Procfile', 'app.json', 'manifest.json'
]);

// Config files recognised by name pattern (e.g. vite.config.ts, next.config.mjs)
const CONFIG_PATTERNS = [
  /^(next|vite|webpack|rollup|jest|vitest|tailwind|postcss|babel|svelte|nuxt|astro|remix|playwright|cypress|eslint)\.config\.(js|cjs|mjs|ts|cts|mts)$/,
  /^\.github\/workflows\/.+\.ya?ml$/
];

const DOC_EXTS = new Set(['.md', '.mdx', '.txt', '.rst']);

// Generated or lock files that are never useful as context
const IGNORED_FILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'poetry.lock',
  'Cargo.lock', 'composer.lock', 'Gemfile.lock', 'go.sum'
]);

const MAX_FILE_BYTES = 1024 * 1024; // skip files over 1 MB (minified bundles, data dumps)

export const PRIORITY_NAMES = new Set([
  'index', 'main', 'app', 'server', 'router', 'routes', 'api', 'cli',
  'handler', 'controller', 'service', 'core', 'init', '__main__', '__init__'
]);

/** Convert any OS path to a POSIX-style relative path. */
export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function isSkippedPath(relPath) {
  const parts = relPath.split('/');
  // Skip any path that passes through an ignored directory
  for (let i = 0; i < parts.length - 1; i++) {
    if (SKIP_DIRS.has(parts[i])) return true;
  }
  return false;
}

export function classifyFile(relPath) {
  const base = path.posix.basename(relPath);
  const ext = path.posix.extname(base).toLowerCase();
  if (IGNORED_FILES.has(base)) return null;
  if (/\.min\.(js|css)$/.test(base)) return null;
  if (CODE_EXTS.has(ext)) return 'code';
  if (CONFIG_FILES.has(base) || CONFIG_PATTERNS.some(re => re.test(base) || re.test(relPath))) return 'config';
  if (DOC_EXTS.has(ext)) return 'docs';
  return null;
}

/**
 * List project files, preferring git (respects .gitignore, includes untracked
 * non-ignored files). Falls back to a recursive directory walk.
 */
async function listProjectFiles(rootDir) {
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024
    });
    const files = out.split('\0').filter(Boolean).map(toPosix);
    // git ls-files lists deleted-but-tracked files too; keep only those on disk
    const existing = [];
    for (const f of files) {
      try {
        const st = await fs.stat(path.join(rootDir, f));
        if (st.isFile()) existing.push(f);
      } catch { /* deleted in working tree */ }
    }
    // An empty listing usually means "not the repo root" edge cases; fall back.
    if (existing.length > 0) return existing;
  } catch { /* not a git repo or git missing */ }

  const result = [];
  await walk(rootDir, rootDir, result, 0);
  return result;
}

async function walk(rootDir, dir, result, depth) {
  if (depth > 25) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walk(rootDir, full, result, depth + 1);
    } else if (entry.isFile()) {
      result.push(toPosix(path.relative(rootDir, full)));
    }
  }
}

/**
 * Scan the project.
 * @param {boolean} quick - quick mode only reduces how much content is read for
 *   docs; the code inventory is always complete.
 * @param {string} rootDir
 */
export async function scanProject(quick = false, rootDir = process.cwd()) {
  const files = { code: [], config: [], docs: [], tree: [], root: rootDir };

  const all = (await listProjectFiles(rootDir))
    .filter(f => !isSkippedPath(f))
    .sort();
  files.all = all;

  for (const relPath of all) {
    const kind = classifyFile(relPath);
    const depth = relPath.split('/').length - 1;
    if (depth <= 3) files.tree.push({ type: 'file', path: relPath, depth });
    if (!kind) continue;

    const fullPath = path.join(rootDir, relPath);
    let size = 0;
    try {
      size = (await fs.stat(fullPath)).size;
    } catch {
      continue;
    }
    if (size > MAX_FILE_BYTES) continue;
    files[kind].push({ path: relPath, fullPath, size });
  }

  // Directory entries for the tree view
  const dirs = new Set();
  for (const item of files.tree) {
    const parts = item.path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  for (const d of dirs) {
    const depth = d.split('/').length - 1;
    if (depth <= 3) files.tree.push({ type: 'dir', path: d, depth });
  }
  files.tree.sort((a, b) => a.path.localeCompare(b.path));

  // Priority ordering (entry-ish names first), stable otherwise
  files.code.sort((a, b) => {
    const pa = PRIORITY_NAMES.has(path.posix.basename(a.path, path.posix.extname(a.path)).toLowerCase()) ? 0 : 1;
    const pb = PRIORITY_NAMES.has(path.posix.basename(b.path, path.posix.extname(b.path)).toLowerCase()) ? 0 : 1;
    return pa - pb || a.path.localeCompare(b.path);
  });

  await readFileContents(files.code, Infinity);
  await readFileContents(files.config, 4000);
  await readFileContents(files.docs, quick ? 1500 : 4000);

  return files;
}

async function readFileContents(fileList, maxChars) {
  for (const file of fileList) {
    try {
      const content = await fs.readFile(file.fullPath, 'utf8');
      file.fullContent = content;
      file.content = content.length > maxChars ? content.slice(0, maxChars) + '\n... [truncated]' : content;
    } catch (error) {
      file.fullContent = '';
      file.content = `[Error reading file: ${error.message}]`;
    }
  }
}

export function buildFileTree(treeItems) {
  const lines = [];
  for (const item of treeItems) {
    const indent = '  '.repeat(item.depth);
    lines.push(`${indent}${item.type === 'dir' ? path.posix.basename(item.path) + '/' : path.posix.basename(item.path)}`);
  }
  return lines.join('\n');
}

export async function getGitInfo(rootDir = process.cwd()) {
  const run = (args) => execFileSync('git', args, {
    cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024
  });
  try {
    run(['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { log: '', status: '', branch: '', head: '', diffStat: '', available: false };
  }
  const safe = (args) => { try { return run(args); } catch { return ''; } };
  // context-memo's own output is not project work
  const notOurs = (line) => !/(^|\s|")\.recall(\/|"|$)/.test(line);
  return {
    available: true,
    branch: safe(['branch', '--show-current']).trim(),
    head: safe(['rev-parse', 'HEAD']).trim(),
    log: safe(['log', '-20', '--date=short', '--pretty=format:%h %ad %s']),
    status: safe(['status', '--short', '--untracked-files=all', '--', '.', ':(exclude).recall']).split('\n').filter(notOurs).join('\n'),
    diffStat: safe(['diff', 'HEAD', '--stat', '--', '.', ':(exclude).recall']).split('\n').filter(notOurs).join('\n').slice(0, 4000)
  };
}
