import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { callModel } from '../lib/providers.mjs';

const prompt = {
  system: 'You are playing Blendchess.',
  stable: ['The game so far, as the umpire told it to you:', '1. You: e2e4 played (e4).', '1. Opponent: moved.'],
  volatile: 'It is your move.',
};

// A local stand-in for a model server: answers every POST from `reply(request, count)`.
async function stubServer(reply) {
  const seen = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const record = { url: request.url, headers: request.headers, body: body ? JSON.parse(body) : null };
      seen.push(record);
      const answer = reply(record, seen.length);
      response.writeHead(answer.status || 200, { 'Content-Type': 'application/json', ...(answer.headers || {}) });
      response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { seen, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('openai provider: sends the rules as the system message and reads the answer and usage', async () => {
  const stub = await stubServer(() => ({
    body: { choices: [{ message: { content: 'NOTES: x\nMOVE: g1f3' }, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 9 } },
  }));
  try {
    const answer = await callModel({ name: 'm', provider: 'openai', baseUrl: `${stub.url}/v1`, model: 'some-model', apiKey: 'k', maxTokens: 300, temperature: 0.2, params: { top_p: 0.9 } }, prompt, { seed: 1 });
    assert.equal(answer.text, 'NOTES: x\nMOVE: g1f3');
    assert.deepEqual(answer.usage, { in: 120, out: 9, cached: 0, think: 0 });
    const sent = stub.seen[0];
    assert.equal(sent.url, '/v1/chat/completions');
    assert.equal(sent.headers.authorization, 'Bearer k');
    assert.equal(sent.body.model, 'some-model');
    assert.equal(sent.body.max_tokens, 300);
    assert.equal(sent.body.top_p, 0.9);
    assert.equal(sent.body.messages[0].role, 'system');
    assert.match(sent.body.messages[1].content, /1\. Opponent: moved\.\n\nIt is your move\./);
  } finally {
    await stub.close();
  }
});

test('openai provider: retries a busy server and reads a reasoning-only answer', async () => {
  const stub = await stubServer((request, count) => (count === 1
    ? { status: 503, body: { error: 'busy' } }
    : { body: { choices: [{ message: { content: '', reasoning_content: 'thinking... MOVE: a2a3' }, finish_reason: 'length' }] } }));
  try {
    const answer = await callModel({ name: 'm', provider: 'openai', baseUrl: stub.url, model: 'x' }, prompt, {});
    assert.equal(stub.seen.length, 2);
    assert.match(answer.text, /a2a3/);
    assert.equal(answer.note, 'max_tokens');
  } finally {
    await stub.close();
  }
});

test('openai provider: a refused request is an error, not a move', async () => {
  const stub = await stubServer(() => ({ status: 401, body: { error: 'bad key' } }));
  try {
    await assert.rejects(callModel({ name: 'm', provider: 'openai', baseUrl: stub.url, model: 'x' }, prompt, {}), /answered 401/);
    assert.equal(stub.seen.length, 1);
  } finally {
    await stub.close();
  }
});

test('command provider: the prompt goes in on stdin and the answer comes back from stdout', async () => {
  const program = "let text = ''; process.stdin.on('data', (c) => { text += c; }).on('end', () => { console.log(text.includes('It is your move.') ? 'MOVE: e2e4' : 'MOVE: none'); });";
  const answer = await callModel({ name: 'cli', provider: 'command', command: [process.execPath, '-e', program] }, prompt, {});
  assert.equal(answer.text.trim(), 'MOVE: e2e4');
  await assert.rejects(callModel({ name: 'cli', provider: 'command', command: [process.execPath, '-e', 'process.exit(3)'] }, prompt, {}), /exited with 3/);
});

let sdkInstalled = true;
try {
  await import('@anthropic-ai/sdk');
} catch {
  sdkInstalled = false;
}

// This checks what the benchmark sends through the SDK and how it reads the reply. It does not
// check that the real API accepts the request: that needs a signed-in account.
test('callsAtOnce: a player at several boards asks its server one question at a time', async () => {
  const prompt = { system: 'rules', stable: ['story'], volatile: 'position' };
  const command = ['bash', '-c', 'date +%s%N; sleep 0.2; date +%s%N'];
  const spans = async (spec) => {
    const answers = await Promise.all([1, 2, 3].map(() => callModel(spec, prompt, {})));
    return answers.map((answer) => answer.text.trim().split('\n').map(Number)).sort((a, b) => a[0] - b[0]);
  };
  const queued = await spans({ name: 'one-card', provider: 'command', command, callsAtOnce: 1 });
  for (let i = 1; i < queued.length; i += 1) assert.ok(queued[i][0] >= queued[i - 1][1], 'two calls ran at the same time');
  const open = await spans({ name: 'many-cards', provider: 'command', command });
  assert.ok(open[1][0] < open[0][1], 'calls without the setting should overlap');
});

test('callGroup: players served by one account share its limit on calls at once', async () => {
  const prompt = { system: 'rules', stable: ['story'], volatile: 'position' };
  const command = ['bash', '-c', 'date +%s%N; sleep 0.2; date +%s%N'];
  const player = (name) => ({ name, provider: 'command', command, callGroup: 'one-account', callsAtOnce: 2 });
  const answers = await Promise.all(['a', 'b', 'c', 'd', 'a', 'b'].map((name) => callModel(player(name), prompt, {})));
  const spans = answers.map((answer) => answer.text.trim().split('\n').map(Number));
  // At the start of every call, count the calls that were running: never more than two.
  for (const [start] of spans) {
    const running = spans.filter(([from, to]) => from <= start && start < to).length;
    assert.ok(running <= 2, `${running} calls of the group ran at the same time`);
  }
  // Two did run together, so the group is not held to one call at a time.
  assert.ok(spans.some(([start], index) => spans.some(([from, to], other) => other !== index && from <= start && start < to)), 'no two calls overlapped');
});

test('callGapMs: calls of one line do not start within the gap of each other', async () => {
  const prompt = { system: 'rules', stable: ['story'], volatile: 'position' };
  const spec = { name: 'gapped', provider: 'command', command: ['bash', '-c', 'date +%s%N'], callsAtOnce: 3, callGapMs: 300 };
  const answers = await Promise.all([1, 2, 3].map(() => callModel(spec, prompt, {})));
  const starts = answers.map((answer) => Number(answer.text.trim()) / 1e6).sort((a, b) => a - b);
  for (let i = 1; i < starts.length; i += 1) assert.ok(starts[i] - starts[i - 1] >= 250, `two calls started ${Math.round(starts[i] - starts[i - 1])} ms apart`);
});

test('anthropic provider: request shape, cache breakpoints, usage and refusals (against a stand-in server)', { skip: !sdkInstalled && 'run npm install in foggybench/ first' }, async () => {
  const stub = await stubServer((request, count) => ({
    body: {
      id: `msg_${count}`,
      type: 'message',
      role: 'assistant',
      model: request.body.model,
      content: count === 1
        ? [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'NOTES: pawn on d5?\nMOVE: d2d4' }]
        : [],
      stop_reason: count === 1 ? 'end_turn' : 'refusal',
      stop_sequence: null,
      usage: { input_tokens: 40, cache_read_input_tokens: 900, cache_creation_input_tokens: 60, output_tokens: 25 },
    },
  }));
  try {
    const spec = { name: 'claude', provider: 'anthropic', model: 'claude-opus-5-5', baseUrl: stub.url, apiKey: 'test-key', thinking: 'adaptive', effort: 'medium' };
    const answer = await callModel(spec, prompt, {});
    assert.equal(answer.text, 'NOTES: pawn on d5?\nMOVE: d2d4');
    assert.deepEqual(answer.usage, { in: 1000, out: 25, cached: 900 });
    const sent = stub.seen[0];
    assert.equal(sent.url, '/v1/messages');
    // Older SDK releases send the key as x-api-key, newer ones as a bearer token.
    assert.ok(sent.headers['x-api-key'] === 'test-key' || sent.headers.authorization === 'Bearer test-key');
    assert.equal(sent.body.model, 'claude-opus-5-5');
    assert.deepEqual(sent.body.thinking, { type: 'adaptive' });
    assert.deepEqual(sent.body.output_config, { effort: 'medium' });
    assert.deepEqual(sent.body.system[0].cache_control, { type: 'ephemeral' });
    const blocks = sent.body.messages[0].content;
    assert.equal(blocks.length, prompt.stable.length + 1);
    // The breakpoint sits on the last line of the game so far; the position after it changes every turn.
    assert.deepEqual(blocks[prompt.stable.length - 1].cache_control, { type: 'ephemeral' });
    assert.equal(blocks[blocks.length - 1].cache_control, undefined);
    assert.equal(blocks[blocks.length - 1].text, prompt.volatile);
    assert.equal(sent.body.fallbacks, undefined);

    const declined = await callModel(spec, prompt, {});
    assert.equal(declined.text, '');
    assert.equal(declined.note, 'refusal');
  } finally {
    await stub.close();
  }
});
