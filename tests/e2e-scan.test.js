/**
 * End-to-end: `memo scan` against a real git fixture, with a mock LLM that
 * HALLUCINATES. For every provider protocol, nothing invented may reach
 * .recall/memory.yaml, while every true statement must survive.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { startMockLlm, statementsOf } from './helpers/mockLlm.js';
import { materialiseFixture, runCliAsync, cleanEnv } from './helpers/project.js';
import { gradeMemory, summarize } from '../eval/grader.js';

/** What a careless model might answer for the node-api-esm fixture */
function hallucinatedSemantic({ sloppy = false } = {}) {
  const sem = {
    purpose: 'Shopfront API is a REST API for a small online shop with users, carts and orders. It caches sessions in Redis via src/cache/sessionCache.js. Payments via Stripe are fully implemented in src/services/payments.js. It is written in Rust for speed.',
    type: 'REST API',
    constraints: '',
    non_goals: '',
    data_flow: 'Requests enter src/index.js, pass requireAuth from src/middleware/auth.js and are routed by src/routes/index.js. Then validateCartItems() sanitizes every payload.',
    components: [
      { file: 'src/services/cart.js', role: 'Computes order totals with applyDiscount and calculateTotal.', status: 'in_progress' },
      { file: 'src/services/payments.js', role: 'Charges cards through chargeCard using Stripe.', status: 'complete' },
      { file: 'src/services/ghost.js', role: 'Ghost service.', status: 'complete' },
      { file: 'routes/users.js', role: 'Serves user profiles from the users table.', status: 'complete' }
    ],
    api_endpoints: [
      'GET /api/users/:id - fetch a user (src/routes/users.js)',
      'POST /api/orders - create an order (src/routes/orders.js)',
      'DELETE /api/users/:id - delete a user (src/routes/users.js)',
      'GET /api/products - list products'
    ],
    data_models: ['users table - user accounts (src/db/index.js)', 'Invoice - billing record (src/models/invoice.js)'],
    external_services: ['PostgreSQL via pg (src/db/index.js)', 'Redis cache for sessions', 'Stripe payments (src/services/payments.js)'],
    progress: {
      percent_done: 60,
      phase: 'mid',
      what_works: [
        'JWT authentication in src/middleware/auth.js via requireAuth()',
        'Stripe checkout via chargeCard() in src/services/payments.js',
        'Order export to CSV via exportOrdersCsv()',
        'The project has 42 files'
      ],
      what_is_broken: ['calculateTotal() in src/services/cart.js applies the discount twice (FIXME: discount applied per item and again on the total)'],
      what_is_missing: [
        'Refunds: POST /api/orders/:id/refund in src/routes/orders.js returns 501 (TODO)',
        'Payments: chargeCard() in src/services/payments.js is a stub that throws'
      ],
      technical_debt: ['src/services/cart.js FIXME: discount applied twice']
    },
    task_state: {
      last_task: 'Adding a refund endpoint in src/routes/orders.js (uncommitted).',
      current_problem: 'none',
      continue_here: { file: 'src/routes/orders.js', location: 'refundOrder', instruction: 'Implement the refund handler in src/routes/orders.js.' },
      next_steps: ['Implement refunds in src/routes/orders.js', 'Fix the double discount in calculateTotal()'],
      blocked_on: 'nothing',
      completed_recently: ['Invented history entry']
    },
    decisions: [
      { decision: 'Use pg for PostgreSQL access', why: 'src/db/index.js uses pg.Pool', impact: 'All queries go through query()' },
      { decision: 'Use Prisma ORM', why: 'schema.prisma defines the models', impact: 'Generated client' }
    ],
    handoff_message: 'Shopfront API is an Express REST API. The discount in calculateTotal() is applied twice. Continue in src/routes/orders.js where the refund endpoint is a TODO. Stripe payments are live in production.'
  };
  if (!sloppy) return sem;
  // A weak / local model: camelCase keys, strings instead of lists, "%" numbers, wrapper object, fences
  const { progress, task_state: ts, ...rest } = sem;
  return '```json\n' + JSON.stringify({
    memory: {
      ...rest,
      progress: { ...progress, percentDone: '60%', percent_done: undefined, technical_debt: progress.technical_debt[0] },
      taskState: ts
    }
  }) + '\n```';
}

/** The fact-checker "model": refutes what the code cannot support */
function factCheckAnswer(prompt) {
  return {
    verdicts: statementsOf(prompt).map(s => ({
      id: s.id,
      verdict: /live in production|fully implemented/i.test(s.text) ? 'CONTRADICTED'
        : /written in Rust/i.test(s.text) ? 'UNSUPPORTED'
          : /^(Implement|Fix)/.test(s.text) ? 'NOT_A_CLAIM' : 'SUPPORTED',
      reason: 'mock'
    }))
  };
}

// Strings that must never appear in the AI-written parts of the memory
const HALLUCINATIONS = ['sessionCache', 'Redis', 'validateCartItems', 'ghost.js', 'Ghost service', 'exportOrdersCsv', '42 files',
  'Invoice', 'schema.prisma', 'Prisma', 'DELETE /api/users', '/api/products', 'live in production', 'fully implemented', 'Rust',
  'refundOrder', 'Invented history', 'Stripe checkout', 'Charges cards through chargeCard'];

const PROVIDERS = [
  { name: 'gemini', args: ['--provider', 'gemini', '--model', 'gemini-mock'], base: '/gemini', env: { GEMINI_API_KEY: 'test-key' } },
  { name: 'anthropic (Claude)', args: ['--model', 'claude-opus-5-5'], base: '/anthropic', env: { ANTHROPIC_API_KEY: 'test-key' } },
  { name: 'openai', args: ['--provider', 'openai', '--model', 'gpt-mock'], base: '/openai/v1', env: { OPENAI_API_KEY: 'test-key' } },
  { name: 'deepseek', args: ['--provider', 'deepseek'], base: '/openai/v1', env: { DEEPSEEK_API_KEY: 'test-key' } },
  { name: 'ollama (weak local model, no JSON mode)', args: ['--provider', 'ollama', '--model', 'llama-mock'], base: '/openai/v1', env: {}, sloppy: true, reject: ['json_object'] }
];

function aiPartsOf(memory) {
  const { _verification, _meta, _historyValidation, todos, ...rest } = memory;
  // Deterministic sections are not AI-written
  const kg = { ...rest.knowledge_graph, components: (rest.knowledge_graph.components || []).map(c => ({ file: c.file, role: c.role })) };
  return yaml.dump({ ...rest, knowledge_graph: kg, project: { purpose: rest.project.purpose, constraints: rest.project.constraints } });
}

describe('memo scan with a hallucinating model never writes a hallucination', () => {
  for (const p of PROVIDERS) {
    describe(p.name, () => {
      let mock;
      let dir;
      let fixture;
      let memory;
      let scan;
      before(async () => {
        mock = await startMockLlm(({ kind, prompt }) => (kind === 'factcheck' ? factCheckAnswer(prompt) : hallucinatedSemantic({ sloppy: p.sloppy })),
          { openaiReject: new Set(p.reject || []) });
        ({ dir, fixture } = await materialiseFixture('node-api-esm'));
        const env = cleanEnv({ ...p.env, MEMO_BASE_URL: mock.url + p.base });
        scan = await runCliAsync(['scan', '--yes', ...p.args], { cwd: dir, env });
        memory = yaml.load(fs.readFileSync(path.join(dir, '.recall', 'memory.yaml'), 'utf8'));
      });
      after(() => mock.close());

      test('scan succeeds and calls the model twice (analysis + fact-check)', () => {
        assert.equal(scan.status, 0, scan.output);
        const kinds = mock.requests.map(r => r.kind).filter((k, i, a) => a.indexOf(k) === i);
        assert.deepEqual(kinds, ['semantic', 'factcheck']);
        assert.equal(memory._meta.provider, p.name.split(' ')[0] === 'anthropic' ? 'anthropic' : p.args.includes('--provider') ? p.args[p.args.indexOf('--provider') + 1] : undefined);
      });

      test('no hallucinated file, symbol, count, endpoint, service or claim survives', () => {
        const text = aiPartsOf(memory);
        for (const h of HALLUCINATIONS) assert.ok(!text.includes(h), `hallucination "${h}" reached memory.yaml`);
      });

      test('true statements survive (nothing over-removed)', () => {
        const kg = memory.knowledge_graph;
        assert.match(memory.project.purpose, /REST API for a small online shop/);
        assert.deepEqual(kg.api_endpoints, ['GET /api/users/:id - fetch a user (src/routes/users.js)', 'POST /api/orders - create an order (src/routes/orders.js)']);
        assert.deepEqual(kg.external_services, ['PostgreSQL via pg (src/db/index.js)']);
        assert.deepEqual(kg.data_models, ['users table - user accounts (src/db/index.js)']);
        assert.match(kg.data_flow, /requireAuth/);
        assert.deepEqual(memory.progress.what_works, ['JWT authentication in src/middleware/auth.js via requireAuth()']);
        assert.equal(memory.progress.what_is_broken.length, 1);
        assert.equal(memory.progress.what_is_missing.length, 2);
        assert.equal(memory.progress.technical_debt.length, 1);
        assert.equal(memory.progress.percent_done, 60);
        assert.equal(memory.decisions.length, 1);
        assert.match(memory.handoff_message, /applied twice/);
      });

      test('deterministic corrections: path fixed, stub status, location cleared, history from git, problem filled', () => {
        const comps = Object.fromEntries(memory.knowledge_graph.components.map(c => [c.file, c]));
        assert.match(comps['src/routes/users.js'].role, /user profiles/, 'routes/users.js fixed to src/routes/users.js');
        assert.equal(comps['src/services/payments.js'].status, 'stub');
        assert.deepEqual(comps['src/services/payments.js'].stubs, ['chargeCard']);
        assert.equal(memory.task_state.continue_here.file, 'src/routes/orders.js');
        assert.equal(memory.task_state.continue_here.location, '');
        assert.equal(memory.task_state.current_problem, memory.progress.what_is_broken[0]);
        assert.match(memory.task_state.completed_recently[0], /Stub payments service/);
      });

      test('verification report records what was removed', () => {
        const v = memory._verification;
        assert.ok(v.claims_removed >= 15, `claims_removed=${v.claims_removed}`);
        assert.equal(v.fact_check.removed, 2, JSON.stringify(v.fact_check.removed_claims));
        assert.deepEqual(v.fact_check.removed_claims.map(r => r.verdict).sort(), ['CONTRADICTED', 'UNSUPPORTED']);
      });

      test('independent grader: 100% on structure, references, key facts, traps and continue_here', () => {
        const { categories } = gradeMemory(memory, dir, fixture.expected, { aiMode: true });
        const s = summarize(categories);
        const failures = Object.values(categories).flatMap(c => c.failures);
        assert.equal(s.accuracy, 100, failures.join('\n'));
      });

      test('memo load produces a briefing from the memory', async () => {
        const res = await runCliAsync(['load', '--mode=full'], { cwd: dir, env: cleanEnv() });
        assert.equal(res.status, 0, res.output);
        assert.match(res.output, /shopfront-api/);
      });
    });
  }
});

describe('fact-check failure is safe', () => {
  test('scan still succeeds with deterministic verification when the fact-check call fails', async () => {
    const mock = await startMockLlm(() => hallucinatedSemantic(), { failFactCheck: true });
    try {
      const { dir } = await materialiseFixture('node-api-esm');
      const env = cleanEnv({ GEMINI_API_KEY: 'k', MEMO_BASE_URL: mock.url + '/gemini' });
      const res = await runCliAsync(['scan', '--yes', '--model', 'gemini-mock'], { cwd: dir, env });
      assert.equal(res.status, 0, res.output);
      const memory = yaml.load(fs.readFileSync(path.join(dir, '.recall', 'memory.yaml'), 'utf8'));
      assert.equal(memory._verification.fact_check.skipped, true);
      const text = aiPartsOf(memory);
      for (const h of ['sessionCache', 'validateCartItems', 'exportOrdersCsv', '42 files', 'Invoice', '/api/products', 'Stripe checkout']) {
        assert.ok(!text.includes(h), `deterministic layer must still remove "${h}"`);
      }
    } finally {
      await mock.close();
    }
  });

  test('--no-fact-check skips the second call', async () => {
    const mock = await startMockLlm(() => hallucinatedSemantic());
    try {
      const { dir } = await materialiseFixture('node-api-esm');
      const env = cleanEnv({ GEMINI_API_KEY: 'k', MEMO_BASE_URL: mock.url + '/gemini' });
      const res = await runCliAsync(['scan', '--yes', '--model', 'gemini-mock', '--no-fact-check'], { cwd: dir, env });
      assert.equal(res.status, 0, res.output);
      assert.deepEqual(mock.requests.map(r => r.kind), ['semantic']);
    } finally {
      await mock.close();
    }
  });
});

describe('scan lifecycle', () => {
  test('unchanged project reuses the analysis; a change triggers an incremental scan', async () => {
    const mock = await startMockLlm(({ kind, prompt }) => (kind === 'factcheck' ? factCheckAnswer(prompt) : hallucinatedSemantic()));
    try {
      const { dir } = await materialiseFixture('node-api-esm');
      const env = cleanEnv({ GEMINI_API_KEY: 'k', MEMO_BASE_URL: mock.url + '/gemini' });
      assert.equal((await runCliAsync(['scan', '--yes', '--model', 'gemini-mock'], { cwd: dir, env })).status, 0);
      const n = mock.requests.length;
      const second = await runCliAsync(['scan', '--yes', '--model', 'gemini-mock'], { cwd: dir, env });
      assert.equal(second.status, 0, second.output);
      assert.equal(mock.requests.length, n, 'no API call when nothing changed');
      let memory = yaml.load(fs.readFileSync(path.join(dir, '.recall', 'memory.yaml'), 'utf8'));
      assert.equal(memory._meta.scan_type, 'cached');
      assert.equal(memory._meta.scan_count, 2);
      assert.ok(!aiPartsOf(memory).includes('live in production'), 'cached memory keeps the fact-checked text');

      fs.appendFileSync(path.join(dir, 'src', 'utils', 'format.js'), '\nexport function formatDate(d) {\n  return d.toISOString();\n}\n');
      const third = await runCliAsync(['scan', '--yes', '--model', 'gemini-mock'], { cwd: dir, env });
      assert.equal(third.status, 0, third.output);
      memory = yaml.load(fs.readFileSync(path.join(dir, '.recall', 'memory.yaml'), 'utf8'));
      assert.equal(memory._meta.scan_type, 'incremental');
      const comp = memory.knowledge_graph.components.find(c => c.file === 'src/utils/format.js');
      assert.deepEqual([...comp.exports].sort(), ['formatDate', 'formatPrice']);
    } finally {
      await mock.close();
    }
  });

  test('missing key gives an actionable error and exit code 1 (no network call)', async () => {
    const { dir } = await materialiseFixture('node-api-esm');
    const res = await runCliAsync(['scan', '--yes', '--provider', 'openai', '--model', 'gpt-x'], { cwd: dir, env: cleanEnv() });
    assert.equal(res.status, 1);
    assert.match(res.output, /memo config --provider openai --key/);
    assert.match(res.output, /OPENAI_API_KEY/);
  });

  test('a corrupted memory.yaml is recovered by the next scan', async () => {
    const { dir } = await materialiseFixture('node-api-esm');
    fs.writeFileSync(path.join(dir, '.recall', 'memory.yaml'), 'project:\n  name: x\n  constraints: [inference] broken\n  oops\n');
    const res = await runCliAsync(['scan', '--yes', '--local'], { cwd: dir, env: cleanEnv() });
    assert.equal(res.status, 0, res.output);
    assert.match(res.output, /not valid YAML/);
    const memory = yaml.load(fs.readFileSync(path.join(dir, '.recall', 'memory.yaml'), 'utf8'));
    assert.equal(memory.project.name, 'shopfront-api');
  });
});
