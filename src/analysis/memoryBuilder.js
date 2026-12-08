/**
 * Memory builder.
 *
 * Assembles .recall/memory.yaml from three layers:
 *   1. Deterministic facts + knowledge graph  (always authoritative)
 *   2. AI semantic analysis                    (purpose, roles, progress, task state ...)
 *   3. Verification                            (AI references checked against the project)
 */

import path from 'path';
import { MemoryVerifier } from '../verification/memoryVerifier.js';
import { STATUS_ENUM, PHASE_ENUM } from '../utils/prompt.js';

const posix = path.posix;
const str = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const strList = (v) => (Array.isArray(v) ? v.map(x => (typeof x === 'string' ? x.trim() : x)).filter(x => x !== '' && x != null) : []);

/** File contents by path for the verifier (code, config, docs) */
export function corpusFromFiles(files) {
  if (!files) return {};
  const pick = (list, key) => Object.fromEntries((list || []).map(f => [f.path, f[key] ?? f.fullContent ?? f.content ?? '']));
  return { code: pick(files.code, 'fullContent'), config: pick(files.config, 'content'), docs: pick(files.docs, 'content') };
}

/** Extract the semantic layer from a previously saved memory (for cache reuse / incremental scans) */
export function semanticFromMemory(memory) {
  if (!memory || typeof memory !== 'object') return null;
  const kg = memory.knowledge_graph || {};
  return {
    purpose: memory.project?.purpose,
    type: memory.project?.type,
    constraints: memory.project?.constraints,
    non_goals: memory.project?.non_goals,
    data_flow: kg.data_flow,
    components: (kg.components || []).filter(c => c.role).map(c => ({ file: c.file, role: c.role, status: c.status })),
    api_endpoints: kg.api_endpoints,
    data_models: kg.data_models,
    external_services: kg.external_services,
    progress: memory.progress,
    task_state: memory.task_state,
    decisions: memory.decisions,
    handoff_message: memory.handoff_message
  };
}

/** Deterministic task state from git (used in local mode) */
function taskStateFromGit(gitInfo, graph) {
  const commits = (gitInfo?.log || '').split('\n').filter(Boolean);
  const subject = (line) => line.replace(/^\S+\s+\d{4}-\d{2}-\d{2}\s+/, '');
  const changed = (gitInfo?.status || '').split('\n')
    .map(l => l.slice(3).trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
    .map(p => p.includes(' -> ') ? p.split(' -> ')[1] : p);
  const codeFiles = new Set(graph.nodes.map(n => n.file));
  const changedCode = changed.filter(p => codeFiles.has(p));
  return {
    last_task: commits.length ? `Last commit: ${subject(commits[0])}` : '',
    current_problem: '',
    continue_here: changedCode.length
      ? { file: changedCode[0], location: '', instruction: `Review the uncommitted changes in ${changedCode.join(', ')}.` }
      : { file: '', location: '', instruction: '' },
    next_steps: [],
    blocked_on: 'unknown',
    completed_recently: commits.slice(0, 5).map(line => {
      const m = line.match(/^\S+\s+(\d{4}-\d{2}-\d{2})\s+(.*)$/);
      return m ? `${m[2]} (${m[1]})` : line;
    }),
    uncommitted_changes: changed
  };
}

function localHandoff(facts, graph, taskState) {
  const parts = [];
  const langs = facts.languages.map(l => l.language).join('/') || 'software';
  parts.push(`${facts.name} is a ${langs} project${facts.description ? `: ${facts.description.replace(/\.$/, '')}` : ''}.`);
  if (facts.entry_points.length) parts.push(`Entry points: ${facts.entry_points.join(', ')}.`);
  if (graph.godNodes.length) parts.push(`Most connected files: ${graph.godNodes.slice(0, 3).map(g => g.file).join(', ')}.`);
  if (taskState.uncommitted_changes?.length) parts.push(`Uncommitted changes: ${taskState.uncommitted_changes.slice(0, 5).join(', ')}.`);
  parts.push('This memory was generated locally without AI analysis; run `memo scan` with an AI provider configured (Gemini, Claude, OpenAI-compatible or Ollama) for purpose, progress and task reasoning.');
  return parts.join(' ');
}

/**
 * Build the final memory object.
 * @param {Object} args
 * @param {Object} args.facts
 * @param {Object} args.graph
 * @param {Object|null} args.semantic - AI output (or reused semantic layer); null in local mode
 * @param {Object|null} args.previousSemantic - previous semantic layer (incremental merge of roles)
 * @param {string[]} args.allFiles
 * @param {Object} args.gitInfo
 */
export function buildMemory({ facts, graph, semantic, previousSemantic = null, allFiles, gitInfo, manualTaskState = null, files = null }) {
  const verifier = new MemoryVerifier(graph, allFiles, facts, corpusFromFiles(files));
  const ai = semantic || {};
  const local = !semantic;

  // ---- Component roles: exact path match only ---------------------------
  const roleByFile = new Map();
  const addRoles = (list) => {
    for (const c of list || []) {
      if (!c || typeof c.file !== 'string') continue;
      const res = verifier.checkPath(c.file.trim());
      if (res.status !== 'valid' && res.status !== 'fixed') continue;
      roleByFile.set(res.path, c);
    }
  };
  addRoles(previousSemantic?.components);
  addRoles(ai.components);

  const components = [...graph.nodes]
    .sort((a, b) => a.file.localeCompare(b.file))
    .map(node => {
      const c = roleByFile.get(node.file);
      const comp = { name: posix.basename(node.file, posix.extname(node.file)), file: node.file, language: node.language };
      if (c?.role) {
        const role = verifier.verifyProse(str(c.role), `components[${node.file}].role`, { positive: true });
        if (role) comp.role = role;
      }
      if (c?.status && STATUS_ENUM.includes(c.status) && c.status !== 'unknown') comp.status = c.status;
      // Stubs are facts from the code: a file whose exported functions are all placeholders is a stub
      const fileStubs = (facts.stubs || []).filter(s => s.file === node.file).map(s => s.function);
      if (fileStubs.length) {
        comp.stubs = fileStubs;
        if (verifier.stubFiles.has(node.file)) comp.status = 'stub';
        else if (comp.status === 'complete') comp.status = 'in_progress';
      }
      if (node.parsed) {
        comp.exports = node.namedExports || node.exports;
        if (node.defaultExport) comp.default_export = node.defaultExport;
        if (node.dependsOn?.length) comp.depends_on = node.dependsOn;
        const pkgs = [...new Set(node.imports.filter(i => i.resolution === 'external').map(i => i.source))].sort();
        if (pkgs.length) comp.packages = pkgs;
        if (node.importedBy?.length) comp.imported_by = node.importedBy;
      }
      return comp;
    });

  // ---- Progress ------------------------------------------------------------
  const p = ai.progress || {};
  const percent = Number.isFinite(Number(p.percent_done)) ? Math.max(0, Math.min(100, Math.round(Number(p.percent_done)))) : null;
  const progress = local ? {
    percent_done: null,
    phase: 'unknown',
    what_works: [],
    what_is_broken: [],
    what_is_missing: [],
    technical_debt: []
  } : {
    percent_done: percent,
    phase: PHASE_ENUM.includes(p.phase) ? p.phase : 'unknown',
    what_works: verifier.verifyList(strList(p.what_works), 'progress.what_works', { positive: true }),
    what_is_broken: verifier.verifyList(strList(p.what_is_broken), 'progress.what_is_broken'),
    what_is_missing: verifier.verifyList(strList(p.what_is_missing), 'progress.what_is_missing'),
    technical_debt: verifier.verifyList(strList(p.technical_debt), 'progress.technical_debt')
  };

  // Broken imports are facts from the code: always report them, whatever the AI said
  const brokenImports = graph.edges.filter(e => e.kind === 'unresolved')
    .map(e => `${e.from} imports "${e.to}" (line ${e.line}), which does not exist in the project`);
  for (const b of brokenImports) {
    const target = b.match(/"([^"]+)"/)[1];
    const from = b.split(' ')[0];
    const already = progress.what_is_broken.some(x => x.includes(from) && x.includes(path.posix.basename(target)));
    if (!already) progress.what_is_broken.push(b);
  }

  // ---- Task state ------------------------------------------------------------
  let taskState;
  if (local) {
    taskState = taskStateFromGit(gitInfo, graph);
    if (manualTaskState) {
      const { updated_by, updated_at, ...manual } = manualTaskState;
      taskState = { ...taskState, ...manual, completed_recently: taskState.completed_recently };
      if (manual.continue_here) taskState.continue_here = verifier.verifyContinueHere(manual.continue_here, graph);
    }
  } else {
    const t = ai.task_state || {};
    taskState = {
      last_task: verifier.verifyProse(str(t.last_task), 'task_state.last_task'),
      current_problem: verifier.verifyProse(str(t.current_problem), 'task_state.current_problem'),
      continue_here: verifier.verifyContinueHere(t.continue_here, graph),
      next_steps: verifier.verifyList(strList(t.next_steps), 'task_state.next_steps'),
      blocked_on: verifier.verifyProse(str(t.blocked_on), 'task_state.blocked_on') || 'nothing',
      // Recently completed work comes straight from git history: always factual
      completed_recently: gitInfo?.available
        ? taskStateFromGit(gitInfo, graph).completed_recently
        : verifier.verifyList(strList(t.completed_recently), 'task_state.completed_recently')
    };
    if (manualTaskState) {
      // The developer's own record wins for the fields they set
      for (const k of ['last_task', 'current_problem', 'next_steps', 'blocked_on']) {
        if (manualTaskState[k] && (!Array.isArray(manualTaskState[k]) || manualTaskState[k].length)) taskState[k] = manualTaskState[k];
      }
      if (manualTaskState.continue_here?.file || manualTaskState.continue_here?.instruction) {
        taskState.continue_here = verifier.verifyContinueHere(manualTaskState.continue_here, graph);
      }
    }
  }

  // "No problem" must not contradict a non-empty broken list
  const noProblem = /^(none( known)?|nothing|n\/a|no (known )?(issues|problems))\.?$/i;
  if ((!taskState.current_problem || noProblem.test(String(taskState.current_problem).trim())) && progress.what_is_broken.length) {
    taskState.current_problem = progress.what_is_broken[0];
  }

  // ---- Decisions -------------------------------------------------------------
  const decisions = [];
  for (const d of Array.isArray(ai.decisions) ? ai.decisions : []) {
    if (!d || typeof d !== 'object' || !d.decision) continue;
    const joined = [d.decision, d.why, d.impact].map(str).join(' || ');
    const { invalid } = verifier.verifyText(joined);
    if (invalid.length) {
      verifier.report.removed.push({ field: 'decisions', claim: str(d.decision), unverified: invalid });
      continue;
    }
    decisions.push({ decision: str(d.decision), why: str(d.why), impact: str(d.impact) });
  }

  const memory = {
    project: {
      name: facts.name,
      purpose: local ? (facts.description || '') : (verifier.verifyProse(str(ai.purpose), 'project.purpose', { positive: true }) || facts.description || ''),
      type: local ? 'unknown' : (str(ai.type) || 'unknown'),
      languages: facts.languages,
      stack: facts.stack,
      entry_points: facts.entry_points,
      environment_vars: facts.environment_vars,
      scripts: facts.scripts,
      dependencies: facts.dependencies,
      constraints: local ? '' : verifier.verifyProse(str(ai.constraints), 'project.constraints'),
      non_goals: local ? '' : verifier.verifyProse(str(ai.non_goals), 'project.non_goals')
    },
    knowledge_graph: {
      god_nodes: graph.godNodes.map(g => ({
        name: g.name, file: g.file, connections: g.connections, incoming: g.incoming, outgoing: g.outgoing,
        why_critical: g.why_critical
      })),
      data_flow: local ? '' : verifier.verifyProse(str(ai.data_flow), 'knowledge_graph.data_flow', { positive: true }),
      api_endpoints: local ? [] : verifier.verifyEndpoints(strList(ai.api_endpoints)),
      data_models: local ? [] : verifier.verifyModels(strList(ai.data_models)),
      external_services: local ? [] : verifier.verifyServices(strList(ai.external_services)),
      graph_stats: {
        files: graph.stats.totalFiles,
        parsed_files: graph.stats.parsedFiles,
        internal_connections: graph.stats.totalConnections,
        external_packages: graph.stats.externalPackages,
        unresolved_imports: graph.stats.unresolvedImports
      },
      components
    },
    progress,
    task_state: taskState,
    todos: facts.todos,
    decisions,
    handoff_message: local
      ? localHandoff(facts, graph, taskState)
      : verifier.verifyProse(str(ai.handoff_message), 'handoff_message', { positive: true })
  };
  if (facts.stubs?.length) memory.progress.stubs = facts.stubs.map(s => `${s.file}:${s.line} ${s.function}() is not implemented`);

  const unresolved = graph.edges.filter(e => e.kind === 'unresolved');
  if (unresolved.length) {
    memory.knowledge_graph.unresolved_imports = unresolved.slice(0, 30).map(e => `${e.from} -> ${e.to}`);
  }

  memory._verification = verifier.summary();
  return memory;
}
