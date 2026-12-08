/**
 * Test helpers: materialise eval fixtures as real git repos and run the CLI.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = path.join(REPO, 'bin', 'memo.js');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export function tmpDir(prefix = 'memo-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function loadFixture(name) {
  return import(pathToFileURL(path.join(REPO, 'eval', 'fixtures', `${name}.js`)).href);
}

/** Create the fixture as a git repo with its commit history and uncommitted edits */
export async function materialiseFixture(name, dir = tmpDir(`memo-${name}-`)) {
  const fixture = await loadFixture(name);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  const written = new Set();
  const write = (rel) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, fixture.files[rel]);
    written.add(rel);
  };
  let day = 1;
  for (const c of fixture.git.commits) {
    c.files.forEach(write);
    git(dir, 'add', '-A');
    const date = `2026-11-${String(day++).padStart(2, '0')}T10:00:00`;
    execFileSync('git', ['commit', '-q', '-m', c.message], { cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  }
  const rest = Object.keys(fixture.files).filter(f => !written.has(f));
  if (rest.length) {
    rest.forEach(write);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'Add remaining files');
  }
  for (const [rel, fn] of Object.entries(fixture.git.uncommitted || {})) {
    const full = path.join(dir, rel);
    fs.writeFileSync(full, fn(fs.readFileSync(full, 'utf8')));
  }
  fs.mkdirSync(path.join(dir, '.recall'), { recursive: true });
  return { dir, fixture };
}

// Never let a test reach a real provider with a real key
const PROVIDER_ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_PROFILE',
  'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY',
  'MEMO_PROVIDER', 'MEMO_MODEL', 'MEMO_BASE_URL', 'ANTHROPIC_BASE_URL'];

export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of PROVIDER_ENV) delete env[k];
  return { ...env, MEMO_HOME: extra.MEMO_HOME || tmpDir('memo-home-'), MEMO_RETRY_BASE_MS: '5', NO_COLOR: '1', FORCE_COLOR: '0', ...extra };
}

/** Run the CLI; returns {status, stdout, stderr} */
export function runCli(args, { cwd, env, timeout = 120000 } = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, env: env || cleanEnv(), encoding: 'utf8', timeout });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', output: (res.stdout || '') + (res.stderr || '') };
}

/** Same as runCli, but async (needed while an in-process mock server must keep serving) */
export function runCliAsync(args, { cwd, env, timeout = 120000 } = {}) {
  return new Promise((resolve) => {
    import('child_process').then(({ spawn }) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd, env: env || cleanEnv() });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      const timer = setTimeout(() => child.kill(), timeout);
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr, output: stdout + stderr });
      });
    });
  });
}
