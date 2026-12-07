import https from 'https';

// The "-latest" alias always points at Google's current free-tier Flash-Lite model,
// so the default keeps working when older model versions are retired.
export const DEFAULT_MODEL = 'gemini-flash-lite-latest';

// Tried in order when a model is out of quota, overloaded or unavailable.
// Each Gemini model has its own free-tier quota.
export const FALLBACK_MODELS = ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-flash-latest', 'gemini-2.5-flash'];

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

function postJson(model, apiKey, payload, timeoutMs) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'generativelanguage.googleapis.com',
      path: `/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'x-goog-api-key': apiKey
      }
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, data }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timed out after ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', (error) => reject(new Error(`Network error: ${error.message}`)));
    req.write(body);
    req.end();
  });
}

/**
 * Call Gemini.
 * @param {string} prompt
 * @param {string} apiKey
 * @param {{model?: string, schema?: object, maxOutputTokens?: number, temperature?: number,
 *          retries?: number, timeoutMs?: number, log?: Function}} options
 * @returns {Promise<string>} response text (JSON text when a schema is given)
 */
export async function callGemini(prompt, apiKey, options = {}) {
  const model = options.model || DEFAULT_MODEL;
  const generationConfig = {
    temperature: options.temperature ?? 0.1,
    maxOutputTokens: options.maxOutputTokens || 32768
  };
  if (options.schema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = options.schema;
  }
  const payload = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig };

  const retries = options.retries ?? 4;
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const delay = Math.min(30000, 2000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
      options.log?.(`   ↻ Retrying Gemini (attempt ${attempt + 1}/${retries + 1}) in ${Math.round(delay / 1000)}s...`);
      await new Promise(r => setTimeout(r, delay));
    }
    let res;
    try {
      res = await postJson(model, apiKey, payload, options.timeoutMs || 180000);
    } catch (error) {
      lastError = error;
      continue;
    }

    if (res.status !== 200) {
      let message = res.data;
      try { message = JSON.parse(res.data).error?.message || res.data; } catch { /* raw */ }
      lastError = new Error(`Gemini API error: ${res.status} - ${String(message).slice(0, 500)}`);
      lastError.status = res.status;
      lastError.model = model;
      // A daily / free-tier quota will not recover by retrying in a few seconds
      if (res.status === 429 && /per ?day|PerDay|free_tier_requests|limit: 0\b/i.test(res.data)) {
        lastError.code = 'QUOTA';
        throw lastError;
      }
      if (res.status === 404) {
        lastError.code = 'MODEL_NOT_FOUND';
        throw lastError;
      }
      if (RETRYABLE.has(res.status)) {
        lastError.code = res.status === 429 ? 'RATE_LIMIT' : 'UNAVAILABLE';
        continue;
      }
      throw lastError;
    }

    let response;
    try {
      response = JSON.parse(res.data);
    } catch (error) {
      lastError = new Error(`Failed to parse Gemini response: ${error.message}`);
      continue;
    }

    const candidate = response.candidates?.[0];
    if (!candidate) {
      const reason = response.promptFeedback?.blockReason;
      throw new Error(reason ? `Gemini blocked the prompt: ${reason}` : 'No response from Gemini');
    }
    const text = (candidate.content?.parts || []).map(p => p.text || '').join('');
    if (candidate.finishReason === 'MAX_TOKENS') {
      const err = new Error('Gemini response was truncated (MAX_TOKENS)');
      err.code = 'TRUNCATED';
      err.partial = text;
      throw err;
    }
    if (!text) {
      lastError = new Error(`Empty response from Gemini (finishReason: ${candidate.finishReason || 'unknown'})`);
      continue;
    }
    return text;
  }
  throw lastError;
}

/**
 * Call Gemini, falling back to other models when one is out of quota,
 * overloaded or unavailable.
 * @returns {Promise<{text: string, model: string}>}
 */
export async function callGeminiWithFallback(prompt, apiKey, options = {}) {
  const primary = options.model || DEFAULT_MODEL;
  const chain = [primary, ...FALLBACK_MODELS.filter(m => m !== primary)];
  let lastError;
  for (const model of chain) {
    try {
      const text = await callGemini(prompt, apiKey, { ...options, model, retries: model === primary ? options.retries : 2 });
      return { text, model };
    } catch (error) {
      lastError = error;
      if (!['QUOTA', 'MODEL_NOT_FOUND', 'UNAVAILABLE', 'RATE_LIMIT'].includes(error.code)) throw error;
      options.log?.(`   ⚠️  ${model}: ${error.code === 'QUOTA' ? 'free-tier quota exhausted' : error.code === 'MODEL_NOT_FOUND' ? 'model not available' : 'overloaded'}; trying next model...`);
    }
  }
  throw lastError;
}

export function estimateTokens(text) {
  // Rough estimate: ~4 characters per token
  return Math.ceil(text.length / 4);
}
