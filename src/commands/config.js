import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import chalk from 'chalk';
import { PROVIDERS, PROVIDER_NAMES, DEFAULT_PROVIDER, providerForModel } from '../ai/llm.js';

// MEMO_HOME lets tests and CI use an isolated config directory
const configDir = () => process.env.MEMO_HOME || path.join(os.homedir(), '.recall');
const configFile = () => path.join(configDir(), 'config.json');

export async function readConfig() {
  try {
    return JSON.parse(await fs.readFile(configFile(), 'utf8'));
  } catch {
    return {};
  }
}

async function writeConfig(config) {
  await fs.mkdir(configDir(), { recursive: true });
  await fs.writeFile(configFile(), JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
}

const mask = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : undefined);

function storedKey(config, provider) {
  return config.keys?.[provider] || (provider === 'gemini' ? config.geminiApiKey : undefined);
}

/**
 * Resolve which provider / model / key / base URL to use.
 * Precedence: explicit options > environment > ~/.recall/config.json > defaults.
 * A model name implies its provider (`--model claude-sonnet-5-5` -> anthropic).
 */
export async function resolveAiConfig(opts = {}) {
  const config = await readConfig();
  const provider = opts.provider || process.env.MEMO_PROVIDER || providerForModel(opts.model) ||
    providerForModel(process.env.MEMO_MODEL) || config.provider || providerForModel(config.model) || DEFAULT_PROVIDER;
  if (!PROVIDERS[provider]) {
    throw Object.assign(new Error(`Unknown AI provider "${provider}". Supported: ${PROVIDER_NAMES.join(', ')}`), { code: 'CONFIG' });
  }
  const p = PROVIDERS[provider];
  // A configured model only applies if it belongs to the chosen provider
  const belongs = (m) => m && (providerForModel(m) === provider || (!providerForModel(m) && (config.provider || DEFAULT_PROVIDER) === provider));
  const model = opts.model || (belongs(process.env.MEMO_MODEL) ? process.env.MEMO_MODEL : null) ||
    config.models?.[provider] || (belongs(config.model) ? config.model : null) || p.defaultModel || null;
  const apiKey = p.envKeys.map(k => process.env[k]).find(Boolean) || storedKey(config, provider) || null;
  const baseUrl = opts.baseUrl || process.env.MEMO_BASE_URL || config.baseUrls?.[provider] || null;
  return { provider, model, apiKey, baseUrl, label: p.label, keyOptional: !!p.keyOptional, envKeys: p.envKeys, keyUrl: p.keyUrl };
}

export default async function configCommand(options) {
  const config = await readConfig();

  if (options.show) {
    const ai = await resolveAiConfig();
    const historyConfig = await getHistoryConfig();
    const keys = {};
    for (const name of PROVIDER_NAMES) {
      const k = storedKey(config, name);
      const env = PROVIDERS[name].envKeys.find(e => process.env[e]);
      if (k || env) keys[name] = env ? `from $${env}` : mask(k);
    }
    console.log(chalk.blue('Current configuration:'));
    console.log(JSON.stringify({
      provider: ai.provider,
      model: ai.model || '(none set)',
      baseUrl: ai.baseUrl || undefined,
      keys,
      historyEnabled: config.historyEnabled !== undefined ? config.historyEnabled : historyConfig.historyEnabled,
      historyLimit: config.historyLimit !== undefined ? config.historyLimit : historyConfig.historyLimit
    }, null, 2));
    return;
  }

  let updated = false;
  const say = (msg) => console.log(chalk.green(`✅ ${msg} (saved to ${configFile()})`));

  if (options.provider) {
    if (!PROVIDERS[options.provider]) {
      console.log(chalk.red(`❌ Unknown provider "${options.provider}". Supported: ${PROVIDER_NAMES.join(', ')}`));
      process.exitCode = 1;
      return;
    }
    config.provider = options.provider;
    updated = true;
  }
  // The provider the other flags apply to
  const target = options.provider || providerForModel(options.model) || config.provider || DEFAULT_PROVIDER;

  if (options.model) {
    config.models = { ...(config.models || {}), [target]: options.model };
    if (!options.provider && providerForModel(options.model)) config.provider = target;
    updated = true;
  }
  if (options.key) {
    config.keys = { ...(config.keys || {}), [target]: options.key };
    if (target === 'gemini') config.geminiApiKey = options.key; // older versions read this field
    updated = true;
  }
  if (options.baseUrl) {
    config.baseUrls = { ...(config.baseUrls || {}), [target]: options.baseUrl };
    updated = true;
  }
  if (options.historyEnabled !== undefined) {
    config.historyEnabled = options.historyEnabled === 'true' || options.historyEnabled === true;
    updated = true;
  }
  if (options.historyLimit !== undefined) {
    const limit = parseInt(options.historyLimit, 10);
    if (isNaN(limit)) {
      console.log(chalk.red('❌ historyLimit must be a number'));
      process.exitCode = 1;
      return;
    }
    config.historyLimit = limit;
    updated = true;
  }

  if (updated) {
    await writeConfig(config);
    const parts = [];
    if (options.provider || options.model) parts.push(`provider: ${config.provider || target}`);
    if (options.model) parts.push(`model: ${options.model}`);
    if (options.key) parts.push(`${PROVIDERS[target].label} API key: ${mask(options.key)}`);
    if (options.baseUrl) parts.push(`base URL: ${options.baseUrl}`);
    if (options.historyEnabled !== undefined) parts.push(`historyEnabled: ${config.historyEnabled}`);
    if (options.historyLimit !== undefined) parts.push(`historyLimit: ${config.historyLimit}`);
    say(parts.join(', '));
    return;
  }

  // Instructions
  console.log(chalk.blue('🔑 AI provider setup\n'));
  console.log('context-memo works with any of these providers (structure is always computed locally;');
  console.log('the AI only writes the summary, and every claim it makes is verified against your code):\n');
  for (const [name, p] of Object.entries(PROVIDERS)) {
    const env = p.envKeys.length ? `  env: ${p.envKeys.join(' / ')}` : '';
    console.log(chalk.white(`  ${name.padEnd(18)}`) + chalk.gray(`${p.label}${p.defaultModel ? ` (default model ${p.defaultModel})` : ''}${env}`));
  }
  console.log('');
  console.log(chalk.white('Free option: ') + chalk.cyan('memo config --provider gemini --key YOUR_KEY') + chalk.gray('   key: https://aistudio.google.com/app/apikey'));
  console.log(chalk.white('Claude:      ') + chalk.cyan('memo config --provider anthropic --key YOUR_KEY') + chalk.gray('   (or `ant auth login`, or set ANTHROPIC_API_KEY)'));
  console.log(chalk.white('OpenAI-like: ') + chalk.cyan('memo config --provider openai --model <model> --key YOUR_KEY'));
  console.log(chalk.white('Local:       ') + chalk.cyan('memo config --provider ollama --model llama3.1'));
  console.log(chalk.white('No AI:       ') + chalk.cyan('memo scan --local'));
  console.log('');
  console.log(chalk.gray(`Keys are stored locally at: ${configFile()}`));
}

/** @deprecated use resolveAiConfig() */
export async function getApiKey() {
  return (await resolveAiConfig()).apiKey;
}

/** @deprecated use resolveAiConfig() */
export async function getModel() {
  return (await resolveAiConfig()).model;
}

export async function getHistoryConfig() {
  const config = await readConfig();
  let defaultEnabled = false;
  if (config.historyEnabled === undefined) {
    try {
      const { execSync } = await import('child_process');
      execSync('ctx sources --json', { stdio: 'ignore', timeout: 5000 });
      defaultEnabled = true;
    } catch {
      defaultEnabled = false;
    }
  }
  return {
    historyEnabled: config.historyEnabled !== undefined ? config.historyEnabled : defaultEnabled,
    historyLimit: config.historyLimit !== undefined ? config.historyLimit : 5
  };
}
