/**
 * CLI smoke tests: every command runs and exits cleanly on a real project.
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { materialiseFixture, runCli, cleanEnv, tmpDir, REPO } from './helpers/project.js';

const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));

describe('help and version', () => {
  test('--version matches package.json', () => {
    const r = runCli(['--version']);
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), pkg.version);
  });
  for (const cmd of ['init', 'scan', 'update', 'load', 'status', 'install', 'config', 'watch', 'validate', 'health', 'trust', 'timeline', 'local']) {
    test(`${cmd} --help`, () => {
      const r = runCli([cmd, '--help']);
      assert.equal(r.status, 0, r.output);
      assert.match(r.stdout, /Usage: memo/);
    });
  }
  test('scan --help documents providers and fact-check', () => {
    const r = runCli(['scan', '--help']);
    assert.match(r.stdout, /--provider/);
    assert.match(r.stdout, /--no-fact-check/);
  });
});

describe('full local workflow on a fresh project', () => {
  let dir;
  let env;
  before(async () => {
    ({ dir } = await materialiseFixture('python-flask'));
    fs.rmSync(path.join(dir, '.recall'), { recursive: true, force: true });
    env = cleanEnv();
  });

  test('init creates .recall/', () => {
    const r = runCli(['init'], { cwd: dir, env });
    assert.equal(r.status, 0, r.output);
    assert.ok(fs.existsSync(path.join(dir, '.recall')));
  });

  test('scan --local writes valid memory with no AI content', () => {
    const r = runCli(['scan', '--local', '--yes'], { cwd: dir, env });
    assert.equal(r.status, 0, r.output);
    const m = yaml.load(fs.readFileSync(path.join(dir, '.recall', 'memory.yaml'), 'utf8'));
    assert.equal(m._meta.model, 'local-only');
    assert.ok(m.knowledge_graph.components.length > 0);
    assert.ok(fs.existsSync(path.join(dir, '.recall', 'graph.json')));
    assert.ok(fs.existsSync(path.join(dir, '.recall', 'task_state.yaml')));
  });

  test('scan --dry-run writes nothing', () => {
    const before = fs.readFileSync(path.join(dir, '.recall', 'memory.yaml'), 'utf8');
    const r = runCli(['scan', '--local', '--dry-run'], { cwd: dir, env });
    assert.equal(r.status, 0, r.output);
    assert.equal(fs.readFileSync(path.join(dir, '.recall', 'memory.yaml'), 'utf8'), before);
  });

  for (const mode of ['quick', 'full', 'onboard']) {
    test(`load --mode=${mode}`, () => {
      const r = runCli(['load', `--mode=${mode}`], { cwd: dir, env });
      assert.equal(r.status, 0, r.output);
      assert.ok(r.stdout.length > 50);
    });
  }

  test('status', () => {
    const r = runCli(['status'], { cwd: dir, env });
    assert.equal(r.status, 0, r.output);
  });

  test('update (non-interactive) records the developer task state and the next scan keeps it', () => {
    const r = runCli(['update', 'Finishing the export endpoint', '--file', 'app/routes.py', '--next', 'add tests | ship it', '--progress', '70'], { cwd: dir, env });
    assert.equal(r.status, 0, r.output);
    const ts = yaml.load(fs.readFileSync(path.join(dir, '.recall', 'task_state.yaml'), 'utf8'));
    assert.match(JSON.stringify(ts), /Finishing the export endpoint/);
    assert.equal(runCli(['scan', '--local', '--yes'], { cwd: dir, env }).status, 0);
    const m = yaml.load(fs.readFileSync(path.join(dir, '.recall', 'memory.yaml'), 'utf8'));
    assert.match(JSON.stringify(m.task_state), /Finishing the export endpoint/);
    assert.equal(m.task_state.continue_here.file, 'app/routes.py');
    assert.deepEqual(m.task_state.next_steps, ['add tests', 'ship it']);
    assert.equal(m.task_state.updated_by, undefined, 'internal marker stays out of memory.yaml');
  });

  test('update refuses a continue_here file that does not exist', () => {
    const r = runCli(['update', 'x', '--file', 'app/nope.py'], { cwd: dir, env });
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /does not exist/);
    const ts = yaml.load(fs.readFileSync(path.join(dir, '.recall', 'task_state.yaml'), 'utf8'));
    assert.equal(ts.continue_here.file, '');
  });

  for (const cmd of [['validate'], ['health', '--format', 'summary'], ['trust', '--format', 'summary'], ['timeline']]) {
    test(cmd.join(' '), () => {
      const r = runCli(cmd, { cwd: dir, env });
      assert.ok(r.status === 0 || r.status === null || r.status === 1, r.output);
      assert.ok(!/TypeError|ReferenceError|SyntaxError|Cannot read properties/.test(r.output), r.output);
    });
  }

  test('scan without .recall/ asks for init', () => {
    const empty = tmpDir('memo-empty-');
    const r = runCli(['scan', '--local', '--yes'], { cwd: empty, env });
    assert.equal(r.status, 1);
    assert.match(r.output, /memo init/);
  });
});
