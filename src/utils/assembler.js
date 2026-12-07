/**
 * Briefing assembler: turns memory.yaml into a paste-ready agent briefing.
 */

const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const joinList = (v) => asList(v).map(x => (typeof x === 'object' && x ? x.name || x.language || JSON.stringify(x) : x)).join(', ');

export function buildBriefing(memory, taskState, mode = 'full') {
  if (mode === 'quick') return buildQuickBriefing(memory, taskState);
  if (mode === 'onboard') return buildFullBriefing(memory, taskState) + '\n\n' + buildOnboardPrompt();
  return buildFullBriefing(memory, taskState);
}

function progressLine(progress) {
  if (progress.percent_done == null) return progress.phase && progress.phase !== 'unknown' ? progress.phase : 'progress not analysed';
  return `${progress.percent_done}% complete | ${progress.phase || 'unknown'}`;
}

function continueLines(task) {
  const ch = task.continue_here || {};
  const lines = [];
  if (!ch.file && !ch.instruction) return lines;
  if (ch.file) lines.push(`**File:** \`${ch.file}\``);
  if (ch.location) lines.push(`**Location:** ${ch.location}`);
  if (ch.instruction) lines.push(`**What to do:** ${ch.instruction}`);
  return lines;
}

function buildQuickBriefing(memory, taskState) {
  const lines = [];
  const proj = memory.project || {};
  const progress = memory.progress || {};
  const task = taskState || memory.task_state || {};

  lines.push(`# ${proj.name || 'Project'} — Quick Brief`);
  lines.push(`> ${progressLine(progress)}`);
  if (proj.purpose) lines.push(proj.purpose);
  lines.push('');
  if (task.last_task) lines.push(`Last task: ${task.last_task}`);
  if (task.current_problem) lines.push(`Current problem: ${task.current_problem}`);
  const cont = continueLines(task);
  if (cont.length) {
    lines.push('');
    lines.push('▶ Continue at:');
    lines.push(...cont);
  }
  if (task.next_steps?.length) {
    lines.push('');
    lines.push('Next steps:');
    task.next_steps.slice(0, 3).forEach((step, i) => lines.push(`${i + 1}. ${step}`));
  }
  return lines.join('\n');
}

function buildFullBriefing(memory, taskState) {
  const lines = [];
  const proj = memory.project || {};
  const kg = memory.knowledge_graph || {};
  const progress = memory.progress || {};
  const task = taskState || memory.task_state || {};
  const decisions = memory.decisions || [];
  const meta = memory._meta || {};

  lines.push(`# Agent Briefing — ${proj.name || 'Project'}`);
  lines.push(`> ${progressLine(progress)}${meta.generated_at ? ` | memory generated ${meta.generated_at.slice(0, 16).replace('T', ' ')} UTC` : ''}`);
  lines.push('');

  if (memory.handoff_message) {
    lines.push('## 🤖 Read This First');
    lines.push(String(memory.handoff_message).trim());
    lines.push('');
  }

  lines.push('## Project');
  if (proj.purpose) lines.push(`**Purpose:** ${proj.purpose}`);
  if (proj.type && proj.type !== 'unknown') lines.push(`**Type:** ${proj.type}`);
  if (asList(proj.stack).length) lines.push(`**Stack:** ${joinList(proj.stack)}`);
  if (asList(proj.entry_points).length) lines.push(`**Entry points:** ${joinList(proj.entry_points)}`);
  const scripts = Object.entries(proj.scripts || {});
  if (scripts.length) lines.push(`**Scripts:** ${scripts.map(([k, v]) => `\`${k}\`: ${v}`).join('; ')}`);
  const env = asList(proj.environment_vars);
  if (env.length) {
    lines.push(`**Environment variables:** ${env.map(e => (typeof e === 'object' ? `${e.name} (${asList(e.used_in).join(', ')})` : e)).join('; ')}`);
  }
  if (proj.constraints) lines.push(`**Constraints:** ${proj.constraints}`);
  if (proj.non_goals) lines.push(`**Non-goals:** ${proj.non_goals}`);
  lines.push('');

  if (kg.god_nodes?.length) {
    lines.push('## 🧠 Most Connected Files');
    kg.god_nodes.forEach(node => lines.push(`- \`${node.file}\` — ${node.why_critical}`));
    lines.push('');
  }

  if (kg.components?.length) {
    lines.push('## Architecture');
    if (kg.data_flow) {
      lines.push(`**Flow:** ${kg.data_flow}`);
      lines.push('');
    }
    for (const comp of kg.components) {
      const status = comp.status ? ` [${comp.status}]` : '';
      lines.push(`- \`${comp.file}\`${status}${comp.role ? ` — ${comp.role}` : ''}`);
      const deps = asList(comp.depends_on);
      if (deps.length) lines.push(`  imports: ${deps.join(', ')}`);
    }
    lines.push('');
  }

  if (kg.api_endpoints?.length) {
    lines.push('## API Endpoints');
    kg.api_endpoints.forEach(e => lines.push(`- ${e}`));
    lines.push('');
  }
  if (kg.external_services?.length) {
    lines.push('## External Services');
    kg.external_services.forEach(e => lines.push(`- ${e}`));
    lines.push('');
  }

  lines.push(`## Progress — ${progressLine(progress)}`);
  const section = (title, items) => {
    if (!items?.length) return;
    lines.push(`**${title}:**`);
    items.forEach(item => lines.push(`- ${item}`));
    lines.push('');
  };
  section('✅ Working', progress.what_works);
  section('❌ Broken', progress.what_is_broken);
  section('⬜ Missing', progress.what_is_missing);
  section('⚠️ Tech debt', progress.technical_debt);

  if (memory.todos?.length) {
    lines.push('**TODO/FIXME markers in code:**');
    memory.todos.slice(0, 15).forEach(t => lines.push(`- ${t.file}:${t.line} ${t.tag}: ${t.text}`));
    if (memory.todos.length > 15) lines.push(`- … ${memory.todos.length - 15} more`);
    lines.push('');
  }

  const cont = continueLines(task);
  if (cont.length) {
    lines.push('## ▶ Continue Exactly Here');
    lines.push(...cont);
    lines.push('');
  }
  if (task.last_task) {
    lines.push('## Last Task');
    lines.push(task.last_task);
    lines.push('');
  }
  if (task.current_problem) {
    lines.push('## Current Problem');
    lines.push(task.current_problem);
    lines.push('');
  }
  if (task.next_steps?.length) {
    lines.push('## Next Steps');
    task.next_steps.forEach((step, i) => lines.push(`${i + 1}. ${step}`));
    lines.push('');
  }
  if (task.blocked_on && !['nothing', 'unknown', ''].includes(String(task.blocked_on).toLowerCase())) {
    lines.push(`**Blocked on:** ${task.blocked_on}`);
    lines.push('');
  }

  if (decisions.length) {
    lines.push('## Key Decisions');
    decisions.forEach(dec => lines.push(`- **${dec.decision}**${dec.why ? `: ${dec.why}` : ''}${dec.impact ? ` | Impact: ${dec.impact}` : ''}`));
    lines.push('');
  }

  const v = memory._verification;
  if (v && v.references_checked) {
    lines.push(`_Memory verification: ${v.references_verified}/${v.references_checked} file/symbol references checked against the code; structure (files, imports, exports, entry points, env vars) is computed locally._`);
    lines.push('');
  }

  lines.push('---');
  lines.push('Confirm you understand this project, then wait for my instruction.');
  return lines.join('\n');
}

function buildOnboardPrompt() {
  return `Before proceeding, please summarize back to me:
1. What this project is
2. Current progress and state
3. Where you will continue working

This confirms you've read and understood the briefing.`;
}

export function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}
