/**
 * AI fact-check pass (provider-neutral).
 *
 * Deterministic verification removes every reference that does not exist. What
 * it cannot see is a sentence that only uses real names but says something
 * false ("Stripe payments work" when the payment function is a stub). This pass
 * sends each remaining AI-written statement back to a model together with the
 * evidence and removes statements labelled CONTRADICTED or UNSUPPORTED.
 *
 * It fails safe: if the check cannot run, the memory keeps its
 * deterministically verified content and the report says the check was skipped.
 */

import { buildFactCheckPrompt, FACT_CHECK_SCHEMA } from '../utils/prompt.js';
import { callLLMJson } from '../ai/llm.js';

const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=[A-Z0-9`"'(\[])/;
const FILE_TOKEN = /(?<![\w@/.:-])((?:[\w.-]+\/)*[\w.-]+\.[a-z]{1,5})(?![\w/])/gi;

// Items generated locally (not by the AI) never need fact-checking
const isGenerated = (text) => /which does not exist in the project$/.test(text);

/**
 * Collect fact-checkable statements with a way to remove each one.
 * Prose fields are split into sentences; list items are one statement each.
 */
export function collectStatements(memory) {
  const slots = [];
  const prose = (field, owner, key) => {
    const v = owner?.[key];
    if (typeof v !== 'string' || !v.trim()) return;
    slots.push({ kind: 'prose', field, owner, key, parts: v.trim().split(SENTENCE_SPLIT) });
  };
  const list = (field, owner, key) => {
    const arr = owner?.[key];
    if (!Array.isArray(arr)) return;
    arr.forEach((item, i) => {
      if (typeof item === 'string' && item.trim() && !isGenerated(item)) slots.push({ kind: 'item', field: `${field}[${i}]`, owner: arr, key: i, parts: [item] });
    });
  };

  const p = memory.project || {};
  prose('project.purpose', p, 'purpose');
  prose('project.constraints', p, 'constraints');
  prose('project.non_goals', p, 'non_goals');
  const kg = memory.knowledge_graph || {};
  prose('knowledge_graph.data_flow', kg, 'data_flow');
  list('knowledge_graph.api_endpoints', kg, 'api_endpoints');
  list('knowledge_graph.data_models', kg, 'data_models');
  list('knowledge_graph.external_services', kg, 'external_services');
  for (const c of kg.components || []) prose(`components[${c.file}].role`, c, 'role');
  const pr = memory.progress || {};
  for (const k of ['what_works', 'what_is_broken', 'what_is_missing', 'technical_debt']) list(`progress.${k}`, pr, k);
  const t = memory.task_state || {};
  prose('task_state.last_task', t, 'last_task');
  prose('task_state.current_problem', t, 'current_problem');
  if (t.blocked_on && !/^(nothing|none|unknown)\.?$/i.test(String(t.blocked_on).trim())) prose('task_state.blocked_on', t, 'blocked_on');
  list('task_state.next_steps', t, 'next_steps');
  if (t.continue_here) prose('task_state.continue_here.instruction', t.continue_here, 'instruction');
  (memory.decisions || []).forEach((d, i) => {
    if (d && d.decision) slots.push({ kind: 'decision', field: `decisions[${i}]`, owner: memory.decisions, key: i, parts: [`Decision: ${d.decision}. Why: ${d.why}. Impact: ${d.impact}`] });
  });
  prose('handoff_message', memory, 'handoff_message');

  const statements = [];
  for (const slot of slots) {
    slot.ids = slot.parts.map(text => {
      statements.push({ field: slot.field, text });
      return statements.length; // 1-based id
    });
  }
  return { slots, statements };
}

/**
 * Run the fact-check and remove refuted statements from `memory` in place.
 * @param {Object} memory
 * @param {Object} ctx - { files, graph, facts, gitInfo, quick }
 * @param {Object} ai - { provider, model, apiKey, baseUrl, log }
 * @returns {Promise<Object>} report
 */
export async function factCheckMemory(memory, ctx, ai) {
  const { slots, statements } = collectStatements(memory);
  const report = { ran: false, checked: statements.length, supported: 0, not_a_claim: 0, removed: [], no_verdict: 0 };
  if (!statements.length) return { ...report, ran: true };

  // Show the code of the files the statements talk about first
  const fileSet = new Set(ctx.graph.nodes.map(n => n.file));
  const focus = [...new Set(statements.flatMap(s => [...s.text.matchAll(FILE_TOKEN)].map(m => m[1].replace(/^\.\//, ''))).filter(f => fileSet.has(f)))];

  const prompt = buildFactCheckPrompt({ ...ctx, statements, focusFiles: focus });
  const { data, model } = await callLLMJson(prompt, {
    provider: ai.provider, model: ai.model, apiKey: ai.apiKey, baseUrl: ai.baseUrl,
    schema: FACT_CHECK_SCHEMA, temperature: 0, log: ai.log, maxOutputTokens: 32768
  });
  report.ran = true;
  report.model = model;

  const verdictById = new Map();
  for (const v of data.verdicts || []) if (Number.isInteger(v.id)) verdictById.set(v.id, v);

  const refuted = new Set();
  for (let i = 1; i <= statements.length; i++) {
    const v = verdictById.get(i);
    if (!v || !v.verdict) report.no_verdict++;
    else if (v.verdict === 'SUPPORTED') report.supported++;
    else if (v.verdict === 'NOT_A_CLAIM') report.not_a_claim++;
    else {
      refuted.add(i);
      report.removed.push({ field: statements[i - 1].field, claim: statements[i - 1].text, verdict: v.verdict, reason: v.reason });
    }
  }

  // Apply removals: prose keeps its surviving sentences, list items / decisions are dropped
  const dropItems = new Map(); // array -> Set(index)
  for (const slot of slots) {
    const kept = slot.parts.filter((_, j) => !refuted.has(slot.ids[j]));
    if (kept.length === slot.parts.length) continue;
    if (slot.kind === 'prose') slot.owner[slot.key] = kept.join(' ').trim();
    else {
      if (!dropItems.has(slot.owner)) dropItems.set(slot.owner, new Set());
      dropItems.get(slot.owner).add(slot.key);
    }
  }
  for (const [arr, idx] of dropItems) {
    const keep = arr.filter((_, i) => !idx.has(i));
    arr.length = 0;
    arr.push(...keep);
  }

  // Keep task state coherent after removals
  const ts = memory.task_state || {};
  if (!ts.current_problem && memory.progress?.what_is_broken?.length) ts.current_problem = memory.progress.what_is_broken[0];
  if (memory.project && !memory.project.purpose && ctx.facts?.description) memory.project.purpose = ctx.facts.description;
  return report;
}
