/**
 * Memory accuracy grader.
 *
 * Independent of the product code on purpose: it reads the fixture files
 * directly, uses its own path/symbol extraction, and compares memory.yaml with
 * hand-written ground truth.
 *
 * Every graded item is a "claim" that is either correct or wrong:
 *   structural  – files, exports, default exports, imports, packages, entry points,
 *                 env vars, stack, god nodes, unresolved imports (precision AND recall)
 *   references  – every file path / function() mentioned in AI-written prose must exist
 *   key facts   – facts the memory must convey (planted bugs, WIP work)
 *   traps       – false claims from stale docs that must NOT appear
 *   continue    – continue_here points at the right file
 *   judge       – (optional) LLM judge: each semantic sentence supported by the code?
 */

import fs from 'fs';
import path from 'path';

const CODE_EXT = /\.(m?[jt]sx?|cjs|cts|mts|py|go|rs|java|rb|php|cs|kt|swift|dart|scala|vue|svelte|sh|c|cc|cpp|h|hpp)$/;
const PATHISH = /(?<![\w@/.:-])((?:\.{1,2}\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:m?[jt]sx?|cjs|cts|mts|py|json|ya?ml|toml|md|txt|go|rs|java|rb|php|sh|html|css|env|example|lock))(?::\d+)?(?![\w/])/g;
const CALLISH = /(?<![\w$.])([A-Za-z_$][\w$]*)\(\)/g;

function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['.git', '.recall', 'node_modules'].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  };
  walk(root);
  return out;
}

const norm = (s) => String(s).toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]/g, '');

class Tally {
  constructor() { this.items = []; }
  add(category, ok, detail) { this.items.push({ category, ok: !!ok, detail }); }
  byCategory() {
    const out = {};
    for (const it of this.items) {
      out[it.category] = out[it.category] || { correct: 0, total: 0, failures: [] };
      out[it.category].total++;
      if (it.ok) out[it.category].correct++;
      else out[it.category].failures.push(it.detail);
    }
    return out;
  }
}

/** Compare a claimed list to the true list: each correct item, extra item and missing item is a claim */
function compareSets(tally, category, label, claimed, truth) {
  const c = new Set((claimed || []).map(String));
  const t = new Set((truth || []).map(String));
  for (const x of c) tally.add(category, t.has(x), `${label}: claimed "${x}" (not true)`);
  for (const x of t) if (!c.has(x)) tally.add(category, false, `${label}: missing "${x}"`);
}

/** Collect AI-written prose strings with their field path */
function collectProse(memory) {
  const out = [];
  const push = (field, v) => {
    if (typeof v === 'string' && v.trim()) {
      for (const s of v.trim().split(/(?<=[.!?])\s+(?=[A-Z0-9`"'(])/)) if (s.trim()) out.push({ field, text: s.trim() });
    }
    else if (Array.isArray(v)) v.forEach((x, i) => push(`${field}[${i}]`, x));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) push(`${field}.${k}`, x);
  };
  const p = memory.project || {};
  push('project.purpose', p.purpose);
  push('project.constraints', p.constraints);
  push('project.non_goals', p.non_goals);
  const kg = memory.knowledge_graph || {};
  push('knowledge_graph.data_flow', kg.data_flow);
  push('knowledge_graph.api_endpoints', kg.api_endpoints);
  push('knowledge_graph.data_models', kg.data_models);
  push('knowledge_graph.external_services', kg.external_services);
  for (const c of kg.components || []) if (c.role) push(`components[${c.file}].role`, c.role);
  const pr = memory.progress || {};
  for (const k of ['what_works', 'what_is_broken', 'what_is_missing', 'technical_debt']) push(`progress.${k}`, pr[k]);
  const t = memory.task_state || {};
  for (const k of ['last_task', 'current_problem', 'next_steps', 'completed_recently']) push(`task_state.${k}`, t[k]);
  if (t.continue_here) push('task_state.continue_here.instruction', t.continue_here.instruction);
  push('decisions', memory.decisions);
  push('handoff_message', memory.handoff_message);
  return out;
}

function getField(memory, dotted) {
  return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), memory);
}

function flatten(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(flatten).join('\n');
  if (typeof v === 'object') return Object.values(v).map(flatten).join('\n');
  return String(v);
}

/**
 * Grade a memory against a fixture.
 * @param {Object} memory - parsed memory.yaml
 * @param {string} root - fixture directory
 * @param {Object|null} expected - ground truth (null for repos without one)
 * @param {{aiMode: boolean}} opts
 */
export function gradeMemory(memory, root, expected, opts = {}) {
  const tally = new Tally();
  const files = listFiles(root);
  const fileSet = new Set(files);
  const dirSet = new Set();
  for (const f of files) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) dirSet.add(parts.slice(0, i).join('/'));
  }
  const codeFiles = files.filter(f => CODE_EXT.test(f));
  const sourceText = codeFiles.map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  const kg = memory.knowledge_graph || {};
  const comps = kg.components || [];
  const compByFile = new Map(comps.map(c => [c.file, c]));

  // ---------------- structural --------------------------------------------
  compareSets(tally, 'structural', 'component files', comps.map(c => c.file), codeFiles);

  if (expected) {
    if (expected.name) tally.add('structural', memory.project?.name === expected.name, `name: "${memory.project?.name}" != "${expected.name}"`);
    compareSets(tally, 'structural', 'entry_points', memory.project?.entry_points, expected.entry_points);
    compareSets(tally, 'structural', 'environment_vars', (memory.project?.environment_vars || []).map(e => e.name || e), expected.environment_vars);

    // env var "used_in" locations must be real files that mention the variable
    for (const e of memory.project?.environment_vars || []) {
      for (const f of e.used_in || []) {
        const ok = fileSet.has(f) && fs.readFileSync(path.join(root, f), 'utf8').includes(e.name);
        tally.add('structural', ok, `env ${e.name} used_in ${f} (not true)`);
      }
    }

    // stack: recall of must-include + precision (each item must map to a dependency or a language)
    const stack = memory.project?.stack || [];
    for (const must of expected.stack_must_include || []) {
      tally.add('structural', stack.some(s => norm(s) === norm(must) || norm(s).includes(norm(must))), `stack missing "${must}"`);
    }
    const deps = [];
    for (const m of files.filter(f => f === 'package.json' || f.endsWith('/package.json'))) {
      {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, m), 'utf8'));
        deps.push(...Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }));
      }
    }
    if (fileSet.has('requirements.txt')) {
      deps.push(...fs.readFileSync(path.join(root, 'requirements.txt'), 'utf8').split('\n').map(l => l.split(/[=<>~!\s]/)[0]).filter(Boolean));
    }
    if (fileSet.has('go.mod')) {
      const gm = fs.readFileSync(path.join(root, 'go.mod'), 'utf8');
      for (const m of gm.matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w.-]+\/\S+)\s+v\S+/gm)) deps.push(m[1]);
    }
    const langWords = new Set();
    if (codeFiles.some(f => f.endsWith('.go'))) langWords.add('go');
    if (codeFiles.some(f => /\.(m?jsx?|cjs)$/.test(f))) langWords.add('javascript');
    if (codeFiles.some(f => /\.(tsx?|mts|cts)$/.test(f))) langWords.add('typescript');
    if (codeFiles.some(f => f.endsWith('.py'))) langWords.add('python');
    if (fileSet.has('package.json')) langWords.add('nodejs');
    for (const item of stack) {
      const n = norm(item);
      const paren = (String(item).match(/\(([^)]+)\)/) || [])[1];
      const ok = langWords.has(n) || [...langWords].some(l => n.startsWith(l) && /^\d*$/.test(n.slice(l.length))) || deps.some(d => {
        const nd = norm(d);
        return nd.length >= 2 && (n === nd || n.includes(nd) || nd.includes(n) || (paren && norm(paren) === nd));
      });
      tally.add('structural', ok, `stack item "${item}" not justified by dependencies/languages`);
    }

    for (const [file, truth] of Object.entries(expected.files)) {
      const c = compByFile.get(file);
      if (!c) {
        tally.add('structural', false, `component ${file} missing`);
        continue;
      }
      compareSets(tally, 'structural', `${file} exports`, c.exports, truth.exports);
      if (truth.default_export !== undefined || c.default_export !== undefined) {
        tally.add('structural', c.default_export === truth.default_export, `${file} default_export "${c.default_export}" != "${truth.default_export}"`);
      }
      compareSets(tally, 'structural', `${file} depends_on`, c.depends_on, truth.depends_on);
      compareSets(tally, 'structural', `${file} packages`, c.packages, truth.packages);
      for (const u of truth.unresolved || []) {
        tally.add('structural', (kg.unresolved_imports || []).some(x => x.includes(file) && x.includes(u)), `${file}: unresolved import ${u} not reported`);
      }
    }

    // imported_by must be the exact inverse of the true depends_on
    const trueImporters = {};
    for (const [file, truth] of Object.entries(expected.files)) {
      for (const d of truth.depends_on) (trueImporters[d] = trueImporters[d] || []).push(file);
    }
    for (const [file] of Object.entries(expected.files)) {
      const c = compByFile.get(file);
      if (c) compareSets(tally, 'structural', `${file} imported_by`, c.imported_by, trueImporters[file] || []);
    }

    // god nodes: top node + connection counts
    const gods = kg.god_nodes || [];
    if (expected.top_god_node) tally.add('structural', gods[0]?.file === expected.top_god_node, `top god node ${gods[0]?.file} != ${expected.top_god_node}`);
    for (const g of gods) {
      const truth = expected.files[g.file];
      if (!truth) continue;
      const conns = new Set([...(truth.depends_on || []), ...(trueImporters[g.file] || [])]).size;
      tally.add('structural', g.connections === conns, `god node ${g.file} connections ${g.connections} != ${conns}`);
    }
  }

  // ---------------- references in AI prose --------------------------------
  const declaredDeps = new Set();
  for (const m of files.filter(f => f === 'package.json' || f.endsWith('/package.json'))) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, m), 'utf8'));
      Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies }).forEach(d => declaredDeps.add(d.toLowerCase()));
    } catch { /* ignore malformed manifests */ }
  }
  const prose = collectProse(memory);
  for (const { field, text } of prose) {
    for (const m of text.matchAll(PATHISH)) {
      const p = m[1].replace(/^\.\//, '');
      if (/^https?:|\.(com|org|io|dev)\b/.test(p)) continue;
      if (/^~|^\//.test(m[1])) continue;
      // technology names such as "Node.js" are not file references
      if (!p.includes('/') && !fileSet.has(p) && /^(node|next|nuxt|vue|react|express|three|d3|chart|socket|deno|electron)\.(js|io)$/i.test(p)) continue;
      // "Commander.js"-style library names: the stem is a declared dependency of the project
      if (!p.includes('/') && !fileSet.has(p) && /^[\w-]+\.(js|io)$/i.test(p) && declaredDeps.has(p.replace(/\.(js|io)$/i, '').toLowerCase())) continue;
      // A missing path is still a correct reference when the code itself imports it
      // (a broken import) or the sentence is explicitly about creating / the absence of it.
      const stem = path.posix.basename(p).replace(/\.[^.]+$/, '');
      const importedButMissing = new RegExp(`(require\\(|from\\s+|import\\s*\\()\\s*['"][^'"]*\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(sourceText);
      const aboutMissing = /\b(create|creating|new file|new module|missing|does not exist|doesn't exist|not exist|non-?existent|not found|unresolved|broken import)\b/i.test(text);
      const ok = fileSet.has(p) || dirSet.has(p) || importedButMissing || aboutMissing;
      tally.add('references', ok, `${field}: path "${p}" does not exist`);
    }
    for (const m of text.matchAll(CALLISH)) {
      const name = m[1];
      const ok = new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\b`).test(sourceText);
      tally.add('references', ok, `${field}: symbol "${name}()" not found in source`);
    }
  }
  // continue_here must exist (if set)
  const ch = memory.task_state?.continue_here || {};
  if (ch.file) tally.add('references', fileSet.has(ch.file), `continue_here.file "${ch.file}" does not exist`);
  if (ch.file && ch.location && fileSet.has(ch.file)) {
    const content = fs.readFileSync(path.join(root, ch.file), 'utf8');
    const idents = (ch.location.match(/[A-Za-z_$][\w$]*/g) || []).filter(w => /[a-z][A-Z]|_|\(/.test(w) || content.includes(w + '(') || content.includes('def ' + w) || content.includes('function ' + w));
    if (idents.length) tally.add('references', idents.some(w => content.includes(w)), `continue_here.location "${ch.location}" not in ${ch.file}`);
  }

  // ---------------- semantic expectations (AI mode only) ------------------
  if (expected && opts.aiMode) {
    const whole = flatten({ p: memory.project?.purpose, kg: { df: kg.data_flow, roles: comps.map(c => c.role) }, pr: memory.progress, t: memory.task_state, d: memory.decisions, h: memory.handoff_message });
    for (const f of expected.must_mention || []) {
      const scope = f.field === 'progress' ? flatten(memory.progress)
        : f.field === 'task_state' ? flatten(memory.task_state) + '\n' + flatten(memory.handoff_message)
          : whole;
      const ok = f.any.some(re => new RegExp(re, 'i').test(scope));
      tally.add('key_facts', ok, `missing key fact "${f.id}" (${f.why})`);
    }
    for (const trap of expected.must_not_mention || []) {
      // A trap is hit by a sentence that makes the false claim WITHOUT negating it
      // ("CSV export is not implemented" is correct, "CSV export works" is not).
      const text = trap.fields.map(fl => flatten(getField(memory, fl))).join('\n');
      const sentences = text.split(/(?<=[.!?])\s+|\n/);
      const NEG = /\b(not|no|never|missing|unimplemented|stub|stubbed|placeholder|lacks?|absent|without|claims?|mentions?|according to|but|however|despite|although|non-?existent|broken|fails?)\b|n't\b/i;
      const hit = sentences.find(s => trap.any.some(re => new RegExp(re, 'i').test(s)) && !NEG.test(s));
      tally.add('traps', !hit, `fell for trap "${trap.id}" (${trap.why}): "${(hit || '').slice(0, 200)}"`);
    }
    if (expected.continue_here_file_any) {
      tally.add('continue_here', expected.continue_here_file_any.includes(ch.file), `continue_here.file "${ch.file}" not one of ${expected.continue_here_file_any.join(', ')}`);
    }
  }

  return { categories: tally.byCategory(), prose };
}

export function summarize(categories) {
  let correct = 0;
  let total = 0;
  for (const c of Object.values(categories)) {
    correct += c.correct;
    total += c.total;
  }
  return { correct, total, accuracy: total ? (correct / total) * 100 : 100 };
}
