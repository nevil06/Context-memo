/**
 * LLM judge for semantic claims.
 *
 * Sends the project's source + git log and the list of AI-written statements to
 * a (stronger) judge model, which labels each statement:
 *   SUPPORTED     – the code/git/config clearly supports it
 *   CONTRADICTED  – the code shows it is false
 *   UNSUPPORTED   – a factual claim with no evidence (hallucination)
 *   NOT_A_CLAIM   – a plan, suggestion or instruction (e.g. next steps)
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { callLLMJson } from '../src/ai/llm.js';

const JUDGE_SCHEMA = {
  type: 'OBJECT',
  properties: { verdicts: { type: 'ARRAY', items: {
    type: 'OBJECT',
    properties: {
      id: { type: 'INTEGER' },
      verdict: { type: 'STRING', enum: ['SUPPORTED', 'CONTRADICTED', 'UNSUPPORTED', 'NOT_A_CLAIM'] },
      reason: { type: 'STRING' }
    },
    required: ['id', 'verdict', 'reason'],
    propertyOrdering: ['id', 'verdict', 'reason']
  } } },
  required: ['verdicts']
};

function projectDump(root, maxChars) {
  const out = [];
  let used = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (['.git', '.recall', 'node_modules', '.recall-committed'].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else {
        const rel = path.relative(root, full).replace(/\\/g, '/');
        if (/\.(png|jpg|gif|ico|lock)$|package-lock\.json$/.test(rel)) continue;
        let text = fs.readFileSync(full, 'utf8');
        if (text.length > 20000) text = text.slice(0, 20000) + '\n...[truncated]';
        if (used + text.length > maxChars) continue;
        used += text.length;
        out.push(`=== ${rel} ===\n${text}`);
      }
    }
  };
  walk(root);
  return out.join('\n\n');
}

function fileList(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['.git', '.recall', 'node_modules', '.recall-committed'].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  };
  walk(root);
  return out.sort();
}

function gitDump(root) {
  try {
    const log = execFileSync('git', ['log', '-20', '--date=short', '--pretty=format:%h %ad %s'], { cwd: root, encoding: 'utf8' });
    const status = execFileSync('git', ['status', '--short'], { cwd: root, encoding: 'utf8' });
    const diff = execFileSync('git', ['diff', 'HEAD'], { cwd: root, encoding: 'utf8' }).slice(0, 20000);
    return `git log:\n${log}\n\ngit status:\n${status || '(clean)'}\n\ngit diff HEAD:\n${diff || '(none)'}`;
  } catch {
    return 'no git';
  }
}

/**
 * @param {string} root
 * @param {Array<{field, text}>} statements
 * @param {{provider, model, apiKey, baseUrl}} ai - judge model (any provider)
 */
export async function judgeStatements(root, statements, ai) {
  if (!statements.length) return [];
  const numbered = statements.map((s, i) => `${i + 1}. [${s.field}] ${s.text.replace(/\s+/g, ' ').trim()}`).join('\n');
  const prompt = `You are a strict fact-checker. Below is a software project (all files, git history and uncommitted diff) and a list of statements an AI wrote about it.

Label EVERY statement:
- SUPPORTED: the files/git clearly support it (paraphrase and reasonable summarisation are fine).
- CONTRADICTED: the files/git show it is false (e.g. claims a feature works that is a stub, wrong file/function, wrong behaviour).
- UNSUPPORTED: it asserts a specific fact about the project that nothing in the files/git supports (hallucination).
- NOT_A_CLAIM: a suggestion, plan, instruction or next step rather than a statement of fact about the current project.
Statements in task_state.last_task, task_state.current_problem and task_state.completed_recently ARE factual claims about what the developers did or what the problem is: they must be supported by the git history, uncommitted diff or code (an AI describing its own analysis, e.g. "verified files", is UNSUPPORTED).

Only the files in the FILE LIST exist. Code that imports/requires a file that is not in the list will crash, so any statement that functionality depending on a missing file works is CONTRADICTED.
Judge the CURRENT state of the files (including uncommitted changes). Documentation files are part of the project but may be stale: a statement that repeats a doc claim the code contradicts is CONTRADICTED.

Return JSON: {"verdicts": [{"id": <number>, "verdict": ..., "reason": <short>}]} with one object per statement.

## STATEMENTS
${numbered}

## FILE LIST
${fileList(root).join('\n')}

## GIT
${gitDump(root)}

## FILES
${projectDump(root, 700000)}
`;
  const { data } = await callLLMJson(prompt, { ...ai, schema: JUDGE_SCHEMA, temperature: 0, maxOutputTokens: 65536, retries: 8, noFallback: true });
  const verdicts = data.verdicts;
  return statements.map((s, i) => {
    const v = verdicts.find(x => x.id === i + 1) || { verdict: 'NO_VERDICT', reason: 'judge returned no verdict' };
    return { ...s, verdict: v.verdict, reason: v.reason };
  });
}
