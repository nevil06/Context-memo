/**
 * Mock LLM server that speaks the three wire protocols context-memo uses:
 *   /gemini/v1beta/models/<model>:generateContent        (Google Gemini)
 *   /anthropic/v1/messages                                (Anthropic Messages API, JSON or SSE stream)
 *   /openai/v1/chat/completions                           (OpenAI-compatible)
 *
 * `respond({ kind, prompt, body, protocol })` returns the object (or raw string)
 * the "model" answers with; kind is 'factcheck' or 'semantic'. Every request is
 * recorded in server.requests so tests can assert on what was sent.
 */

import http from 'http';

export function kindOf(prompt) {
  return /You are a strict fact-checker/.test(prompt) ? 'factcheck' : 'semantic';
}

/** Statements in a fact-check prompt: [{id, field, text}] */
export function statementsOf(prompt) {
  const section = prompt.split('## STATEMENTS\n')[1]?.split('\n## ')[0] || '';
  return section.split('\n').map(l => l.match(/^(\d+)\. \[([^\]]+)\] (.*)$/)).filter(Boolean)
    .map(m => ({ id: Number(m[1]), field: m[2], text: m[3] }));
}

function sse(res, model, text, stopReason) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev('message_start', { message: { id: 'msg_mock', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
  ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  for (let i = 0; i < text.length; i += 2000) ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: text.slice(i, i + 2000) } });
  ev('content_block_stop', { index: 0 });
  ev('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 42 } });
  ev('message_stop', {});
  res.end();
}

/**
 * @param {Function} respond
 * @param {Object} [behaviour]
 *   openaiReject: Set of response_format types to reject with 400 ('json_schema','json_object')
 *   failFactCheck: return HTTP 500 for every fact-check request
 *   geminiQuotaModels: Set of Gemini models that answer 429 daily-quota
 */
export async function startMockLlm(respond, behaviour = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
      const url = req.url;
      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
      };
      try {
        if (url.startsWith('/gemini/')) {
          const model = decodeURIComponent(url.match(/models\/([^:]+):/)[1]);
          const prompt = body.contents?.[0]?.parts?.[0]?.text || '';
          const kind = kindOf(prompt);
          requests.push({ protocol: 'gemini', model, kind, body, headers: req.headers });
          if (behaviour.geminiQuotaModels?.has(model)) return send(429, { error: { code: 429, message: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 0 PerDay' } });
          if (behaviour.failFactCheck && kind === 'factcheck') return send(500, { error: { message: 'internal' } });
          const out = await respond({ kind, prompt, body, protocol: 'gemini', model });
          return send(200, { candidates: [{ content: { parts: [{ text: typeof out === 'string' ? out : JSON.stringify(out) }] }, finishReason: 'STOP' }] });
        }
        if (url.startsWith('/anthropic/')) {
          const prompt = typeof body.messages?.[0]?.content === 'string' ? body.messages[0].content : '';
          const kind = kindOf(prompt);
          requests.push({ protocol: 'anthropic', model: body.model, kind, body, headers: req.headers, url });
          if (req.headers['x-api-key'] === 'bad-key' || req.headers.authorization === 'Bearer bad-key' || (!req.headers['x-api-key'] && !req.headers.authorization)) return send(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
          if (behaviour.failFactCheck && kind === 'factcheck') return send(500, { type: 'error', error: { type: 'api_error', message: 'internal' } });
          const out = await respond({ kind, prompt, body, protocol: 'anthropic', model: body.model });
          const text = typeof out === 'string' ? out : JSON.stringify(out);
          if (body.stream) return sse(res, body.model, text, 'end_turn');
          return send(200, { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 42 } });
        }
        if (url.startsWith('/openai/')) {
          const prompt = body.messages?.[0]?.content || '';
          const kind = kindOf(prompt);
          const rf = body.response_format?.type || 'none';
          requests.push({ protocol: 'openai', model: body.model, kind, body, headers: req.headers, responseFormat: rf });
          if (behaviour.openaiReject?.has(rf)) return send(400, { error: { message: `response_format of type ${rf} is not supported by this model`, type: 'invalid_request_error' } });
          if (behaviour.failFactCheck && kind === 'factcheck') return send(500, { error: { message: 'internal' } });
          const out = await respond({ kind, prompt, body, protocol: 'openai', model: body.model, responseFormat: rf });
          return send(200, { id: 'cmpl', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: typeof out === 'string' ? out : JSON.stringify(out) }, finish_reason: 'stop' }] });
        }
        send(404, { error: { message: `no route ${url}` } });
      } catch (e) {
        send(500, { error: { message: e.message } });
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise(r => server.close(r))
  };
}
