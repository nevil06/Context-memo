/**
 * Provider-neutral LLM client.
 *
 * One call signature for every supported provider:
 *
 *   const { text, model, provider } = await callLLM(prompt, { provider, model, apiKey, schema, log })
 *
 * `schema` is the Gemini-style response schema used across the project
 * (uppercase types, propertyOrdering). It is converted per provider:
 *   gemini      responseSchema (native JSON mode)
 *   anthropic   output_config.format json_schema (structured outputs, official SDK)
 *   openai-like response_format json_schema (strict), downgraded to json_object
 *               and then to plain prompting if the server rejects it
 * Whatever comes back is parsed tolerantly; callers coerce it to the schema
 * (see coerceToSchema) so a weak model can never produce a malformed memory.
 */

import http from 'http';
import https from 'https';

// ------------------------------------------------------------- providers ---

export const PROVIDERS = {
  gemini: {
    label: 'Google Gemini',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    envKeys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    defaultModel: 'gemini-flash-lite-latest',
    // Tried in order when a model is out of quota, overloaded or unavailable (own free-tier quota each)
    fallbackModels: ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-flash-latest', 'gemini-2.5-flash'],
    keyUrl: 'https://aistudio.google.com/app/apikey'
  },
  anthropic: {
    label: 'Anthropic Claude',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    envKeys: ['ANTHROPIC_API_KEY'],
    defaultModel: 'claude-opus-5-5',
    keyOptional: true, // the SDK also picks up `ant auth login` credentials
    keyUrl: 'https://platform.claude.com/settings/keys'
  },
  openai: {
    label: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    envKeys: ['OPENAI_API_KEY'],
    structured: 'json_schema',
    reasoningParams: true,
    keyUrl: 'https://platform.openai.com/api-keys'
  },
  deepseek: {
    label: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    envKeys: ['DEEPSEEK_API_KEY'],
    defaultModel: 'deepseek-chat',
    structured: 'json_object',
    maxOutputTokens: 8192,
    keyUrl: 'https://platform.deepseek.com/api_keys'
  },
  openrouter: {
    label: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    envKeys: ['OPENROUTER_API_KEY'],
    structured: 'json_schema',
    keyUrl: 'https://openrouter.ai/keys'
  },
  groq: {
    label: 'Groq',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    envKeys: ['GROQ_API_KEY'],
    structured: 'json_object',
    maxOutputTokens: 16384,
    keyUrl: 'https://console.groq.com/keys'
  },
  mistral: {
    label: 'Mistral',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    envKeys: ['MISTRAL_API_KEY'],
    structured: 'json_object',
    keyUrl: 'https://console.mistral.ai/api-keys'
  },
  ollama: {
    label: 'Ollama (local)',
    protocol: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    envKeys: [],
    structured: 'json_object',
    keyOptional: true
  },
  'openai-compatible': {
    label: 'OpenAI-compatible endpoint',
    protocol: 'openai',
    envKeys: ['OPENAI_API_KEY'],
    structured: 'json_object',
    keyOptional: true
  }
};

export const PROVIDER_NAMES = Object.keys(PROVIDERS);
export const DEFAULT_PROVIDER = 'gemini';

/** Guess the provider from a model name (so `--model claude-...` just works) */
export function providerForModel(model) {
  if (!model) return null;
  const m = String(model).toLowerCase();
  if (m.startsWith('gemini') || m.startsWith('models/gemini') || m.startsWith('gemma')) return 'gemini';
  if (m.startsWith('claude')) return 'anthropic';
  if (m.startsWith('deepseek')) return 'deepseek';
  if (/^(gpt-|o\d|chatgpt)/.test(m)) return 'openai';
  if (/^(mistral|codestral|ministral|magistral)/.test(m)) return 'mistral';
  if (m.includes('/')) return 'openrouter';
  return null;
}

// ---------------------------------------------------------------- schema ---

/** Convert the project's Gemini-style schema to standard JSON Schema (strict-mode compatible) */
export function toJsonSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  const type = String(schema.type || '').toLowerCase();
  if (type) out.type = type;
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = [...schema.enum];
  if (type === 'object') {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties || {})) out.properties[k] = toJsonSchema(v);
    out.required = schema.required ? [...schema.required] : Object.keys(out.properties);
    out.additionalProperties = false;
  }
  if (type === 'array') out.items = toJsonSchema(schema.items || { type: 'STRING' });
  return out;
}

const blank = (schema) => {
  const t = String(schema?.type || '').toUpperCase();
  if (t === 'OBJECT') return coerceToSchema({}, schema);
  if (t === 'ARRAY') return [];
  if (t === 'INTEGER' || t === 'NUMBER') return null;
  if (t === 'BOOLEAN') return false;
  return '';
};

function asText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(asText).filter(Boolean).join('; ');
  if (typeof v === 'object') return Object.values(v).map(asText).filter(Boolean).join(' - ');
  return '';
}

/**
 * Force any parsed model output into the exact shape of `schema`: unknown keys
 * are dropped, missing keys get empty values, scalars are converted, invalid
 * enum values become '' (callers map that to "unknown").
 */
export function coerceToSchema(value, schema) {
  const t = String(schema?.type || '').toUpperCase();
  if (t === 'OBJECT') {
    const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    // tolerate camelCase / different casing of keys
    const lookup = new Map(Object.keys(src).map(k => [k.toLowerCase().replace(/[^a-z0-9]/g, ''), k]));
    const out = {};
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      const srcKey = k in src ? k : lookup.get(k.toLowerCase().replace(/[^a-z0-9]/g, ''));
      out[k] = srcKey !== undefined && src[srcKey] !== undefined ? coerceToSchema(src[srcKey], sub) : blank(sub);
    }
    return out;
  }
  if (t === 'ARRAY') {
    let arr = value;
    if (arr == null || arr === '') return [];
    if (!Array.isArray(arr)) arr = typeof arr === 'string' ? arr.split(/\n+/).map(s => s.replace(/^\s*[-*•]\s*/, '')) : [arr];
    const itemType = String(schema.items?.type || 'STRING').toUpperCase();
    return arr.map(x => coerceToSchema(x, schema.items || { type: 'STRING' }))
      .filter(x => (itemType === 'STRING' ? typeof x === 'string' && x.trim() : x != null));
  }
  if (t === 'INTEGER' || t === 'NUMBER') {
    const n = typeof value === 'number' ? value : parseFloat(String(value ?? '').replace(/[^0-9.+-]/g, ''));
    if (!Number.isFinite(n)) return null;
    return t === 'INTEGER' ? Math.round(n) : n;
  }
  if (t === 'BOOLEAN') return value === true || value === 'true';
  const s = asText(value).trim();
  if (schema?.enum) {
    const hit = schema.enum.find(e => e.toLowerCase() === s.toLowerCase().replace(/[\s-]+/g, '_'));
    return hit || '';
  }
  return s;
}

/** Parse model text as JSON, tolerating code fences, prose around it and a wrapper object */
export function parseJsonLoose(text, schema) {
  if (typeof text !== 'string') throw new Error('AI response was empty');
  const candidates = [text.trim()];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.push(fence[1].trim());
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  let parsed;
  for (const c of candidates) {
    try {
      parsed = JSON.parse(c);
      break;
    } catch { /* next */ }
  }
  if (parsed === undefined) throw Object.assign(new Error('AI response was not valid JSON'), { code: 'BAD_JSON', partial: text });
  // Some models wrap the answer: {"memory": {...}} / {"result": {...}}
  if (schema?.properties && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const keys = Object.keys(schema.properties);
    const hits = (o) => keys.filter(k => k in o).length;
    if (hits(parsed) === 0) {
      const inner = Object.values(parsed).find(v => v && typeof v === 'object' && !Array.isArray(v) && hits(v) > 0);
      if (inner) parsed = inner;
    }
  }
  return parsed;
}

// ------------------------------------------------------------- transport ---

function requestJson(url, { method = 'POST', headers = {}, body, timeoutMs = 180000 }) {
  const u = new URL(url);
  const lib = u.protocol === 'http:' ? http : https;
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method,
      headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...headers }
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, data: buf }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timed out after ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', (e) => reject(Object.assign(new Error(`Network error: ${e.message}`), { code: 'NETWORK' })));
    if (data) req.write(data);
    req.end();
  });
}

function apiError(provider, status, raw, model) {
  let message = raw;
  try {
    const j = JSON.parse(raw);
    message = j.error?.message || j.message || (typeof j.error === 'string' ? j.error : raw);
  } catch { /* raw text */ }
  const err = new Error(`${PROVIDERS[provider]?.label || provider} API error: ${status} - ${String(message).slice(0, 500)}`);
  err.status = status;
  err.model = model;
  err.raw = raw;
  if (status === 401 || status === 403) err.code = 'AUTH';
  else if (status === 404) err.code = 'MODEL_NOT_FOUND';
  else if (status === 429) err.code = /per ?day|PerDay|free_tier_requests|limit: 0\b|insufficient_quota|quota/i.test(raw) ? 'QUOTA' : 'RATE_LIMIT';
  else if (status === 402) err.code = 'QUOTA';
  else if (status >= 500) err.code = 'UNAVAILABLE';
  else err.code = 'BAD_REQUEST';
  return err;
}

const RETRYABLE_CODES = new Set(['RATE_LIMIT', 'UNAVAILABLE', 'NETWORK', 'EMPTY']);

// --------------------------------------------------------------- gemini ---

async function geminiOnce(prompt, o) {
  const generationConfig = {
    temperature: o.temperature ?? 0.1,
    maxOutputTokens: o.maxOutputTokens || 32768
  };
  if (o.schema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = o.schema;
  }
  const base = (o.baseUrl || PROVIDERS.gemini.baseUrl).replace(/\/+$/, '');
  const res = await requestJson(`${base}/v1beta/models/${encodeURIComponent(o.model)}:generateContent`, {
    headers: { 'x-goog-api-key': o.apiKey || '' },
    body: { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig },
    timeoutMs: o.timeoutMs
  });
  if (res.status !== 200) throw apiError('gemini', res.status, res.data, o.model);
  let json;
  try {
    json = JSON.parse(res.data);
  } catch (e) {
    throw Object.assign(new Error(`Failed to parse Gemini response: ${e.message}`), { code: 'EMPTY' });
  }
  const candidate = json.candidates?.[0];
  if (!candidate) {
    const reason = json.promptFeedback?.blockReason;
    throw Object.assign(new Error(reason ? `Gemini blocked the prompt: ${reason}` : 'No response from Gemini'), { code: reason ? 'REFUSAL' : 'EMPTY' });
  }
  const text = (candidate.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  if (candidate.finishReason === 'MAX_TOKENS') throw Object.assign(new Error('Gemini response was truncated (MAX_TOKENS)'), { code: 'TRUNCATED', partial: text });
  if (!text) throw Object.assign(new Error(`Empty response from Gemini (finishReason: ${candidate.finishReason || 'unknown'})`), { code: 'EMPTY' });
  return text;
}

// ------------------------------------------------------------- anthropic ---

// Models that take output_config.effort and server-side refusal fallbacks
const CLAUDE_5_FAMILY = /^claude-(opus-5|sonnet-5|haiku-5-5|fable-5|mythos-5)/;
const CLAUDE_DEFAULT_FALLBACK = /^claude-(opus-5-5|opus-5$|fable-5-[12]|sonnet-5-5)/;

async function anthropicOnce(prompt, o) {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({
    ...(o.apiKey ? { apiKey: o.apiKey } : {}),
    ...(o.baseUrl ? { baseURL: o.baseUrl } : {}),
    maxRetries: 0, // retries are handled uniformly below
    timeout: o.timeoutMs || 600000
  });
  const params = {
    model: o.model,
    max_tokens: o.maxOutputTokens || 32000,
    messages: [{ role: 'user', content: prompt }]
  };
  const outputConfig = {};
  if (o.schema) outputConfig.format = { type: 'json_schema', schema: toJsonSchema(o.schema) };
  if (CLAUDE_5_FAMILY.test(o.model)) outputConfig.effort = o.effort || 'medium';
  if (Object.keys(outputConfig).length) params.output_config = outputConfig;

  let message;
  try {
    if (CLAUDE_DEFAULT_FALLBACK.test(o.model)) {
      // Refusal fallbacks: the API re-runs a declined request on a fallback model in the same call
      message = await client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }).finalMessage();
    } else {
      message = await client.messages.stream(params).finalMessage();
    }
  } catch (error) {
    if (error instanceof Anthropic.APIError && error.status) {
      throw apiError('anthropic', error.status, JSON.stringify(error.error || { message: error.message }), o.model);
    }
    if (error instanceof Anthropic.APIConnectionError) throw Object.assign(new Error(`Network error: ${error.message}`), { code: 'NETWORK' });
    throw error;
  }
  const text = (message.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  if (message.stop_reason === 'refusal') {
    throw Object.assign(new Error(`Claude declined the request${message.stop_details?.category ? ` (${message.stop_details.category})` : ''}`), { code: 'REFUSAL' });
  }
  if (message.stop_reason === 'max_tokens') throw Object.assign(new Error('Claude response was truncated (max_tokens)'), { code: 'TRUNCATED', partial: text });
  if (!text) throw Object.assign(new Error('Empty response from Claude'), { code: 'EMPTY' });
  return text;
}

// ---------------------------------------------------------- openai-like ---

function schemaInstruction(schema) {
  return `\n\nRespond with ONE JSON object (no markdown, no commentary) that matches this JSON Schema exactly:\n${JSON.stringify(toJsonSchema(schema))}`;
}

async function openaiOnce(prompt, o) {
  const p = PROVIDERS[o.provider] || PROVIDERS['openai-compatible'];
  const base = (o.baseUrl || p.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw Object.assign(new Error(`No base URL configured for provider "${o.provider}". Run: memo config --base-url <url>`), { code: 'CONFIG' });
  // Structured-output ladder: json_schema -> json_object -> plain (schema in the prompt)
  const ladder = o.schema ? (p.structured === 'json_schema' ? ['json_schema', 'json_object', 'plain'] : ['json_object', 'plain']) : ['plain'];
  let lastError;
  for (const mode of ladder.slice(ladder.indexOf(o._structuredMode || ladder[0]))) {
    const body = { model: o.model, messages: [] };
    const maxTokens = Math.min(o.maxOutputTokens || 32768, p.maxOutputTokens || Infinity);
    if (p.reasoningParams) body.max_completion_tokens = maxTokens;
    else {
      body.max_tokens = maxTokens;
      body.temperature = o.temperature ?? 0.1;
    }
    let content = prompt;
    if (mode === 'json_schema') body.response_format = { type: 'json_schema', json_schema: { name: 'project_memory', strict: true, schema: toJsonSchema(o.schema) } };
    else if (o.schema) content += schemaInstruction(o.schema);
    if (mode === 'json_object') body.response_format = { type: 'json_object' };
    body.messages.push({ role: 'user', content });

    const headers = {};
    if (o.apiKey) headers.Authorization = `Bearer ${o.apiKey}`;
    if (o.provider === 'openrouter') {
      headers['X-Title'] = 'context-memo';
    }
    const res = await requestJson(`${base}/chat/completions`, { headers, body, timeoutMs: o.timeoutMs });
    if (res.status === 400 && mode !== 'plain' && /response_format|json_schema|json_object|structured|not supported|unsupported/i.test(res.data)) {
      lastError = apiError(o.provider, res.status, res.data, o.model);
      o.log?.(`   ↺ ${p.label || o.provider} rejected ${mode} output; retrying with ${mode === 'json_schema' ? 'JSON mode' : 'schema in the prompt'}...`);
      continue;
    }
    if (res.status !== 200) throw apiError(o.provider, res.status, res.data, o.model);
    let json;
    try {
      json = JSON.parse(res.data);
    } catch (e) {
      throw Object.assign(new Error(`Failed to parse response: ${e.message}`), { code: 'EMPTY' });
    }
    const choice = json.choices?.[0];
    const text = choice?.message?.content ?? '';
    if (choice?.message?.refusal) throw Object.assign(new Error(`Model refused: ${choice.message.refusal}`), { code: 'REFUSAL' });
    if (choice?.finish_reason === 'length') throw Object.assign(new Error('Response was truncated (length)'), { code: 'TRUNCATED', partial: text });
    if (!text) throw Object.assign(new Error('Empty response'), { code: 'EMPTY' });
    o._structuredMode = mode; // remember what worked for the retries
    return text;
  }
  throw lastError;
}

// ------------------------------------------------------------------ api ---

/**
 * Call one model with retries on transient errors.
 * @param {string} prompt
 * @param {{provider?: string, model?: string, apiKey?: string, baseUrl?: string, schema?: object,
 *          maxOutputTokens?: number, temperature?: number, retries?: number, timeoutMs?: number,
 *          effort?: string, log?: Function}} options
 * @returns {Promise<string>} response text
 */
export async function callModel(prompt, options = {}) {
  const provider = options.provider || providerForModel(options.model) || DEFAULT_PROVIDER;
  const p = PROVIDERS[provider];
  if (!p) throw Object.assign(new Error(`Unknown AI provider "${provider}". Supported: ${PROVIDER_NAMES.join(', ')}`), { code: 'CONFIG' });
  const model = options.model || p.defaultModel;
  if (!model) throw Object.assign(new Error(`No model set for provider "${provider}". Run: memo config --model <model>  (or pass --model)`), { code: 'CONFIG' });
  const o = { ...options, provider, model };
  const once = p.protocol === 'gemini' ? geminiOnce : p.protocol === 'anthropic' ? anthropicOnce : openaiOnce;
  const retries = options.retries ?? 4;
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const base = options.retryBaseMs ?? (Number(process.env.MEMO_RETRY_BASE_MS) || 2000);
      const delay = Math.min(30000, base * 2 ** (attempt - 1)) + Math.floor(Math.random() * Math.min(250, base));
      options.log?.(`   ↻ Retrying ${model} (attempt ${attempt + 1}/${retries + 1}) in ${Math.round(delay / 1000)}s...`);
      await new Promise(r => setTimeout(r, delay));
    }
    try {
      return await once(prompt, o);
    } catch (error) {
      lastError = error;
      if (!RETRYABLE_CODES.has(error.code)) throw error;
    }
  }
  throw lastError;
}

/**
 * Call the configured model, falling back to other models of the same provider
 * when one is out of quota, overloaded or unavailable (Gemini free tier).
 * @returns {Promise<{text: string, model: string, provider: string}>}
 */
export async function callLLM(prompt, options = {}) {
  const provider = options.provider || providerForModel(options.model) || DEFAULT_PROVIDER;
  const p = PROVIDERS[provider] || {};
  const primary = options.model || p.defaultModel;
  const chain = options.noFallback ? [primary] : [primary, ...(p.fallbackModels || []).filter(m => m !== primary)];
  let lastError;
  for (const model of chain) {
    try {
      const text = await callModel(prompt, { ...options, provider, model, retries: model === primary ? options.retries : Math.min(2, options.retries ?? 2) });
      return { text, model, provider };
    } catch (error) {
      lastError = error;
      if (!['QUOTA', 'MODEL_NOT_FOUND', 'UNAVAILABLE', 'RATE_LIMIT'].includes(error.code) || chain.length === 1) throw error;
      options.log?.(`   ⚠️  ${model}: ${error.code === 'QUOTA' ? 'quota exhausted' : error.code === 'MODEL_NOT_FOUND' ? 'model not available' : 'overloaded'}; trying next model...`);
    }
  }
  throw lastError;
}

/**
 * Call and parse a JSON answer, coerced to `schema`.
 * @returns {Promise<{data: object, model: string, provider: string}>}
 */
export async function callLLMJson(prompt, options = {}) {
  const res = await callLLM(prompt, options);
  const parsed = parseJsonLoose(res.text, options.schema);
  return { ...res, data: options.schema ? coerceToSchema(parsed, options.schema) : parsed };
}

export function estimateTokens(text) {
  // Rough estimate: ~4 characters per token
  return Math.ceil(String(text).length / 4);
}
