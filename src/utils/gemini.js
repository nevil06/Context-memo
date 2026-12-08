/**
 * Backwards-compatible Gemini helpers. The real implementation is the
 * provider-neutral client in ../ai/llm.js.
 */

import { callModel, callLLM, estimateTokens, PROVIDERS } from '../ai/llm.js';

export const DEFAULT_MODEL = PROVIDERS.gemini.defaultModel;
export const FALLBACK_MODELS = PROVIDERS.gemini.fallbackModels;

/** @returns {Promise<string>} */
export function callGemini(prompt, apiKey, options = {}) {
  return callModel(prompt, { ...options, provider: 'gemini', apiKey });
}

/** @returns {Promise<{text: string, model: string}>} */
export function callGeminiWithFallback(prompt, apiKey, options = {}) {
  return callLLM(prompt, { ...options, provider: 'gemini', apiKey });
}

export { estimateTokens };
