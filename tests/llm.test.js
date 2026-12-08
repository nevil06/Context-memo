import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  coerceToSchema, parseJsonLoose, toJsonSchema, providerForModel, callModel, callLLM, callLLMJson, PROVIDERS
} from '../src/ai/llm.js';
import { SEMANTIC_SCHEMA, FACT_CHECK_SCHEMA } from '../src/utils/prompt.js';
import { startMockLlm } from './helpers/mockLlm.js';

process.env.MEMO_RETRY_BASE_MS = '5';

describe('providerForModel', () => {
  test('maps model names to providers', () => {
    assert.equal(providerForModel('gemini-2.5-flash'), 'gemini');
    assert.equal(providerForModel('claude-opus-5-5'), 'anthropic');
    assert.equal(providerForModel('claude-haiku-5-5'), 'anthropic');
    assert.equal(providerForModel('gpt-5-mini'), 'openai');
    assert.equal(providerForModel('o4-mini'), 'openai');
    assert.equal(providerForModel('deepseek-chat'), 'deepseek');
    assert.equal(providerForModel('mistral-large-latest'), 'mistral');
    assert.equal(providerForModel('meta-llama/llama-3.1-70b-instruct'), 'openrouter');
    assert.equal(providerForModel('llama3.1'), null);
    assert.equal(providerForModel(undefined), null);
  });
});

describe('toJsonSchema', () => {
  test('converts Gemini schema to strict JSON Schema', () => {
    const js = toJsonSchema(SEMANTIC_SCHEMA);
    assert.equal(js.type, 'object');
    assert.equal(js.additionalProperties, false);
    assert.deepEqual(js.required, SEMANTIC_SCHEMA.required);
    assert.equal(js.properties.progress.properties.percent_done.type, 'integer');
    assert.equal(js.properties.components.items.additionalProperties, false);
    assert.ok(!JSON.stringify(js).includes('propertyOrdering'));
    // every object lists all of its properties as required (OpenAI strict mode)
    const walk = (s) => {
      if (s.type === 'object') {
        assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort());
        Object.values(s.properties).forEach(walk);
      }
      if (s.type === 'array') walk(s.items);
    };
    walk(js);
  });
});

describe('coerceToSchema', () => {
  test('fills missing fields, drops unknown ones, converts types', () => {
    const out = coerceToSchema({
      Purpose: 'An app.', bogus: 1,
      progress: { percent_done: '75%', phase: 'nearly complete', what_works: 'a\n- b', technical_debt: [{ text: 'x' }, 3] },
      components: [{ file: 'a.js', role: 'does a', status: 'COMPLETE' }, 'not an object'],
      task_state: { continue_here: null }
    }, SEMANTIC_SCHEMA);
    assert.equal(out.purpose, 'An app.');
    assert.ok(!('bogus' in out));
    assert.equal(out.progress.percent_done, 75);
    assert.equal(out.progress.phase, 'nearly_complete');
    assert.deepEqual(out.progress.what_works, ['a', 'b']);
    assert.deepEqual(out.progress.technical_debt, ['x', '3']);
    assert.deepEqual(out.progress.what_is_broken, []);
    assert.equal(out.components[0].status, 'complete');
    assert.equal(out.components[1].file, '');
    assert.deepEqual(out.task_state.continue_here, { file: '', location: '', instruction: '' });
    assert.deepEqual(out.decisions, []);
    assert.equal(out.handoff_message, '');
  });

  test('invalid enum values become empty, NaN numbers become null', () => {
    const out = coerceToSchema({ progress: { phase: 'banana', percent_done: 'lots' } }, SEMANTIC_SCHEMA);
    assert.equal(out.progress.phase, '');
    assert.equal(out.progress.percent_done, null);
  });

  test('coerces anything (even garbage) to a valid shape', () => {
    for (const junk of [null, 42, 'text', [], [1, 2]]) {
      const out = coerceToSchema(junk, SEMANTIC_SCHEMA);
      assert.equal(typeof out.purpose, 'string');
      assert.ok(Array.isArray(out.components));
      assert.equal(typeof out.task_state.continue_here, 'object');
    }
  });
});

describe('parseJsonLoose', () => {
  test('plain, fenced, surrounded and wrapped JSON', () => {
    assert.deepEqual(parseJsonLoose('{"a":1}'), { a: 1 });
    assert.deepEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(parseJsonLoose('Sure! Here it is: {"a":{"b":2}} hope it helps'), { a: { b: 2 } });
    assert.deepEqual(parseJsonLoose('{"memory":{"purpose":"x","type":"CLI"}}', SEMANTIC_SCHEMA), { purpose: 'x', type: 'CLI' });
  });
  test('throws BAD_JSON with the partial text', () => {
    assert.throws(() => parseJsonLoose('no json here'), (e) => e.code === 'BAD_JSON' && e.partial === 'no json here');
  });
});

describe('provider transports (mock server)', () => {
  let mock;
  let answer = { verdicts: [{ id: 1, verdict: 'SUPPORTED', reason: 'ok' }] };
  before(async () => {
    mock = await startMockLlm(() => answer, {
      openaiReject: new Set(),
      geminiQuotaModels: new Set(['gemini-quota-model'])
    });
  });
  after(() => mock.close());

  test('gemini: native responseSchema, api key header', async () => {
    const { data, model, provider } = await callLLMJson('hello', { provider: 'gemini', model: 'gemini-test', apiKey: 'k1', baseUrl: `${mock.url}/gemini`, schema: FACT_CHECK_SCHEMA, noFallback: true });
    assert.equal(provider, 'gemini');
    assert.equal(model, 'gemini-test');
    assert.equal(data.verdicts[0].verdict, 'SUPPORTED');
    const req = mock.requests.at(-1);
    assert.equal(req.headers['x-goog-api-key'], 'k1');
    assert.equal(req.body.generationConfig.responseMimeType, 'application/json');
    assert.ok(req.body.generationConfig.responseSchema);
  });

  test('gemini: falls back to the next model when one is out of daily quota', async () => {
    const res = await callLLM('hello', { provider: 'gemini', model: 'gemini-quota-model', apiKey: 'k', baseUrl: `${mock.url}/gemini` });
    assert.equal(res.model, PROVIDERS.gemini.fallbackModels[0]);
  });

  test('anthropic (Claude 5.5): structured outputs, refusal fallbacks, effort, streaming', async () => {
    const { data, provider } = await callLLMJson('hello', { provider: 'anthropic', model: 'claude-opus-5-5', apiKey: 'sk-test', baseUrl: `${mock.url}/anthropic`, schema: FACT_CHECK_SCHEMA });
    assert.equal(provider, 'anthropic');
    assert.equal(data.verdicts[0].id, 1);
    const req = mock.requests.at(-1);
    assert.equal(req.body.stream, true);
    assert.equal(req.body.output_config.format.type, 'json_schema');
    assert.equal(req.body.output_config.format.schema.additionalProperties, false);
    assert.equal(req.body.output_config.effort, 'medium');
    assert.equal(req.body.fallbacks, 'default');
    assert.match(req.headers['anthropic-beta'] || '', /server-side-fallback-2026-07-01/);
    assert.equal(req.body.temperature, undefined, 'sampling params are not sent to Claude 5.x');
    assert.equal(req.body.tool_choice, undefined, 'no forced tool use');
  });

  test('anthropic (older model): no effort, no beta fallbacks', async () => {
    await callLLMJson('hello', { provider: 'anthropic', model: 'claude-haiku-4-5', apiKey: 'sk-test', baseUrl: `${mock.url}/anthropic`, schema: FACT_CHECK_SCHEMA });
    const req = mock.requests.at(-1);
    assert.equal(req.body.output_config.effort, undefined);
    assert.equal(req.body.fallbacks, undefined);
  });

  test('anthropic: auth error is reported as AUTH (not retried)', async () => {
    const n = mock.requests.length;
    await assert.rejects(
      callModel('hello', { provider: 'anthropic', model: 'claude-haiku-5-5', baseUrl: `${mock.url}/anthropic`, apiKey: 'bad-key', retries: 3 }),
      (e) => e.code === 'AUTH'
    );
    assert.ok(mock.requests.length - n <= 1, 'auth errors must not be retried');
  });

  test('openai: strict json_schema response_format and max_completion_tokens', async () => {
    await callLLMJson('hello', { provider: 'openai', model: 'gpt-test', apiKey: 'sk-o', baseUrl: `${mock.url}/openai/v1`, schema: FACT_CHECK_SCHEMA });
    const req = mock.requests.at(-1);
    assert.equal(req.body.response_format.type, 'json_schema');
    assert.equal(req.body.response_format.json_schema.strict, true);
    assert.ok(req.body.max_completion_tokens);
    assert.equal(req.body.temperature, undefined);
    assert.equal(req.headers.authorization, 'Bearer sk-o');
  });

  test('deepseek: json_object mode with the schema in the prompt, output cap respected', async () => {
    await callLLMJson('hello', { provider: 'deepseek', apiKey: 'sk-d', baseUrl: `${mock.url}/openai/v1`, schema: FACT_CHECK_SCHEMA });
    const req = mock.requests.at(-1);
    assert.equal(req.model, 'deepseek-chat');
    assert.equal(req.body.response_format.type, 'json_object');
    assert.match(req.body.messages[0].content, /matches this JSON Schema exactly/);
    assert.equal(req.body.max_tokens, 8192);
  });

  test('unknown provider and missing model give clear CONFIG errors', async () => {
    await assert.rejects(callModel('x', { provider: 'nope' }), (e) => e.code === 'CONFIG');
    await assert.rejects(callModel('x', { provider: 'openai', apiKey: 'k' }), (e) => e.code === 'CONFIG' && /No model/.test(e.message));
    await assert.rejects(callModel('x', { provider: 'openai-compatible', model: 'm' }), (e) => e.code === 'CONFIG' && /base URL/.test(e.message));
  });
});

describe('openai-compatible structured-output ladder', () => {
  test('json_schema rejected -> json_object; json_object rejected -> schema in prompt', async () => {
    const mock = await startMockLlm(() => '```json\n{"verdicts":[{"id":1,"verdict":"UNSUPPORTED","reason":"r"}]}\n```', {
      openaiReject: new Set(['json_schema', 'json_object'])
    });
    try {
      const { data } = await callLLMJson('hello', { provider: 'openrouter', model: 'some/model', apiKey: 'k', baseUrl: `${mock.url}/openai/v1`, schema: FACT_CHECK_SCHEMA });
      assert.equal(data.verdicts[0].verdict, 'UNSUPPORTED');
      assert.deepEqual(mock.requests.map(r => r.responseFormat), ['json_schema', 'json_object', 'none']);
    } finally {
      await mock.close();
    }
  });

  test('transient 5xx is retried, then succeeds', async () => {
    let calls = 0;
    const mock = await startMockLlm(() => {
      calls++;
      if (calls < 3) throw new Error('boom'); // mock turns throws into HTTP 500
      return { verdicts: [] };
    });
    try {
      const { data } = await callLLMJson('hello', { provider: 'ollama', model: 'llama3.1', baseUrl: `${mock.url}/openai/v1`, schema: FACT_CHECK_SCHEMA });
      assert.deepEqual(data.verdicts, []);
      assert.equal(calls, 3);
    } finally {
      await mock.close();
    }
  });
});
