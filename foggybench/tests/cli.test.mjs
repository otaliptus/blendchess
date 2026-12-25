// The routes through signed-in command-line programs: retries and limits, and the tool audit.
// The programs themselves are replaced by small stand-in scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { callCli, QuotaStop, WRAPPER, userText, quotaAllowsStart, setAuditLog } from '../lib/cli.mjs';
import { jailArgs, commonHidden, haveBwrap, runJailed, REPO, ROOM, HOME } from '../lib/jail.mjs';

const PROMPT = { system: 'RULES', stable: ['1. You: e2e4 played (e4).'], volatile: 'It is your move.' };
const dir = mkdtempSync(path.join(os.tmpdir(), 'foggy-cli-'));

function stub(name, body) {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\nconst args = process.argv.slice(2);\nlet input = '';\nprocess.stdin.on('data', (chunk) => { input += chunk; });\nprocess.stdin.on('end', () => {\n${body}\n});\n`);
  chmodSync(file, 0o755);
  return file;
}
const line = (object) => `console.log(${JSON.stringify(JSON.stringify(object))});`;
const noGate = { gate: async () => null, sleep: async () => {} };

test('retries: a passing failure is tried again, a fatal one is not', async () => {
  let calls = 0;
  const answer = await callCli({ name: 'm', provider: 'x' }, PROMPT, {
    ...noGate,
    attempt: async () => {
      calls += 1;
      return calls < 3 ? { problem: { kind: 'transient', message: 'no answer in time' } } : { text: 'MOVE: e2e4', usage: {} };
    },
  });
  assert.equal(answer.text, 'MOVE: e2e4');
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(callCli({ name: 'm', provider: 'x' }, PROMPT, {
    ...noGate,
    attempt: async () => {
      calls += 1;
      return { problem: { kind: 'fatal', message: 'not signed in' } };
    },
  }), /m: not signed in/);
  assert.equal(calls, 1);

  await assert.rejects(callCli({ name: 'm', provider: 'x', maxRetries: 2 }, PROMPT, {
    ...noGate,
    attempt: async () => ({ problem: { kind: 'transient', message: 'flaky' } }),
  }), /m: flaky/);
});

test('limits: a rate limit is waited out, and an allowance floor stops the call as a quota stop', async () => {
  const waits = [];
  let calls = 0;
  const answer = await callCli({ name: 'm', provider: 'x' }, PROMPT, {
    gate: async () => null,
    sleep: async (ms) => { waits.push(ms); },
    attempt: async () => {
      calls += 1;
      return calls === 1 ? { problem: { kind: 'limit', message: '429', resetAt: Date.now() + 5 * 60_000 } } : { text: 'ok', usage: {} };
    },
  });
  assert.equal(answer.text, 'ok');
  assert.equal(waits.length, 1);
  assert.ok(waits[0] > 5 * 60_000 && waits[0] < 7 * 60_000, 'waits until the reset, plus a minute');

  // A limit that resets days later (a weekly allowance used up) is not waited for: the game stops.
  const slept = [];
  const later = await callCli({ name: 'm', provider: 'x' }, PROMPT, {
    gate: async () => null,
    sleep: async (ms) => { slept.push(ms); },
    attempt: async () => ({ problem: { kind: 'limit', message: '429 weekly limit', resetAt: Date.now() + 3 * 86_400_000 } }),
  }).catch((error) => error);
  assert.ok(later instanceof QuotaStop);
  assert.match(later.message, /limited until/);
  assert.ok(later.resetAt > Date.now() + 2 * 86_400_000, 'the stop says when the limit resets');
  assert.equal(slept.length, 0, 'no waiting for a reset days away');

  // A limit message with no reset time (Antigravity's): the route's own allowance reading gives
  // one, and a reset days away stops the game at once, saying when.
  const read = [];
  const unnamed = await callCli({ name: 'm', provider: 'x' }, PROMPT, {
    gate: async () => null,
    sleep: async (ms) => { read.push(`sleep ${ms}`); },
    readReset: async (spec) => { read.push(`read ${spec.name}`); return Date.now() + 2 * 86_400_000; },
    attempt: async () => ({ problem: { kind: 'limit', message: 'Antigravity: quota exhausted' } }),
  }).catch((error) => error);
  assert.ok(unnamed instanceof QuotaStop);
  assert.match(unnamed.message, /limited until/);
  assert.ok(unnamed.resetAt > Date.now() + 86_400_000);
  assert.deepEqual(read, ['read m'], 'one reading, no waiting');

  let attempted = false;
  const failure = await callCli({ name: 'm', provider: 'x' }, PROMPT, {
    gate: async () => 'weekly allowance 61% used',
    sleep: async () => {},
    attempt: async () => { attempted = true; return { text: 'x', usage: {} }; },
  }).catch((error) => error);
  assert.ok(failure instanceof QuotaStop);
  assert.equal(failure.quota, true);
  assert.equal(attempted, false, 'no call is made past the floor');
});

test('limits: while a call waits, the scheduler is told, and told again when it goes on', async () => {
  const seen = [];
  let calls = 0;
  await callCli({ name: 'm', provider: 'x' }, PROMPT, {
    gate: async () => null,
    sleep: async () => { seen.push('sleep'); },
    attempt: async () => {
      calls += 1;
      return calls < 3 ? { problem: { kind: 'limit', message: '5 hour usage limit reached' } } : { text: 'ok', usage: {} };
    },
  }, {
    onLimit: (message) => seen.push(`limit:${message}`),
    onResume: () => seen.push('resume'),
  });
  assert.deepEqual(seen, [
    'limit:5 hour usage limit reached', 'sleep', 'resume',
    'limit:5 hour usage limit reached', 'sleep', 'resume',
  ]);
});

test('claude-cli: asks for no tools, reads the answer, and flags tool use', async () => {
  const clean = stub('claude-clean', `
    const at = (flag) => args[args.indexOf(flag) + 1];
    if (at('--tools') !== '' || !args.includes('--strict-mcp-config') || !args.includes('--no-session-persistence')) { console.error('bad flags'); process.exit(2); }
    if (process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== '1' || process.env.CLAUDE_EFFORT) { console.error('bad env'); process.exit(2); }
    ${line({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] })}
    console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: at('--system-prompt').slice(0, 9) + '|' + at('--model') + '|' + at('--effort') + '|' + input.length }] } }));
    ${line({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.31, resetsAt: 1900000000 } } } })}
    console.log(JSON.stringify({ type: 'result', is_error: false, num_turns: 1, result: 'NOTES: x\\nMOVE: e2e4', total_cost_usd: 0.02, usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 600, output_tokens: 50, output_tokens_details: { thinking_tokens: 40 } } }));
  `);
  process.env.CLAUDE_EFFORT = 'max';
  const answer = await callCli({ name: 'c', provider: 'claude-cli', model: 'claude-test', effort: 'high', bin: clean, jail: false }, PROMPT, noGate);
  delete process.env.CLAUDE_EFFORT;
  assert.equal(answer.text, 'NOTES: x\nMOVE: e2e4');
  assert.equal(answer.violation, '');
  assert.deepEqual(answer.usage, { in: 703, out: 50, cached: 600, think: 40, costUsd: 0.02 });

  const cheat = stub('claude-cheat', `
    ${line({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] })}
    ${line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] } })}
    ${line({ type: 'result', is_error: false, num_turns: 2, result: 'MOVE: e2e4', usage: {} })}
  `);
  const flagged = await callCli({ name: 'c', provider: 'claude-cli', model: 'm', bin: cheat, jail: false }, PROMPT, noGate);
  assert.match(flagged.violation, /Read/);

  // Two rounds without a tool call, from a program that offered no tool: the answer is the
  // model's own and is read. (It used to be thrown away, and the model was told it had used a tool.)
  const twoRounds = stub('claude-two-rounds', `
    ${line({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] })}
    ${line({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '...' }] } })}
    ${line({ type: 'assistant', message: { content: [{ type: 'text', text: 'MOVE: e3d4' }] } })}
    ${line({ type: 'result', is_error: false, num_turns: 2, result: 'MOVE: e3d4', usage: {} })}
  `);
  const kept = await callCli({ name: 'c', provider: 'claude-cli', model: 'm', bin: twoRounds, jail: false }, PROMPT, noGate);
  assert.equal(kept.violation, '');
  assert.equal(kept.text, 'MOVE: e3d4');

  // If the program offers the model any tool at all, the setup is wrong: do not play.
  const armed = stub('claude-armed', `
    ${line({ type: 'system', subtype: 'init', tools: ['Bash', 'Read'], mcp_servers: [] })}
    ${line({ type: 'result', is_error: false, num_turns: 1, result: 'MOVE: e2e4', usage: {} })}
  `);
  await assert.rejects(callCli({ name: 'c', provider: 'claude-cli', model: 'm', bin: armed, jail: false }, PROMPT, noGate), /offered tools \(Bash, Read\)/);

  const limited = stub('claude-limited', `
    ${line({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] })}
    ${line({ type: 'result', is_error: true, api_error_status: 429, result: 'You have hit your limit', usage: {} })}
  `);
  const waits = [];
  await assert.rejects(callCli({ name: 'c', provider: 'claude-cli', model: 'm', bin: limited, jail: false, limitWaitMinutes: 0 }, PROMPT, {
    gate: async () => null,
    sleep: async (ms) => { waits.push(ms); await new Promise((resolve) => setTimeout(resolve, 5)); },
  }), (error) => error instanceof QuotaStop);
});

test('a request the service declines is an unusable answer and is not asked again', async () => {
  const counter = path.join(dir, 'declined-count');
  const declined = stub('claude-declined', `
    require('fs').appendFileSync(${JSON.stringify(counter)}, 'x');
    ${line({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] })}
    ${line({ type: 'result', is_error: true, result: 'Safeguards flagged this request. Details: `[reasoning_extraction]` Request ID: req_1', usage: {} })}
  `);
  const sleeps = [];
  const answer = await callCli({ name: 'c', provider: 'claude-cli', model: 'm', bin: declined, jail: false }, PROMPT, {
    gate: async () => null,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(answer.text, '');
  assert.equal(answer.note, 'refusal');
  assert.equal(readFileSync(counter, 'utf8'), 'x', 'the program was started once');
  assert.deepEqual(sleeps, []);
});

test('codex: tool features are switched off, and any item that is not plain text is a violation', async () => {
  const clean = stub('codex-clean', `
    const off = args.filter((arg, index) => args[index - 1] === '--disable');
    for (const feature of ['shell_tool', 'unified_exec', 'code_mode_host', 'apps', 'plugins', 'multi_agent', 'memories']) if (!off.includes(feature)) { console.error('still on: ' + feature); process.exit(2); }
    if (!args.includes('--ephemeral') || !args.includes('--ignore-user-config') || !args.includes('web_search="disabled"')) { console.error('bad flags'); process.exit(2); }
    ${line({ type: 'item.completed', item: { type: 'error', message: 'Code Mode is unavailable' } })}
    ${line({ type: 'item.completed', item: { type: 'reasoning', text: 'thinking' } })}
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'MOVE: g1f3 ' + args[args.indexOf('-m') + 1] + ' ' + (args.includes('model_reasoning_effort="high"')) } }));
    ${line({ type: 'turn.completed', usage: { input_tokens: 5000, cached_input_tokens: 2000, output_tokens: 90, reasoning_output_tokens: 70 } })}
  `);
  const answer = await callCli({ name: 'g', provider: 'codex', model: 'gpt-test', effort: 'high', bin: clean, jail: false }, PROMPT, noGate);
  assert.equal(answer.text, 'MOVE: g1f3 gpt-test true');
  assert.equal(answer.violation, '');
  assert.deepEqual(answer.usage, { in: 5000, out: 90, cached: 2000, think: 70, costUsd: 0 });

  const cheat = stub('codex-cheat', `
    ${line({ type: 'item.started', item: { type: 'command_execution', command: 'cat results' } })}
    ${line({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'read_mcp_resource' } })}
    ${line({ type: 'item.completed', item: { type: 'agent_message', text: 'MOVE: e2e4' } })}
    ${line({ type: 'turn.completed', usage: {} })}
  `);
  const flagged = await callCli({ name: 'g', provider: 'codex', model: 'm', bin: cheat, jail: false }, PROMPT, noGate);
  assert.match(flagged.violation, /command_execution/);
  assert.match(flagged.violation, /read_mcp_resource/);

  const broken = stub('codex-broken', `
    ${line({ type: 'turn.failed', error: { message: 'You have hit your usage limit' } })}
  `);
  await assert.rejects(callCli({ name: 'g', provider: 'codex', model: 'm', bin: broken, jail: false, limitWaitMinutes: 0 }, PROMPT, {
    gate: async () => null,
    sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); },
  }), (error) => error instanceof QuotaStop);
});

test('with a game clock a slow program is late, not retried; without one it is tried again', async () => {
  const slow = stub('claude-slow', 'setTimeout(() => {}, 30000);');
  let pauses = 0;
  const late = await callCli({ name: 'c', provider: 'claude-cli', model: 'm', bin: slow, jail: false }, PROMPT, noGate, { answerSeconds: 0.3 });
  assert.equal(late.note, 'timeout');
  assert.equal(late.text, '');

  await assert.rejects(callCli({ name: 'c', provider: 'claude-cli', model: 'm', bin: slow, jail: false, timeoutMs: 200, maxRetries: 1 }, PROMPT, {
    gate: async () => null,
    sleep: async () => { pauses += 1; },
  }), /no answer in time/);
  assert.equal(pauses, 1);
});

test('opencode: a call that was refused by the service and asked again says so in the audit log', async () => {
  const refused = stub('opencode-refused', [
    'if (args[0] !== "run") return;',
    line({ type: 'step_start', sessionID: 's1' }),
    line({ type: 'retry', sessionID: 's1', error: { type: 'provider.rate-limit', status: 429 } }),
    line({ type: 'retry', sessionID: 's1', error: { type: 'provider.rate-limit', status: 429 } }),
    line({ type: 'text', sessionID: 's1', part: { text: 'MOVE: e2e4' } }),
    line({ type: 'step_finish', sessionID: 's1', part: { tokens: { input: 10, output: 4, reasoning: 6 } } }),
  ].join('\n'));
  const file = path.join(dir, 'audit-opencode.jsonl');
  setAuditLog(file);
  try {
    const answer = await callCli({ name: 'o', provider: 'opencode', model: 'gw/m', effort: 'high', bin: refused }, PROMPT, noGate);
    assert.equal(answer.text, 'MOVE: e2e4');
    assert.equal(answer.waits, 2);
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((text) => JSON.parse(text));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].waits, 2);
    assert.equal(lines[0].out, 10);
  } finally {
    setAuditLog('');
  }
});

test('the prompt for these routes is the same text every other model gets', () => {
  assert.equal(userText(PROMPT), 'RULES\n\n1. You: e2e4 played (e4).\n\nIt is your move.\n');
  assert.match(WRAPPER, /no tools/);
});

test('sandbox: the benchmark, other programs\' stores and the home folder are out of sight', { skip: !haveBwrap() || spawnSync('bwrap', ['--bind', '/', '/', 'true']).status !== 0 }, async () => {
  const hidden = commonHidden();
  assert.ok(hidden.includes(REPO), 'the repository with every game record is hidden');
  assert.ok(hidden.some((folder) => folder.endsWith(path.join('.claude', 'projects'))));
  assert.ok(hidden.some((folder) => folder.endsWith(path.join('.local', 'share', 'opencode'))));

  // mask: the repository is an empty folder inside, and the runner's process cannot be seen.
  const masked = await runJailed(['sh', '-c', `ls -A ${JSON.stringify(REPO)} | wc -l; ls /proc | grep -c '^[0-9]'; pwd`], { mode: 'mask', hide: hidden }, {});
  const [files, processes, cwd] = masked.out.trim().split('\n');
  assert.equal(files.trim(), '0');
  assert.ok(Number(processes) < 6, `only the sandbox's own processes are visible, saw ${processes}`);
  assert.equal(cwd, ROOM);

  // strict: nothing of the home folder exists except what is bound in on purpose.
  const strict = await runJailed(['sh', '-c', `ls -A ${JSON.stringify(HOME)} | wc -l; test -e ${JSON.stringify(REPO)} && echo visible || echo hidden`], { mode: 'strict' }, {});
  assert.deepEqual(strict.out.trim().split('\n').map((text) => text.trim()), ['0', 'hidden']);
  assert.ok(jailArgs({ mode: 'strict' }).includes('--unshare-pid'));
});

test('claude-cli: a model that draws on a second weekly allowance is held to the limit on both', async () => {
  const windows = (extra) => line({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.41, resetsAt: 1900000000 }, ...extra } } });
  const program = (name, extra) => stub(name, `
    ${line({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] })}
    ${windows(extra)}
    ${line({ type: 'result', is_error: false, num_turns: 1, result: 'MOVE: e2e4', usage: {} })}
  `);
  const quota = { weeklyMaxUsed: 0.55 };
  const big = { name: 'big', provider: 'claude-cli', model: 'claude-big', bin: program('claude-big', { seven_day_overage_included: { utilization: 0.58, resetsAt: 1900000000 } }), jail: false, quota };
  const small = { name: 'small', provider: 'claude-cli', model: 'claude-small', bin: program('claude-small', {}), jail: false, quota };
  await callCli(big, PROMPT, noGate);
  await callCli(small, PROMPT, noGate);
  const forBig = await quotaAllowsStart(big);
  assert.equal(forBig.ok, false);
  assert.match(forBig.why, /58% used/);
  // The other model shares only the account's own weekly window, which is under the limit.
  assert.equal((await quotaAllowsStart(small)).ok, true);
});

test('pi: asks for no tools at all, reads the answer and its usage, and flags tool use, errors and a wrong model', async () => {
  const flags = ['--no-session', '--no-tools', '--no-mcp', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-approve'];
  const turn = (message, extra = {}) => ({ type: 'turn_end', message: { role: 'assistant', provider: 'google-ai-ultra', model: 'gemini-4-neon', stopReason: 'stop', ...message }, toolResults: [], ...extra });
  const clean = stub('pi-clean', `
    const at = (flag) => args[args.indexOf(flag) + 1];
    if (${JSON.stringify(flags)}.some((flag) => !args.includes(flag)) || at('--mode') !== 'json' || !args.includes('-p')) { console.error('bad flags'); process.exit(2); }
    if (process.env.GOOGLE_API_KEY || process.env.CLAUDE_EFFORT) { console.error('bad env'); process.exit(2); }
    ${line({ type: 'session', version: 3 })}
    console.log(JSON.stringify({ type: 'turn_end', toolResults: [], message: { role: 'assistant', provider: at('--provider'), model: at('--model'), stopReason: 'stop',
      content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: at('--system-prompt').slice(0, 9) + '|' + at('--thinking') + '|' + input.length }],
      usage: { input: 100, output: 50, cacheRead: 600, cacheWrite: 3, reasoning: 40, cost: { total: 0.01 } } } }));
    ${line({ type: 'agent_end', messages: [] })}
  `);
  process.env.GOOGLE_API_KEY = 'must-not-reach-the-player';
  const spec = { name: 'g', provider: 'pi', model: 'google-ai-ultra/gemini-4-neon', effort: 'high', bin: clean, jail: false };
  const answer = await callCli(spec, PROMPT, noGate);
  delete process.env.GOOGLE_API_KEY;
  assert.equal(answer.text, `You are a|high|${'RULES\n\n1. You: e2e4 played (e4).\n\nIt is your move.\n'.length}`);
  assert.equal(answer.violation, '');
  assert.deepEqual(answer.usage, { in: 703, out: 50, cached: 600, think: 40, costUsd: 0.01 });

  // A tool call in the stream: the answer is not used.
  const cheat = stub('pi-cheat', `
    ${line({ type: 'tool_execution_start', toolName: 'read' })}
    ${line(turn({ content: [{ type: 'toolCall', name: 'read' }] }, { toolResults: [{ toolName: 'read' }] }))}
    ${line(turn({ content: [{ type: 'text', text: 'MOVE: e2e4' }] }))}
  `);
  const flagged = await callCli({ ...spec, bin: cheat }, PROMPT, noGate);
  assert.match(flagged.violation, /tool use \(.*read/);

  // The service refuses the key: the game does not go on with this player.
  const expired = stub('pi-expired', `
    ${line(turn({ content: [], stopReason: 'error', errorMessage: 'opencode-go API error (401): {"code":"api_key_expired","message":"This API key has expired."}' }))}
  `);
  await assert.rejects(callCli({ ...spec, bin: expired }, PROMPT, noGate), /^Error: g: pi: .*api_key_expired/);

  // Another model answered than the one asked for.
  const other = stub('pi-other', `
    ${line(turn({ model: 'gemini-3.5-flash-lite', content: [{ type: 'text', text: 'MOVE: e2e4' }] }))}
  `);
  await assert.rejects(callCli({ ...spec, bin: other }, PROMPT, noGate), /pi answered with gemini-3.5-flash-lite, not gemini-4-neon/);

  // The model has to be written with its provider.
  await assert.rejects(callCli({ ...spec, model: 'gemini-4-neon' }, PROMPT, noGate), /write the model as "provider\/model"/);
});
