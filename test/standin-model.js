// A stand-in for the model, on this computer: Claude Code is pointed at it (ANTHROPIC_BASE_URL and a made-up key), so
// tests run the real Claude Code binary with no tokens spent, see every byte it would send to the model, and script
// what "the model" does next (call a reader tool, then answer).
import http from 'node:http';

let n = 0;
const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.end();
};

/** A reply: { text } to answer, or { tool, input } to call one tool. */
function events(step, model) {
  const id = `msg_standin_${++n}`;
  const start = ['message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }];
  const end = stop => [
    ['message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }],
    ['message_stop', {}],
  ];
  if (step.tool)
    return [
      start,
      ['content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_standin_${n}`, name: step.tool, input: {} } }],
      ['content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.input ?? {}) } }],
      ['content_block_stop', { index: 0 }],
      ...end('tool_use'),
    ];
  return [
    start,
    ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: step.text ?? '' } }],
    ['content_block_stop', { index: 0 }],
    ...end('end_turn'),
  ];
}

/** How many tool results the conversation has so far: which step of the script comes next. */
export const toolResults = body =>
  (body.messages ?? []).flatMap(m => (Array.isArray(m.content) ? m.content : [])).filter(c => c.type === 'tool_result');

/**
 * Starts the stand-in. `script(body)` returns the next step for a request. Every request is kept in `requests`
 * (parsed body and raw text) so a test can check what would have reached the model.
 */
export async function startStandin(script = () => ({ text: 'ok' })) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => (raw += d));
    req.on('end', () => {
      if (req.method === 'POST' && req.url.startsWith('/v1/messages')) {
        if (req.url.includes('count_tokens')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end('{"input_tokens":1}');
        }
        let body = {};
        try {
          body = JSON.parse(raw);
        } catch {}
        requests.push({ body, raw, headers: req.headers });
        const step = script(body, requests) ?? { text: '' };
        if (body.stream === false) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(
            JSON.stringify({
              id: `msg_standin_${++n}`,
              type: 'message',
              role: 'assistant',
              model: body.model,
              content: step.tool ? [{ type: 'tool_use', id: `toolu_${n}`, name: step.tool, input: step.input ?? {} }] : [{ type: 'text', text: step.text ?? '' }],
              stop_reason: step.tool ? 'tool_use' : 'end_turn',
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            }),
          );
        }
        return sse(res, events(step, body.model));
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    requests,
    env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'sk-standin-not-a-real-key' },
    close: () => new Promise(r => server.close(r)),
  };
}
