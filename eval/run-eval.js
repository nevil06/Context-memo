#!/usr/bin/env node
/**
 * Accuracy benchmark for context-memo.
 *
 *   node eval/run-eval.js [--local] [--ai] [--judge] [--fixtures a,b] [--self] [--provider p] [--model m]
 *                         [--judge-provider p] [--judge-model m] [--no-fact-check] [--out dir]
 *
 * For each fixture: materialise the files in a temp dir, create the git history
 * (commits + uncommitted edits), run the real CLI (`memo scan --yes`), then
 * grade .recall/memory.yaml against hand-written ground truth (eval/grader.js).
 *
 * --local   grade `memo scan --local` (deterministic layer only)   [default if no mode given]
 * --ai      grade `memo scan` with the configured AI provider          needs an API key
 * --judge   also have an LLM judge fact-check every AI-written statement
 * --self    also scan a clean clone of this repository (references + judge only)
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import yaml from 'js-yaml';
import { gradeMemory, summarize } from './grader.js';
import { judgeStatements } from './judge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const CLI = path.join(REPO, 'bin', 'memo.js');

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : d;
};

const modes = [];
if (flag('--local')) modes.push('local');
if (flag('--ai')) modes.push('ai');
if (!modes.length) modes.push('local');
const useJudge = flag('--judge');
const model = opt('--model');
const provider = opt('--provider');
const judgeProvider = opt('--judge-provider');
const judgeModel = opt('--judge-model', judgeProvider && judgeProvider !== 'gemini' ? undefined : 'gemini-2.5-flash');
const outDir = opt('--out', path.join(os.tmpdir(), `memo-eval-${Date.now()}`));
const fixtureFilter = opt('--fixtures');

async function getAi(opts) {
  const { resolveAiConfig } = await import(pathToFileURL(path.join(REPO, 'src', 'commands', 'config.js')).href);
  return resolveAiConfig(opts);
}

function git(cwd, ...a) {
  return execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function materialise(fixture, dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'eval@example.com');
  git(dir, 'config', 'user.name', 'eval');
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
    execFileSync('git', ['commit', '-q', '-m', c.message], {
      cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
    });
  }
  // any files not mentioned in a commit get a final commit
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
}

function runScan(dir, mode) {
  const a = [CLI, 'scan', '--yes'];
  if (mode === 'local') a.push('--local');
  if (model && mode === 'ai') a.push('--model', model);
  if (provider && mode === 'ai') a.push('--provider', provider);
  if (flag('--no-fact-check') && mode === 'ai') a.push('--no-fact-check');
  const res = spawnSync(process.execPath, a, { cwd: dir, encoding: 'utf8', timeout: 600000 });
  const memPath = path.join(dir, '.recall', 'memory.yaml');
  if (res.status !== 0 || !fs.existsSync(memPath)) {
    throw new Error(`scan failed (exit ${res.status}):\n${(res.stdout || '').slice(-2000)}\n${(res.stderr || '').slice(-2000)}`);
  }
  return { memory: yaml.load(fs.readFileSync(memPath, 'utf8')), stdout: res.stdout };
}

function pct(c) {
  return c.total ? ((c.correct / c.total) * 100).toFixed(1) + '%' : 'n/a';
}

async function main() {
  const fixtureDir = path.join(__dirname, 'fixtures');
  let names = fs.readdirSync(fixtureDir).filter(f => f.endsWith('.js')).map(f => f.replace(/\.js$/, '')).sort();
  if (fixtureFilter) names = names.filter(n => fixtureFilter.split(',').includes(n));
  const scanAi = modes.includes('ai') ? await getAi({ provider, model }) : null;
  const judgeAi = useJudge ? await getAi({ provider: judgeProvider || 'gemini', model: judgeModel }) : null;
  for (const ai of [scanAi, judgeAi].filter(Boolean)) {
    if (!ai.apiKey && !ai.keyOptional) {
      console.error(`No API key for ${ai.label} (memo config --provider ${ai.provider} --key ...).`);
      process.exit(2);
    }
  }
  if (scanAi) console.log(`scan: ${scanAi.label} ${scanAi.model}${judgeAi ? `   judge: ${judgeAi.label} ${judgeAi.model}` : ''}
`);

  const targets = names.map(n => ({ name: n, load: async () => import(pathToFileURL(path.join(fixtureDir, `${n}.js`)).href) }));
  if (flag('--self')) targets.push({ name: 'self-repo', self: true });

  fs.mkdirSync(outDir, { recursive: true });
  const results = [];

  for (const mode of modes) {
    for (const t of targets) {
      const dir = path.join(outDir, mode, t.name);
      let expected = null;
      let fixture = null;
      const artifacts = path.join(outDir, mode, `${t.name}.artifacts`);
      fs.mkdirSync(artifacts, { recursive: true });

      const scanAndGrade = async (label, exp) => {
        process.stdout.write(`▶ [${mode}] ${label} ... `);
        const started = Date.now();
        const { memory } = runScan(dir, mode);
        const { categories, prose } = gradeMemory(memory, dir, exp, { aiMode: mode === 'ai' });

        if (useJudge && mode === 'ai') {
          let verdicts = [];
          try {
            verdicts = await judgeStatements(dir, prose, judgeAi);
          } catch (e) {
            console.log(`(judge unavailable: ${e.message.slice(0, 120)}) `);
          }
          const judged = { correct: 0, total: 0, failures: [], not_a_claim: 0 };
          for (const v of verdicts) {
            if (v.verdict === 'NOT_A_CLAIM') { judged.not_a_claim++; continue; }
            if (v.verdict === 'NO_VERDICT') continue;
            judged.total++;
            if (v.verdict === 'SUPPORTED') judged.correct++;
            else judged.failures.push(`${v.verdict} ${v.field}: "${v.text.slice(0, 160)}" — ${v.reason}`);
          }
          categories.judge = judged;
          fs.writeFileSync(path.join(artifacts, `judge-${label.replace(/\W+/g, '_')}.json`), JSON.stringify(verdicts, null, 2));
        }

        const s = summarize(categories);
        results.push({ mode, target: label, categories, summary: s, seconds: (Date.now() - started) / 1000, scanType: memory._meta?.scan_type, verification: memory._verification });
        console.log(`${s.accuracy.toFixed(1)}% (${s.correct}/${s.total}) [${memory._meta?.scan_type}] in ${((Date.now() - started) / 1000).toFixed(0)}s`);
        for (const [cat, c] of Object.entries(categories)) {
          console.log(`    ${cat.padEnd(14)} ${pct(c).padStart(7)}  (${c.correct}/${c.total})`);
          for (const f of c.failures.slice(0, 12)) console.log(`      ✗ ${f}`);
        }
        fs.copyFileSync(path.join(dir, '.recall', 'memory.yaml'), path.join(artifacts, `memory-${label.replace(/\W+/g, '_')}.yaml`));
      };

      try {
        if (t.self) {
          fs.mkdirSync(path.dirname(dir), { recursive: true });
          execFileSync('git', ['clone', '-q', REPO, dir]);
          // ignore any committed memory so we scan the code itself
          if (fs.existsSync(path.join(dir, '.recall'))) fs.renameSync(path.join(dir, '.recall'), path.join(dir, '.recall-committed'));
          fs.mkdirSync(path.join(dir, '.recall'));
        } else {
          fixture = await t.load();
          expected = fixture.expected;
          materialise(fixture, dir);
        }

        await scanAndGrade(t.name, expected);

        // Stage 2: commit the WIP, make the next change, incremental re-scan
        if (fixture?.next) {
          const n = fixture.next;
          git(dir, 'add', '-A', '--', '.', ':(exclude).recall');
          const date = '2026-11-20T10:00:00';
          execFileSync('git', ['commit', '-q', '-m', n.commit], { cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
          for (const [rel, fn] of Object.entries(n.uncommitted || {})) {
            const full = path.join(dir, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, fn(fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : ''));
          }
          const exp2 = {
            ...expected,
            ...n.expected,
            files: { ...expected.files, ...(n.expected.files_add || {}) },
            top_god_node: n.expected.top_god_node || expected.top_god_node
          };
          await scanAndGrade(`${t.name}+incremental`, exp2);
        }
      } catch (error) {
        console.log(`ERROR\n${error.message}`);
        results.push({ mode, target: t.name, error: error.message });
      }
    }
  }

  // Aggregate per mode
  console.log('\n══════════ SUMMARY ══════════');
  for (const mode of modes) {
    const agg = {};
    for (const r of results.filter(x => x.mode === mode && x.categories)) {
      for (const [cat, c] of Object.entries(r.categories)) {
        agg[cat] = agg[cat] || { correct: 0, total: 0 };
        agg[cat].correct += c.correct;
        agg[cat].total += c.total;
      }
    }
    const s = summarize(agg);
    console.log(`[${mode}] overall ${s.accuracy.toFixed(2)}% (${s.correct}/${s.total})`);
    for (const [cat, c] of Object.entries(agg)) console.log(`   ${cat.padEnd(14)} ${pct(c).padStart(7)}  (${c.correct}/${c.total})`);
    const errors = results.filter(x => x.mode === mode && x.error);
    if (errors.length) console.log(`   errors: ${errors.map(e => e.target).join(', ')}`);
  }
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`\nArtifacts: ${outDir}`);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
