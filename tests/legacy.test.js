/**
 * Runs the older standalone test scripts (tests/legacy/test-*.js) inside a
 * sandbox copy of this project, so none of them can ever write to the real
 * .recall/ folder again.
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { REPO, tmpDir, cleanEnv, runCli } from './helpers/project.js';

const LEGACY = path.join(REPO, 'tests', 'legacy');
let sandbox;

before(() => {
  sandbox = tmpDir('memo-legacy-');
  for (const d of ['src', 'bin']) fs.cpSync(path.join(REPO, d), path.join(sandbox, d), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(sandbox, 'package.json'));
  // symlink-free access to dependencies for scripts that resolve from cwd
  fs.mkdirSync(path.join(sandbox, '.recall'));
  const scan = runCli(['scan', '--local', '--yes'], { cwd: sandbox, env: cleanEnv() });
  assert.equal(scan.status, 0, scan.output);
});

describe('legacy test scripts (sandboxed)', () => {
  const scripts = fs.readdirSync(LEGACY).filter(f => /^test-.*\.js$/.test(f)).sort();
  for (const script of scripts) {
    test(script, () => {
      const before = fs.existsSync(path.join(REPO, '.recall', 'memory.yaml'))
        ? fs.readFileSync(path.join(REPO, '.recall', 'memory.yaml'), 'utf8') : null;
      const res = spawnSync(process.execPath, [path.join(LEGACY, script)], { cwd: sandbox, env: cleanEnv(), encoding: 'utf8', timeout: 120000 });
      assert.equal(res.status, 0, `${script} failed:\n${(res.stdout || '').slice(-3000)}\n${(res.stderr || '').slice(-3000)}`);
      const after = fs.existsSync(path.join(REPO, '.recall', 'memory.yaml'))
        ? fs.readFileSync(path.join(REPO, '.recall', 'memory.yaml'), 'utf8') : null;
      assert.equal(after, before, `${script} modified the real .recall/memory.yaml`);
    });
  }
});
