import path from 'path';
import yaml from 'js-yaml';
import { buildFileTree } from './scanner.js';

/**
 * Prompt builder for the semantic (AI) layer.
 *
 * The AI is ONLY asked for things that need reasoning (purpose, roles, progress,
 * task state, decisions, handoff). Everything structural (files, exports,
 * dependencies, god nodes, env vars, entry points, stack) is computed locally and
 * given to the model as verified evidence; the model's output for those is never
 * used.
 */

const STATUS_ENUM = ['complete', 'in_progress', 'broken', 'stub', 'not_started', 'unknown'];
const PHASE_ENUM = ['just_started', 'early', 'mid', 'nearly_complete', 'complete'];

const S = (description) => ({ type: 'STRING', description });
const LIST = (description) => ({ type: 'ARRAY', items: { type: 'STRING' }, description });

/** Gemini responseSchema for the semantic memory */
export const SEMANTIC_SCHEMA = {
  type: 'OBJECT',
  properties: {
    purpose: S('2-3 sentences: what problem the project solves, for whom'),
    type: S('One of: CLI, library, REST API, web app, SaaS, mobile app, desktop app, service, script collection, monorepo, other'),
    constraints: S('Real constraints evidenced in code/config/docs, or empty string'),
    non_goals: S('Explicitly stated non-goals, or empty string'),
    data_flow: S('Input to output end-to-end in 1-2 sentences, naming real files'),
    components: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          file: S('Exact path copied from the FILE INDEX'),
          role: S('One sentence: what this file does, based on its code'),
          status: { type: 'STRING', enum: STATUS_ENUM }
        },
        required: ['file', 'role', 'status'],
        propertyOrdering: ['file', 'role', 'status']
      }
    },
    api_endpoints: LIST('HTTP endpoints actually defined in code: "METHOD /path - purpose (file)". Empty if none'),
    data_models: LIST('Main data structures/schemas defined in code, with file. Empty if none'),
    external_services: LIST('External APIs/DBs/services the code actually calls'),
    progress: {
      type: 'OBJECT',
      properties: {
        percent_done: { type: 'INTEGER' },
        phase: { type: 'STRING', enum: PHASE_ENUM },
        what_works: LIST('Working features, each with the file(s) implementing it'),
        what_is_broken: LIST('Only bugs with concrete evidence in code/git/TODO markers; cite file path'),
        what_is_missing: LIST('Features referenced (docs/TODOs/stubs) but not implemented; cite evidence'),
        technical_debt: LIST('TODO/FIXME/hardcoded values/shortcuts; cite file:line when available')
      },
      required: ['percent_done', 'phase', 'what_works', 'what_is_broken', 'what_is_missing', 'technical_debt'],
      propertyOrdering: ['percent_done', 'phase', 'what_works', 'what_is_broken', 'what_is_missing', 'technical_debt']
    },
    task_state: {
      type: 'OBJECT',
      properties: {
        last_task: S('What was most recently being worked on, inferred from git commits/uncommitted changes'),
        current_problem: S('Most important unresolved issue, or "none known"'),
        continue_here: {
          type: 'OBJECT',
          properties: {
            file: S('Exact path from the FILE INDEX, or empty string if unknown'),
            location: S('Exact function/class name that exists in that file, or empty string'),
            instruction: S('Precise 1-2 sentence instruction for the next agent')
          },
          required: ['file', 'location', 'instruction'],
          propertyOrdering: ['file', 'location', 'instruction']
        },
        next_steps: LIST('3-5 concrete actionable tasks'),
        blocked_on: S('Blocker, or "nothing"'),
        completed_recently: LIST('Recently finished work, from git history')
      },
      required: ['last_task', 'current_problem', 'continue_here', 'next_steps', 'blocked_on', 'completed_recently'],
      propertyOrdering: ['last_task', 'current_problem', 'continue_here', 'next_steps', 'blocked_on', 'completed_recently']
    },
    decisions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { decision: S('What was decided'), why: S('Reason evidenced by code/docs/commits'), impact: S('What it affects') },
        required: ['decision', 'why', 'impact'],
        propertyOrdering: ['decision', 'why', 'impact']
      }
    },
    handoff_message: S('4-6 sentences for a NEW AI agent: what the project is, current state, what is broken, exactly where to continue, what NOT to touch')
  },
  required: ['purpose', 'type', 'constraints', 'non_goals', 'data_flow', 'components', 'api_endpoints', 'data_models',
    'external_services', 'progress', 'task_state', 'decisions', 'handoff_message'],
  propertyOrdering: ['purpose', 'type', 'constraints', 'non_goals', 'data_flow', 'components', 'api_endpoints',
    'data_models', 'external_services', 'progress', 'task_state', 'decisions', 'handoff_message']
};

const RULES = `RULES (accuracy is the top priority; a wrong statement is far worse than an omitted one):
1. Every claim must be supported by the evidence below. Never invent files, functions, classes, endpoints, env vars, packages or features.
2. When you mention a file, copy its exact path from the FILE INDEX. When you mention a function/class, use the exact name shown in the FILE INDEX or the code.
3. Source of truth order: CODE > GIT (commits, uncommitted changes) > VERIFIED FACTS > DOCUMENTATION. Docs and status reports may be outdated or aspirational; if a doc claims something the code does not show, do not repeat the claim.
4. Only list something in what_is_broken if there is concrete evidence (a FIXME/BUG marker, visibly wrong logic, an import of a missing file, a failing check). Cite the file path.
5. If you do not know something, use an empty string/list or "unknown" instead of guessing.
6. Component roles: one factual sentence about what the file's code does. Use status "unknown" unless the code clearly shows the state (e.g. "stub" for placeholder functions, "in_progress" for files with TODOs for core behaviour).
7. An import listed under BROKEN IMPORTS points to a file that does not exist: the importing code will fail when it runs. Report it in what_is_broken and never describe functionality that depends on the missing file as working or complete.
8. last_task describes what the DEVELOPERS were doing, as evidenced by uncommitted changes (if any) or else the latest commits. Never describe your own analysis (e.g. "verified files", "updated task state") as a task.
9. Functions listed under STUBS are placeholders that do not work. Never describe them, or features that depend on them, as working, implemented or live (even if a README says so); list them in what_is_missing instead.
10. Do not state counts (numbers of files, dependencies, endpoints ...) unless the number appears in VERIFIED FACTS. Do not name packages, services, functions, classes or env vars that do not appear in the evidence.
11. api_endpoints: only routes whose path string literally appears in the code, as "METHOD /full/path - purpose (file)". external_services: only services the code actually calls or configures (dependency, client code, env var). data_models: only types/classes/tables defined in the code, as "Name - description (file)".
12. continue_here must point to a real file from the FILE INDEX and, if given, a function/class that exists in that file. Its purpose is to resume the developer's interrupted work: if WORK IN PROGRESS lists files, continue_here.file MUST be one of them (the most relevant one) unless that work is clearly finished. Otherwise base it on the latest commits and open TODO markers.`;

function factsBlock(facts) {
  const lines = [];
  lines.push(`name: ${facts.name}`);
  if (facts.description) lines.push(`description (from manifest/README): ${facts.description}`);
  lines.push(`languages: ${facts.languages.map(l => `${l.language} (${l.files} files)`).join(', ') || 'unknown'}`);
  lines.push(`stack: ${facts.stack.join(', ') || 'unknown'}`);
  lines.push(`entry_points: ${facts.entry_points.join(', ') || 'none detected'}`);
  if (facts.dependencies.runtime.length) lines.push(`runtime dependencies: ${facts.dependencies.runtime.join(', ')}`);
  if (facts.dependencies.dev.length) lines.push(`dev dependencies: ${facts.dependencies.dev.join(', ')}`);
  const scripts = Object.entries(facts.scripts || {});
  if (scripts.length) lines.push(`scripts:\n${scripts.map(([k, v]) => `  ${k}: ${v}`).join('\n')}`);
  lines.push(`environment variables read by the code: ${facts.environment_vars.map(e => `${e.name} (${e.used_in.join(', ')})`).join('; ') || 'none'}`);
  lines.push(`test files: ${facts.test_files}`);
  return lines.join('\n');
}

function fileIndexBlock(graph) {
  const lines = [];
  for (const node of [...graph.nodes].sort((a, b) => a.file.localeCompare(b.file))) {
    const parts = [`${node.file} (${node.loc} lines)`];
    if (node.parsed) {
      const named = node.namedExports || node.exports;
      if (named.length) parts.push(`exports: ${named.slice(0, 25).join(', ')}${named.length > 25 ? ', ...' : ''}`);
      if (node.defaultExport) parts.push(`default export: ${node.defaultExport}`);
      const fnNames = node.functions.map(f => f.name).filter(n => !node.exports.includes(n));
      if (fnNames.length) parts.push(`internal functions: ${fnNames.slice(0, 15).join(', ')}${fnNames.length > 15 ? ', ...' : ''}`);
      for (const c of node.classes) {
        parts.push(`class ${c.name}{${c.methods.map(m => m.name).slice(0, 20).join(', ')}}`);
      }
      if (node.dependsOn?.length) parts.push(`imports: ${node.dependsOn.join(', ')}`);
      const pkgs = [...new Set(node.imports.filter(i => i.resolution === 'external').map(i => i.source))];
      if (pkgs.length) parts.push(`packages: ${pkgs.join(', ')}`);
      if (node.importedBy?.length) parts.push(`imported by ${node.importedBy.length} files`);
    }
    lines.push('- ' + parts.join(' | '));
  }
  return lines.join('\n');
}

/** Code files with uncommitted changes (modified, added or untracked) */
export function workInProgressFiles(gitInfo, graph) {
  const codeFiles = new Set(graph.nodes.map(n => n.file));
  return (gitInfo?.status || '').split('\n')
    .map(l => l.slice(3).trim().replace(/^"|"$/g, ''))
    .map(p => (p.includes(' -> ') ? p.split(' -> ')[1] : p))
    .flatMap(p => (p.endsWith('/') ? [...codeFiles].filter(f => f.startsWith(p)) : [p]))
    .filter(p => codeFiles.has(p));
}

function gitBlock(gitInfo, graph) {
  if (!gitInfo?.available) return 'Not a git repository.';
  const wip = graph ? workInProgressFiles(gitInfo, graph) : [];
  const lines = [`WORK IN PROGRESS (code files with uncommitted changes): ${wip.length ? wip.join(', ') : 'none'}`];
  lines.push(`branch: ${gitInfo.branch || '(detached)'}`);
  lines.push(`recent commits (newest first):\n${gitInfo.log || '(none)'}`);
  lines.push(`uncommitted changes (git status --short):\n${gitInfo.status || '(clean working tree)'}`);
  if (gitInfo.diffStat) lines.push(`uncommitted diff stat:\n${gitInfo.diffStat}`);
  return lines.join('\n');
}

function brokenImportsBlock(graph) {
  const broken = graph.edges.filter(e => e.kind === 'unresolved');
  if (!broken.length) return 'none';
  return broken.map(e => `${e.from} imports "${e.to}" (line ${e.line}) - no such file in the project`).join('\n');
}

function stubsBlock(facts) {
  if (!facts.stubs?.length) return 'none';
  return facts.stubs.map(s => `${s.file}:${s.line} ${s.function}() - body only throws/returns "not implemented"`).join('\n');
}

function todoBlock(facts) {
  if (!facts.todos.length) return 'none';
  return facts.todos.map(t => `${t.file}:${t.line} ${t.tag}: ${t.text}`).join('\n');
}

/**
 * Rank files for inclusion of their source text.
 */
function rankFiles(graph, facts, gitInfo, focusFiles = []) {
  const changedInGit = new Set((gitInfo?.status || '').split('\n').map(l => l.slice(3).trim().replace(/^"|"$/g, '')).filter(Boolean));
  const god = new Set(graph.godNodes.map(g => g.file));
  const entry = new Set(facts.entry_points);
  const focus = new Set(focusFiles);
  const score = (n) => (focus.has(n.file) ? 1000 : 0) + (changedInGit.has(n.file) ? 500 : 0) +
    (entry.has(n.file) ? 300 : 0) + (god.has(n.file) ? 200 : 0) + (n.importedBy?.length || 0) * 5 +
    (/(^|\/)(tests?|__tests__)\/|[._-](test|spec)\.|(^|\/)test[-_]/.test(n.file) ? -50 : 0);
  return [...graph.nodes].sort((a, b) => score(b) - score(a) || a.file.localeCompare(b.file));
}

function codeBlock(files, graph, facts, gitInfo, budgetChars, focusFiles) {
  const byPath = new Map(files.code.map(f => [f.path, f]));
  const out = [];
  let used = 0;
  const omitted = [];
  const perFileCap = 16000;
  for (const node of rankFiles(graph, facts, gitInfo, focusFiles)) {
    const f = byPath.get(node.file);
    if (!f) continue;
    let text = f.fullContent ?? f.content ?? '';
    if (text.length > perFileCap) text = text.slice(0, perFileCap) + `\n... [truncated: ${text.length - perFileCap} more chars]`;
    if (used + text.length > budgetChars) {
      omitted.push(node.file);
      continue;
    }
    used += text.length;
    out.push(`=== ${node.file} ===\n${text}`);
  }
  if (omitted.length) out.push(`[source omitted for size; see FILE INDEX for their symbols: ${omitted.join(', ')}]`);
  return out.join('\n\n');
}

function docsBlock(files, budgetChars) {
  const docs = [...files.docs].sort((a, b) => {
    const ra = /^readme/i.test(path.posix.basename(a.path)) ? (a.path.includes('/') ? 1 : 0) : 2;
    const rb = /^readme/i.test(path.posix.basename(b.path)) ? (b.path.includes('/') ? 1 : 0) : 2;
    return ra - rb || a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path);
  });
  const out = [];
  let used = 0;
  for (const d of docs) {
    const text = d.content || '';
    if (used + text.length > budgetChars) {
      out.push(`=== ${d.path} === [not included for size]`);
      continue;
    }
    used += text.length;
    out.push(`=== ${d.path} ===\n${text}`);
  }
  return out.join('\n\n');
}

function configBlock(files) {
  return files.config.map(f => `=== ${f.path} ===\n${f.content}`).join('\n\n');
}

function developerNotesBlock(manualTaskState) {
  if (!manualTaskState) return '';
  const { updated_by, ...ts } = manualTaskState;
  return `\n## DEVELOPER-RECORDED TASK STATE (written by the developer with \`memo update\`${ts.updated_at ? ` at ${ts.updated_at}` : ''}; treat as authoritative for task_state unless git shows it is finished)\n${yaml.dump(ts, { lineWidth: -1, noRefs: true })}`;
}

function historyBlock(historyContext) {
  if (!historyContext) return '';
  return `\n## VERIFIED PRIOR SESSION HISTORY (from local history index - ground truth, do not contradict)\n${historyContext}\nOnly state a decision/fact as settled if it appears above or in the code itself. If you are inferring rather than citing, prefix the line with "[inference]".\n`;
}

/**
 * Full (first-scan) prompt
 */
export function buildSemanticPrompt({ files, graph, facts, gitInfo, historyContext, quick = false, manualTaskState = null }) {
  const codeBudget = quick ? 120000 : 600000;
  const docBudget = quick ? 15000 : 60000;
  return `You are analyzing a software project to write the semantic part of a memory file that lets a new AI coding agent continue the work without re-reading the codebase.

${RULES}

Return JSON matching the response schema. In "components", include one entry for EVERY file in the FILE INDEX (copy paths exactly).
${historyBlock(historyContext)}${developerNotesBlock(manualTaskState)}
## VERIFIED FACTS (computed locally from manifests and code - correct by construction)
${factsBlock(facts)}

## FILE INDEX (every code file; exports and imports extracted by AST parsing)
${fileIndexBlock(graph)}

## MOST CONNECTED FILES (god nodes)
${graph.godNodes.map(g => `- ${g.file}: ${g.why_critical}`).join('\n') || 'none'}

## GIT
${gitBlock(gitInfo, graph)}

## BROKEN IMPORTS (import targets that do not exist)
${brokenImportsBlock(graph)}

## STUBS (functions that are NOT implemented)
${stubsBlock(facts)}

## TODO / FIXME MARKERS IN CODE
${todoBlock(facts)}

## FILE TREE
${buildFileTree(files.tree)}

## CONFIGURATION FILES
${configBlock(files)}

## DOCUMENTATION (may be outdated - verify against code)
${docsBlock(files, docBudget)}

## SOURCE CODE
${codeBlock(files, graph, facts, gitInfo, codeBudget, [])}

Remember the RULES. Return only the JSON object.`;
}

/**
 * Incremental prompt: previous semantic memory + changed files
 */
export function buildIncrementalSemanticPrompt({ files, graph, facts, gitInfo, historyContext, previousMemory, changeInfo, quick = false, manualTaskState = null }) {
  const prev = {
    purpose: previousMemory?.project?.purpose,
    type: previousMemory?.project?.type,
    constraints: previousMemory?.project?.constraints,
    non_goals: previousMemory?.project?.non_goals,
    data_flow: previousMemory?.knowledge_graph?.data_flow,
    api_endpoints: previousMemory?.knowledge_graph?.api_endpoints,
    data_models: previousMemory?.knowledge_graph?.data_models,
    external_services: previousMemory?.knowledge_graph?.external_services,
    progress: previousMemory?.progress,
    task_state: previousMemory?.task_state,
    decisions: previousMemory?.decisions,
    handoff_message: previousMemory?.handoff_message
  };
  const focus = [...changeInfo.changed, ...changeInfo.added];
  const codeBudget = quick ? 80000 : 300000;
  return `You are UPDATING an existing project memory after code changes. Keep previous information that is still true, correct anything the changes made false, and remove statements about removed files.

${RULES}

In "components", include entries ONLY for these changed/added files (copy paths exactly): ${focus.join(', ') || '(none)'}.
Return the complete JSON object (all other fields fully updated, not just the diff).
${historyBlock(historyContext)}${developerNotesBlock(manualTaskState)}
## PREVIOUS MEMORY (semantic part)
${yaml.dump(prev, { lineWidth: -1, noRefs: true })}

## CHANGES SINCE LAST SCAN
changed: ${changeInfo.changed.join(', ') || 'none'}
added: ${changeInfo.added.join(', ') || 'none'}
removed: ${changeInfo.removed.join(', ') || 'none'}

## VERIFIED FACTS (computed locally - correct by construction)
${factsBlock(facts)}

## FILE INDEX (every code file)
${fileIndexBlock(graph)}

## GIT
${gitBlock(gitInfo, graph)}

## BROKEN IMPORTS (import targets that do not exist)
${brokenImportsBlock(graph)}

## STUBS (functions that are NOT implemented)
${stubsBlock(facts)}

## TODO / FIXME MARKERS IN CODE
${todoBlock(facts)}

## SOURCE OF CHANGED / ADDED FILES (and other important files as budget allows)
${codeBlock(files, graph, facts, gitInfo, codeBudget, focus)}

Remember the RULES. Return only the JSON object.`;
}

/** Response schema for the fact-check pass */
export const FACT_CHECK_SCHEMA = {
  type: 'OBJECT',
  properties: {
    verdicts: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'INTEGER' },
          verdict: { type: 'STRING', enum: ['SUPPORTED', 'CONTRADICTED', 'UNSUPPORTED', 'NOT_A_CLAIM'] },
          reason: S('Short reason, citing the evidence')
        },
        required: ['id', 'verdict', 'reason'],
        propertyOrdering: ['id', 'verdict', 'reason']
      }
    }
  },
  required: ['verdicts']
};

/**
 * Fact-check prompt: the statements that survived deterministic verification,
 * with the evidence they must be supported by.
 */
export function buildFactCheckPrompt({ files, graph, facts, gitInfo, statements, focusFiles = [], quick = false }) {
  const numbered = statements.map((s, i) => `${i + 1}. [${s.field}] ${s.text.replace(/\s+/g, ' ').trim()}`).join('\n');
  const codeBudget = quick ? 100000 : 400000;
  return `You are a strict fact-checker. An AI wrote the statements below about a software project. Check EVERY statement against the evidence (code, git history, verified facts) and label it:
- SUPPORTED: the evidence clearly supports it (paraphrase and reasonable summarisation are fine).
- CONTRADICTED: the evidence shows it is false (e.g. a feature described as working is a stub or missing, wrong file/function/behaviour, a number that does not match).
- UNSUPPORTED: it asserts a specific fact about the project that nothing in the evidence supports (a hallucination), including claims that only stale documentation makes.
- NOT_A_CLAIM: a suggestion, plan, instruction or next step rather than a statement about the current project.

Rules:
- Source of truth order: CODE > GIT > VERIFIED FACTS > DOCUMENTATION. Documentation may be outdated or aspirational: a statement that only a doc supports, but the code does not, is UNSUPPORTED (or CONTRADICTED if the code shows otherwise).
- Functions listed under STUBS do not work. A statement that such a function or the feature built on it works / is implemented is CONTRADICTED.
- An import listed under BROKEN IMPORTS will fail at runtime: claiming functionality that depends on it works is CONTRADICTED.
- task_state statements (last_task, current_problem, blocked_on) are factual claims about what the developers did or what the problem is: they must be supported by the git history, uncommitted changes, TODO markers or code.
- Judge the CURRENT state of the files, including uncommitted changes.
- Source code shown may be partial for very large projects; if a statement is about a file whose code is not shown, use the FILE INDEX, and only mark UNSUPPORTED if the index and the rest of the evidence give no support.

Return JSON: {"verdicts": [{"id": <statement number>, "verdict": ..., "reason": <short>}]} with one entry per statement.

## STATEMENTS
${numbered}

## VERIFIED FACTS (computed locally from manifests and code)
${factsBlock(facts)}

## FILE INDEX (every code file; exports and imports extracted by AST parsing)
${fileIndexBlock(graph)}

## GIT
${gitBlock(gitInfo, graph)}

## BROKEN IMPORTS (import targets that do not exist)
${brokenImportsBlock(graph)}

## STUBS (functions that are NOT implemented)
${stubsBlock(facts)}

## TODO / FIXME MARKERS IN CODE
${todoBlock(facts)}

## CONFIGURATION FILES
${configBlock(files)}

## DOCUMENTATION (may be outdated)
${docsBlock(files, quick ? 10000 : 30000)}

## SOURCE CODE
${codeBlock(files, graph, facts, gitInfo, codeBudget, focusFiles)}

Return only the JSON object.`;
}

export { STATUS_ENUM, PHASE_ENUM };
