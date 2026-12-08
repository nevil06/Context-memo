import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { tmpDir, runCli, cleanEnv } from './helpers/project.js';

const ENV_KEYS = ['MEMO_HOME', 'MEMO_PROVIDER', 'MEMO_MODEL', 'MEMO_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY'];
let saved;
let home;
const { resolveAiConfig } = await import('../src/commands/config.js');
const writeCfg = (obj) => fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(obj));

describe('resolveAiConfig', () => {
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
    ENV_KEYS.forEach(k => delete process.env[k]);
    home = tmpDir('memo-home-');
    process.env.MEMO_HOME = home;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('defaults to Gemini with no config', async () => {
    const ai = await resolveAiConfig();
    assert.equal(ai.provider, 'gemini');
    assert.equal(ai.model, 'gemini-flash-lite-latest');
    assert.equal(ai.apiKey, null);
  });

  test('legacy geminiApiKey/model config keeps working', async () => {
    writeCfg({ geminiApiKey: 'AIza-legacy', model: 'gemini-2.5-flash' });
    const ai = await resolveAiConfig();
    assert.equal(ai.provider, 'gemini');
    assert.equal(ai.apiKey, 'AIza-legacy');
    assert.equal(ai.model, 'gemini-2.5-flash');
  });

  test('a model name implies its provider and never borrows another provider model', async () => {
    writeCfg({ geminiApiKey: 'g', model: 'gemini-2.5-flash', keys: { anthropic: 'sk-ant' } });
    const ai = await resolveAiConfig({ model: 'claude-sonnet-5-5' });
    assert.equal(ai.provider, 'anthropic');
    assert.equal(ai.model, 'claude-sonnet-5-5');
    assert.equal(ai.apiKey, 'sk-ant');
    const ai2 = await resolveAiConfig({ provider: 'anthropic' });
    assert.equal(ai2.model, 'claude-opus-5-5', 'gemini model from config must not be used for anthropic');
  });

  test('precedence: options > env > config', async () => {
    writeCfg({ provider: 'deepseek', keys: { deepseek: 'cfg-key', openai: 'cfg-openai' }, models: { openai: 'gpt-cfg' } });
    process.env.DEEPSEEK_API_KEY = 'env-key';
    let ai = await resolveAiConfig();
    assert.equal(ai.provider, 'deepseek');
    assert.equal(ai.apiKey, 'env-key');
    assert.equal(ai.model, 'deepseek-chat');
    process.env.MEMO_PROVIDER = 'openai';
    ai = await resolveAiConfig();
    assert.equal(ai.provider, 'openai');
    assert.equal(ai.model, 'gpt-cfg');
    assert.equal(ai.apiKey, 'cfg-openai');
    ai = await resolveAiConfig({ provider: 'gemini', baseUrl: 'http://x' });
    assert.equal(ai.provider, 'gemini');
    assert.equal(ai.baseUrl, 'http://x');
  });

  test('unknown provider is a clear error', async () => {
    await assert.rejects(resolveAiConfig({ provider: 'skynet' }), /Unknown AI provider "skynet"/);
  });
});

describe('memo config CLI', () => {
  test('stores per-provider keys/models and masks keys in --show', () => {
    const env = cleanEnv();
    assert.equal(runCli(['config', '--provider', 'anthropic', '--key', 'sk-ant-1234567890'], { env }).status, 0);
    assert.equal(runCli(['config', '--model', 'gpt-5-mini', '--key', 'sk-openai-abcdef'], { env }).status, 0);
    assert.equal(runCli(['config', '--provider', 'gemini', '--key', 'AIzaSyGEMINI'], { env }).status, 0);
    const cfg = JSON.parse(fs.readFileSync(path.join(env.MEMO_HOME, 'config.json'), 'utf8'));
    assert.equal(cfg.provider, 'gemini');
    assert.equal(cfg.keys.anthropic, 'sk-ant-1234567890');
    assert.equal(cfg.keys.openai, 'sk-openai-abcdef');
    assert.equal(cfg.models.openai, 'gpt-5-mini');
    assert.equal(cfg.geminiApiKey, 'AIzaSyGEMINI', 'legacy field kept for older versions');
    const show = runCli(['config', '--show'], { env });
    assert.equal(show.status, 0);
    assert.ok(!show.output.includes('sk-ant-1234567890'), 'keys must be masked');
    assert.match(show.output, /"provider": "gemini"/);
  });

  test('rejects unknown provider with non-zero exit', () => {
    const res = runCli(['config', '--provider', 'skynet'], { env: cleanEnv() });
    assert.equal(res.status, 1);
    assert.match(res.output, /Unknown provider/);
  });
});
