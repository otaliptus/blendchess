// Models that are reached through a signed-in command-line program instead of an API key:
//
//   claude-cli   Claude models through Claude Code (`claude -p`)
//   codex        OpenAI models through Codex (`codex exec`)
//   agy          Gemini models through Antigravity (`agy -p`)
//   opencode     anything OpenCode is signed in to (`opencode run`)
//   pi           anything pi is signed in to (`pi -p`): the model is written "provider/model"
//                as pi lists it, for example "google-ai-ultra/gemini-4-neon"
//
// These programs are agents: left alone they give the model file, shell and web tools. A model
// with tools could read the full position or its opponent's prompts from this machine, so every
// route here does three things (see jail.mjs for the sandbox):
//
//   - switches tools off where the program can do that (Claude Code, OpenCode and pi: no tools
//     at all; Codex: the tool features off, what stays declared cannot run);
//   - runs the program in a sandbox that hides the benchmark and the other programs' stores.
//     Antigravity cannot switch its tools off, so it gets the strict sandbox: an empty home
//     folder, a fresh conversation store for every call, shell commands denied;
//   - audits the event stream of every call. If a tool was touched, the answer is not used and
//     the call is reported as a violation.
//
// Each call starts a fresh conversation. Nothing is carried over between calls except what the
// benchmark puts in the prompt.

import { execFile, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { HOME, ROOM, STATE, commonHidden, stageFile, runJailed, runProcess, spawnJailed } from './jail.mjs';

// Sent to every model on these routes, in the place the program has for standing instructions.
export const WRAPPER = 'You are a player in a text-only board game. You have no tools in this game and you need none: everything you are allowed to know is in the message. Reply with plain text only. A reply that calls any tool is thrown away and counts against you.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tail = (text, size = 300) => String(text || '').trim().slice(-size).replace(/\s+/g, ' ');
const log = (line) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

// How long one call may take. In a game with a clock ("answerSeconds" in the limits) an answer
// that is not there in time is simply late: it is not asked for again, it counts as an unusable
// answer. Without a clock a call that hangs is treated as a passing failure and repeated.
const clockMs = (spec, context) => (context.answerSeconds ? context.answerSeconds * 1000 : spec.timeoutMs ?? 900_000);
const late = (context) => (context.answerSeconds
  ? { text: '', usage: { in: 0, out: 0, cached: 0, think: 0, costUsd: 0 }, note: 'timeout', violation: '' }
  : { problem: { kind: 'transient', message: 'no answer in time' } });

// The audit log: one line per model call with what the tool audit saw. run.mjs points it at
// <results>/<run>/audit.jsonl. With FOGGY_TRACE_DIR set, the raw event stream of every call is
// kept as well (it holds the prompts, so only for looking into a problem).
let auditFile = '';
export function setAuditLog(file) {
  auditFile = file || '';
}
let traceCount = 0;
function trace(spec, run) {
  const dir = process.env.FOGGY_TRACE_DIR;
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    traceCount += 1;
    writeFileSync(path.join(dir, `${Date.now()}-${traceCount}-${String(spec.name).replace(/[^A-Za-z0-9._-]+/g, '-')}.jsonl`), `${run.out}\n--- stderr ---\n${run.err}\n`);
  } catch {
    // tracing must never break a game
  }
}
function audit(spec, began, result) {
  if (!auditFile) return;
  const usage = result.usage || {};
  const line = {
    at: new Date().toISOString(),
    player: spec.name,
    provider: spec.provider,
    model: spec.model,
    ms: Date.now() - began,
    in: usage.in || 0,
    out: usage.out || 0,
    think: usage.think || 0,
    cached: usage.cached || 0,
    toolUse: result.violation || '',
    ...(result.rounds > 1 ? { rounds: result.rounds } : {}),
    note: result.note || '',
    problem: result.problem ? `${result.problem.kind}: ${result.problem.message}` : '',
  };
  // How often the program was refused by its service and asked again inside this one call (the
  // OpenCode route reports that). The waiting is part of `ms`, so it explains a slow call.
  if (result.waits) line.waits = result.waits;
  try {
    appendFileSync(auditFile, `${JSON.stringify(line)}\n`);
  } catch {
    // the audit log must never break a game
  }
}

export function userText(prompt) {
  return `${prompt.system}\n\n${prompt.stable.join('\n')}\n\n${prompt.volatile}\n`;
}

function jsonLines(text) {
  const events = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // A cut-off line at the end of a killed process: ignore.
    }
  }
  return events;
}

function classify(message, fallback = 'transient') {
  const text = String(message || '');
  // The service declined the request on purpose (a safeguard, a usage policy, a content filter).
  // That is an answer of its own kind: it is not asked again as if the line had dropped.
  if (/reasoning_extraction|safeguards? flagged|safety measures flagged|flagged this (message|request)|usage policy|can't help with this|blocked by content filtering/i.test(text)) return 'declined';
  if (/usage limit|rate.?limit|hit your limit|limit reached|quota|exhausted|too many requests|\b429\b|insufficient (balance|credit)/i.test(text)) return 'limit';
  if (/\b401\b|\b403\b|unauthori[sz]ed|not (logged|signed) in|log ?in again|api key|expired|authenticat/i.test(text)) return 'fatal';
  if (/(unknown|invalid|unsupported) model|model .{0,60}(not found|does not exist|not supported|unavailable)|variant unavailable|no-route/i.test(text)) return 'fatal';
  return fallback;
}

// --- How much of an account's allowance has been used ------------------------------------------
//
// The benchmark runs on the same sign-ins the owner of this machine works with. Each family of
// models keeps the latest reading of its usage windows here, and a player's "quota" setting says
// how far the benchmark may take them:
//
//   "quota": { "weeklyMaxUsed": 0.55, "fiveHourMaxUsed": 0.9 }
//
// Above weeklyMaxUsed no new game is started for that player. Games already running may go on
// until five points above it; then calls stop and those games are replayed on a later run. A full
// five-hour window only pauses the calls until it resets.

const quotaState = { claude: { windows: {}, at: 0 }, agy: { windows: {}, at: 0 }, codex: { windows: {}, at: 0 } };
const WEEKLY_OVERRUN = 0.05;

export function quotaSnapshot() {
  const out = {};
  for (const [family, state] of Object.entries(quotaState)) {
    if (!state.at) continue;
    out[family] = { at: state.at, windows: state.windows };
  }
  return out;
}

function familyOf(spec) {
  if (spec.provider === 'claude-cli') return 'claude';
  if (spec.provider === 'agy') return 'agy';
  if (spec.provider === 'codex') return 'codex';
  return null;
}

function limitsOf(spec) {
  const quota = spec.quota || {};
  return { weekly: quota.weeklyMaxUsed ?? 0.9, fiveHour: quota.fiveHourMaxUsed ?? 0.95 };
}

// Claude Code reports the account's weekly window with every call, and with the calls of some
// models a second weekly window that only those models draw on (seen: "seven_day_overage_included"
// with Fable). Which weekly windows a model's calls report is remembered, so that the limit of a
// run is held against every window the model uses up.
function noteClaudeQuota(info, spec = null) {
  if (!info) return;
  const state = quotaState.claude;
  const windows = info.unifiedWindows || {};
  const names = [];
  for (const [name, value] of Object.entries(windows)) {
    if (value && typeof value.utilization === 'number') {
      state.windows[name] = { used: value.utilization, resetsAt: (value.resetsAt || 0) * 1000 };
      names.push(name);
    }
  }
  if (info.rateLimitType && typeof info.utilization === 'number') {
    state.windows[info.rateLimitType] = { used: info.utilization, resetsAt: (info.resetsAt || 0) * 1000 };
    names.push(info.rateLimitType);
  }
  if (spec && spec.model) {
    if (!state.weeklyOf) state.weeklyOf = {};
    const known = state.weeklyOf[spec.model] || (state.weeklyOf[spec.model] = new Set());
    for (const name of names) if (name.startsWith('seven_day')) known.add(name);
  }
  state.at = Date.now();
}

function agyGroup(spec) {
  return /^gemini/i.test(spec.model || '') ? 'Gemini Models' : 'Claude and GPT models';
}

let agyRefresh = null;
function refreshAgyQuota(spec, maxAgeMs = 90_000) {
  const state = quotaState.agy;
  if (Date.now() - state.at < maxAgeMs) return Promise.resolve();
  if (agyRefresh) return agyRefresh;
  agyRefresh = new Promise((resolve) => {
    execFile(spec.bin || path.join(HOME, '.local', 'bin', 'agy'), ['usage'], { timeout: 60_000 }, (failure, stdout) => {
      if (!failure) {
        for (const line of String(stdout).split('\n')) {
          const [group, label, percent, resets] = line.split('\t');
          const match = /(\d+)%/.exec(percent || '');
          if (!group || !label || !match) continue;
          const window = /week/i.test(label) ? 'seven_day' : /five/i.test(label) ? 'five_hour' : null;
          if (!window) continue;
          const resetsAt = Date.parse(resets || '') || 0;
          state.windows[`${group.trim()}|${window}`] = { used: 1 - Number(match[1]) / 100, resetsAt: resetsAt > 86_400_000 ? resetsAt : 0 };
        }
        state.at = Date.now();
      }
      agyRefresh = null;
      resolve();
    });
  });
  return agyRefresh;
}

// Codex reports its allowance through its local service: one short exchange on stdin and stdout.
let codexRefresh = null;
function refreshCodexQuota(spec, maxAgeMs = 120_000) {
  const state = quotaState.codex;
  if (Date.now() - state.at < maxAgeMs) return Promise.resolve();
  if (codexRefresh) return codexRefresh;
  codexRefresh = new Promise((resolve) => {
    let child;
    let out = '';
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      codexRefresh = null;
      resolve();
    };
    const timer = setTimeout(done, 20_000);
    try {
      child = spawn(spec.bin || 'codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], env: cleanEnv() });
    } catch {
      done();
      return;
    }
    child.on('error', done);
    child.on('close', done);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      for (const event of jsonLines(out)) {
        if (event.id !== 2 || !event.result) continue;
        const limits = event.result.rateLimits || {};
        for (const window of [limits.primary, limits.secondary]) {
          if (!window || typeof window.usedPercent !== 'number') continue;
          const name = (window.windowDurationMins || 0) >= 24 * 60 ? 'seven_day' : 'five_hour';
          state.windows[name] = { used: window.usedPercent / 100, resetsAt: (window.resetsAt || 0) * 1000 };
        }
        state.at = Date.now();
        done();
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'foggybench', title: 'Foggy Bench', version: '1.0.0' } } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} })}\n`);
  });
  return codexRefresh;
}

// A limit message that names no reset time (Antigravity's, for one): the route's own reading of
// its allowance may say when the full window resets. 0 when it does not.
async function resetFromReading(spec) {
  const family = familyOf(spec);
  if (family === 'agy') await refreshAgyQuota(spec, 0);
  else if (family === 'codex') await refreshCodexQuota(spec, 0);
  else return 0;
  const windows = windowsFor(spec) || {};
  const full = [windows.weekly, windows.fiveHour].filter((window) => window && window.used >= 1 && window.resetsAt > Date.now());
  return full.length ? Math.max(...full.map((window) => window.resetsAt)) : 0;
}

function refreshQuota(spec) {
  const family = familyOf(spec);
  if (family === 'agy') return refreshAgyQuota(spec);
  if (family === 'codex') return refreshCodexQuota(spec);
  return Promise.resolve();
}

function windowsFor(spec) {
  const family = familyOf(spec);
  if (!family) return null;
  const state = quotaState[family];
  if (family === 'agy') {
    const group = agyGroup(spec);
    return { weekly: state.windows[`${group}|seven_day`], fiveHour: state.windows[`${group}|five_hour`] };
  }
  if (family === 'claude') {
    // The fullest of the weekly windows this model draws on.
    const names = new Set(['seven_day', ...((state.weeklyOf && state.weeklyOf[spec.model]) || [])]);
    let weekly;
    for (const name of names) {
      const window = state.windows[name];
      if (window && (!weekly || window.used > weekly.used)) weekly = window;
    }
    return { weekly, fiveHour: state.windows.five_hour };
  }
  return { weekly: state.windows.seven_day, fiveHour: state.windows.five_hour };
}

// May a new game be started for this player? Used by the scheduler.
export async function quotaAllowsStart(spec) {
  const family = familyOf(spec);
  if (!family) return { ok: true };
  await refreshQuota(spec);
  const windows = windowsFor(spec);
  const limits = limitsOf(spec);
  if (windows.weekly && windows.weekly.used >= limits.weekly) {
    return { ok: false, why: `weekly allowance ${Math.round(windows.weekly.used * 100)}% used, limit for this run is ${Math.round(limits.weekly * 100)}%` };
  }
  return { ok: true };
}

// Called before every model call. Waits out a full five-hour window; says no once the weekly
// allowance is past its limit for this run.
async function gate(spec, context = {}) {
  const family = familyOf(spec);
  if (!family) return null;
  const limits = limitsOf(spec);
  for (let round = 0; round < 40; round += 1) {
    await refreshQuota(spec);
    const windows = windowsFor(spec);
    if (windows.weekly && windows.weekly.used >= limits.weekly + WEEKLY_OVERRUN) {
      return `weekly allowance ${Math.round(windows.weekly.used * 100)}% used: past the limit set for this run (${Math.round(limits.weekly * 100)}%)`;
    }
    const five = windows.fiveHour;
    if (!five || five.used < limits.fiveHour) return null;
    if (five.resetsAt && five.resetsAt <= Date.now()) {
      // The window has rolled over since the last reading: forget it and let a call find out.
      five.used = 0;
      return null;
    }
    const wait = Math.min(30 * 60_000, Math.max(60_000, (five.resetsAt || Date.now() + 10 * 60_000) - Date.now() + 60_000));
    log(`${spec.name}: five-hour allowance ${Math.round(five.used * 100)}% used, waiting ${Math.round(wait / 60_000)} min`);
    if (context.onLimit) context.onLimit(`five-hour allowance ${Math.round(five.used * 100)}% used`);
    try {
      await sleep(wait);
    } finally {
      if (context.onResume) context.onResume();
    }
    if (family === 'claude') {
      if (five.resetsAt && five.resetsAt <= Date.now()) five.used = 0;
    } else quotaState[family].at = 0;
  }
  return 'the five-hour allowance did not come back';
}

// --- Claude Code ---------------------------------------------------------------------------------

function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    // A benchmark started from inside an agent session must not hand that session's switches
    // (effort, memory, messaging) to the players.
    if (/^(CLAUDE|ANTHROPIC_|OPENCODE_|CODEX_|GEMINI_|GOOGLE_)/.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

async function claudeAttempt(spec, prompt, context = {}) {
  const argv = [
    spec.bin || 'claude', '-p',
    '--model', spec.model,
    '--tools', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--setting-sources', '',
    '--system-prompt', WRAPPER,
    '--output-format', 'stream-json', '--verbose',
  ];
  if (spec.effort) argv.push('--effort', spec.effort);
  const jail = spec.jail === false ? null : { mode: 'mask', hide: commonHidden([path.join(HOME, '.codex')]) };
  const run = await runJailed(argv, jail, {
    input: userText(prompt),
    timeoutMs: clockMs(spec, context),
    env: cleanEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }),
  });
  trace(spec, run);
  if (run.failedToStart) return { problem: { kind: 'fatal', message: `could not start Claude Code: ${tail(run.err)}` } };
  if (run.timedOut) return late(context);

  let init = null;
  let result = null;
  const toolsUsed = [];
  for (const event of jsonLines(run.out)) {
    if (event.type === 'system' && event.subtype === 'init') init = event;
    else if (event.type === 'rate_limit_event') noteClaudeQuota(event.rate_limit_info, spec);
    else if (event.type === 'result') result = event;
    else if (event.type === 'assistant' && event.message && Array.isArray(event.message.content)) {
      for (const block of event.message.content) {
        if (block && /tool_use$/.test(block.type || '')) toolsUsed.push(block.name || block.type);
      }
    }
  }
  if (!result) return { problem: { kind: classify(run.err + run.out), message: `Claude Code gave no result: ${tail(run.err || run.out)}` } };
  // The setup itself is checked on every call: the model must have been offered nothing.
  if (init && ((init.tools && init.tools.length) || (init.mcp_servers && init.mcp_servers.length))) {
    return { problem: { kind: 'fatal', message: `Claude Code offered tools (${[...(init.tools || []), ...(init.mcp_servers || []).map((server) => server.name)].slice(0, 5).join(', ')}): refusing to play` } };
  }
  if (result.is_error) {
    const message = `${result.api_error_status || ''} ${result.result || result.subtype || ''}`.trim();
    const windows = quotaState.claude.windows;
    const resetAt = Math.min(...Object.values(windows).filter((window) => window.used >= 1).map((window) => window.resetsAt).filter(Boolean), Infinity);
    return { problem: { kind: classify(message), message: `Claude Code: ${tail(message)}`, resetAt: Number.isFinite(resetAt) ? resetAt : 0 } };
  }
  const used = result.usage || {};
  const usage = {
    in: (used.input_tokens || 0) + (used.cache_creation_input_tokens || 0) + (used.cache_read_input_tokens || 0),
    out: used.output_tokens || 0,
    cached: used.cache_read_input_tokens || 0,
    think: (used.output_tokens_details && used.output_tokens_details.thinking_tokens) || 0,
    costUsd: result.total_cost_usd || 0,
  };
  // An answer is thrown away only when a tool call was seen. Claude Code sometimes takes two rounds
  // for one answer without any tool: the model was offered none (checked above on every call) and
  // called none, so the answer is its own and it is read. Until 2026-12-10 such an answer was
  // thrown away as well and the model was told it had used a tool, which was false (LOG.md,
  // section 25). The audit line still says how many rounds an answer took.
  const violation = toolsUsed.length ? `tool use (${toolsUsed.join(', ')})` : '';
  const rounds = result.num_turns || 1;
  if (result.stop_reason === 'refusal') return { text: '', usage, note: 'refusal', violation, rounds };
  return { text: String(result.result || ''), usage, note: result.stop_reason === 'max_tokens' ? 'max_tokens' : '', violation, rounds };
}

// --- Codex -----------------------------------------------------------------------------------------

// Every feature that gives the model something to act with. What Codex still declares after
// this (a code runner and helper calls) has nothing behind it and fails closed.
const CODEX_OFF = [
  'shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'browser_use', 'browser_use_external',
  'computer_use', 'image_generation', 'multi_agent', 'sleep_tool', 'tool_suggest', 'hooks', 'in_app_browser',
  'goals', 'code_mode_host', 'incremental_tools', 'incremental_tools_legacy', 'memories', 'workspace_dependencies',
];
const CODEX_PLAIN_ITEMS = new Set(['agent_message', 'reasoning', 'error']);

async function codexAttempt(spec, prompt, context = {}) {
  const instructions = stageFile('instructions.md', `${WRAPPER}\n`);
  const inside = '/tmp/fb/instructions.md';
  const argv = [
    spec.bin || 'codex', 'exec',
    '-m', spec.model,
    '-c', `model_reasoning_effort=${JSON.stringify(spec.effort || 'medium')}`,
    '-c', 'web_search="disabled"',
    '-c', 'mcp_servers={}',
    '-c', 'approval_policy="never"',
    '-c', `model_instructions_file=${JSON.stringify(inside)}`,
    '--ignore-user-config',
    ...CODEX_OFF.flatMap((feature) => ['--disable', feature]),
    '--sandbox', 'read-only',
    '--skip-git-repo-check', '--ephemeral', '--ignore-rules', '--json',
    '-C', ROOM, '-',
  ];
  const jail = spec.jail === false ? null : {
    mode: 'mask',
    hide: commonHidden([path.join(HOME, '.claude')]),
    roBinds: [[instructions, inside]],
  };
  if (!jail) argv[argv.indexOf(`model_instructions_file=${JSON.stringify(inside)}`)] = `model_instructions_file=${JSON.stringify(instructions)}`;
  if (!jail) argv[argv.indexOf(ROOM)] = STATE;
  const run = await runJailed(argv, jail, { input: userText(prompt), timeoutMs: clockMs(spec, context), env: cleanEnv() });
  trace(spec, run);
  if (run.failedToStart) return { problem: { kind: 'fatal', message: `could not start Codex: ${tail(run.err)}` } };
  if (run.timedOut) return late(context);

  let text = '';
  let used = null;
  let failure = '';
  const toolsUsed = [];
  for (const event of jsonLines(run.out)) {
    const item = event.item || null;
    if (event.type === 'item.completed' && item) {
      if (item.type === 'agent_message') text = item.text || '';
      else if (!CODEX_PLAIN_ITEMS.has(item.type)) toolsUsed.push(item.tool || item.type);
    } else if (event.type === 'item.started' && item && !CODEX_PLAIN_ITEMS.has(item.type)) {
      toolsUsed.push(item.tool || item.type);
    } else if (event.type === 'turn.completed') used = event.usage || {};
    else if (event.type === 'turn.failed') failure = (event.error && event.error.message) || 'turn failed';
    else if (event.type === 'error') failure = failure || event.message || 'error';
  }
  if (!used) {
    const message = failure || tail(run.err) || 'Codex gave no answer';
    return { problem: { kind: classify(message), message: `Codex: ${tail(message)}` } };
  }
  const usage = {
    in: used.input_tokens || 0,
    out: used.output_tokens || 0,
    cached: used.cached_input_tokens || 0,
    think: used.reasoning_output_tokens || 0,
    costUsd: 0,
  };
  const names = [...new Set(toolsUsed)];
  return { text, usage, note: '', violation: names.length ? `tool use (${names.join(', ')})` : '' };
}

// --- Antigravity -----------------------------------------------------------------------------------

function agySetup(spec) {
  const bin = spec.bin || path.join(HOME, '.local', 'bin', 'agy');
  const store = path.join(HOME, '.gemini', 'antigravity-cli');
  const settings = stageFile('agy-settings.json', `${JSON.stringify({ permissions: { allow: [], deny: ['command(*)'] }, trustedWorkspaces: [] })}\n`);
  const argv = [bin, '--model', spec.model, '--disable-slash-commands', '--output-format', 'stream-json'];
  if (spec.effort) argv.push('--effort', spec.effort);
  // Antigravity keeps its file, shell and web tools whatever it is told, so it only ever runs in
  // the strict sandbox: no home folder, no other program's files, and an empty conversation store.
  const jail = spec.jail === false && spec.bin ? null : {
    mode: 'strict',
    dirs: [store],
    roBinds: [
      [bin, bin],
      [path.join(store, 'installation_id')],
      [path.join(store, 'bin')],
      [path.join(store, 'builtin')],
      [settings, path.join(store, 'settings.json')],
      [path.join(HOME, '.config', 'antigravity')],
    ],
    // The sign-in token is the one file it may write, so a refreshed token is kept.
    binds: [[path.join(store, 'antigravity-oauth-token')]],
  };
  return { argv, jail };
}

function agyAnswer(result, toolsUsed) {
  if (result.status && result.status !== 'SUCCESS') {
    const message = `${result.status} ${result.error || result.response || ''}`;
    return { problem: { kind: classify(message), message: `Antigravity: ${tail(message)}` } };
  }
  const used = result.usage || {};
  const usage = {
    in: (used.input_tokens || 0) + (used.cache_read_tokens || 0),
    out: used.output_tokens || 0,
    cached: used.cache_read_tokens || 0,
    think: used.thinking_tokens || 0,
    costUsd: 0,
  };
  const names = [...new Set(toolsUsed)];
  return { text: String(result.response || ''), usage, note: '', violation: names.length ? `tool use (${names.join(', ')})` : '' };
}

// One Antigravity conversation that stays open for a whole game, for one seat. Its process lives
// in the strict sandbox from the first move to the last, so its conversation exists nowhere else.
// Keeping the conversation open is what lets the provider cache the program's long instructions:
// a new conversation for every move pays for all of them again each time.
class AgyConversation {
  constructor(spec) {
    const { argv, jail } = agySetup(spec);
    this.spec = spec;
    this.dead = false;
    this.turns = 0;
    this.pending = null;
    this.buffer = '';
    this.errors = '';
    this.raw = '';
    const handle = spawnJailed([...argv, '--input-format', 'stream-json'], jail, { env: cleanEnv() });
    this.handle = handle;
    handle.child.stdout.on('data', (chunk) => this.read(String(chunk)));
    handle.child.stderr.on('data', (chunk) => { if (this.errors.length < 20_000) this.errors += chunk; });
    const gone = () => {
      this.dead = true;
      this.settle({ died: true });
    };
    handle.child.on('close', gone);
    handle.child.on('error', gone);
  }

  read(text) {
    if (process.env.FOGGY_TRACE_DIR) this.raw += text;
    this.buffer += text;
    let end = this.buffer.indexOf('\n');
    while (end >= 0) {
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      end = this.buffer.indexOf('\n');
      if (!line.startsWith('{')) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (!this.pending) continue;
      if (event.event === 'step_update' && event.step_update && event.step_update.step_type === 'tool') {
        this.pending.toolsUsed.push(event.step_update.tool_name || 'tool');
      } else if (event.event === 'result') this.settle({ result: event.result });
    }
  }

  settle(outcome) {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.resolve({ ...outcome, toolsUsed: pending.toolsUsed });
  }

  ask(text, timeoutMs) {
    return new Promise((resolve) => {
      if (this.dead) {
        resolve({ died: true, toolsUsed: [] });
        return;
      }
      const timer = setTimeout(() => {
        // A turn that runs over the clock cannot be cancelled from outside: the conversation is
        // given up, and the next move starts a new one.
        this.close();
        this.settle({ timedOut: true });
      }, timeoutMs);
      this.pending = { resolve, toolsUsed: [], timer };
      this.turns += 1;
      this.handle.child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: text } })}\n`);
    });
  }

  close() {
    this.dead = true;
    this.handle.kill();
  }
}

// The story lines of a prompt, without the heading that introduces them.
function storyOf(prompt) {
  if (prompt.stable.length === 1 && /about to start/.test(prompt.stable[0])) return [];
  return prompt.stable.slice(1);
}

async function agyAttempt(spec, prompt, context = {}) {
  // "conversation": true keeps one conversation open per seat for the whole game. It is off by
  // default: Antigravity keeps the model's earlier thinking in the conversation, so the context
  // grows by thousands of tokens a move (measured, see LOG.md), which over a full game costs more
  // than the cache saves and gives the model a memory the other players do not have.
  const seat = spec.conversation === true ? context.session : null;
  if (seat) return agyTurn(spec, prompt, context, seat);

  const { argv, jail } = agySetup(spec);
  argv.push(`-p=${WRAPPER}\n\n${userText(prompt)}`);
  const run = await runJailed(argv, jail, { timeoutMs: clockMs(spec, context), env: cleanEnv() });
  trace(spec, run);
  if (run.failedToStart) return { problem: { kind: 'fatal', message: `could not start Antigravity: ${tail(run.err)}` } };
  if (run.timedOut) return late(context);

  let result = null;
  const toolsUsed = [];
  for (const event of jsonLines(run.out)) {
    if (event.event === 'step_update' && event.step_update && event.step_update.step_type === 'tool') {
      toolsUsed.push(event.step_update.tool_name || 'tool');
    } else if (event.event === 'result') result = event.result;
  }
  quotaState.agy.at = Math.min(quotaState.agy.at, Date.now() - 60_000);
  if (!result) {
    const message = tail(run.err || run.out) || 'Antigravity gave no answer';
    return { problem: { kind: classify(message), message: `Antigravity: ${message}` } };
  }
  return agyAnswer(result, toolsUsed);
}

// One move inside the seat's open conversation. The first message carries the whole prompt, as
// for every other model. Later messages carry only what is new: the plies finished since, and the
// position now. The rules and the earlier plies are already in the conversation.
async function agyTurn(spec, prompt, context, seat) {
  if (seat.agy && seat.agy.dead) seat.agy = null;
  const story = storyOf(prompt);
  let text;
  if (!seat.agy) {
    try {
      seat.agy = new AgyConversation(spec);
    } catch (failure) {
      return { problem: { kind: 'fatal', message: `could not start Antigravity: ${failure.message}` } };
    }
    seat.close = () => seat.agy && seat.agy.close();
    text = `${WRAPPER}\n\n${userText(prompt)}`;
  } else {
    const fresh = story.slice(seat.told || 0);
    text = `${fresh.length ? `Since your last answer, the umpire has told you:\n${fresh.join('\n')}\n\n` : ''}${prompt.volatile}\n`;
  }
  const conversation = seat.agy;
  const outcome = await conversation.ask(text, clockMs(spec, context));
  quotaState.agy.at = Math.min(quotaState.agy.at, Date.now() - 60_000);
  if (process.env.FOGGY_TRACE_DIR) {
    trace(spec, { out: conversation.raw, err: conversation.errors });
    conversation.raw = '';
  }
  if (outcome.timedOut) {
    seat.agy = null;
    return late(context);
  }
  if (outcome.died || !outcome.result) {
    seat.agy = null;
    const message = tail(conversation.errors) || 'Antigravity stopped';
    // The conversation is gone; the retry starts a new one with the whole prompt.
    return { problem: { kind: classify(message), message: `Antigravity: ${message}` } };
  }
  const answer = agyAnswer(outcome.result, outcome.toolsUsed);
  if (answer.problem) {
    conversation.close();
    seat.agy = null;
    return answer;
  }
  seat.told = story.length;
  return answer;
}

// --- OpenCode --------------------------------------------------------------------------------------

// OpenCode answers through its background service, so there is no process of ours to sandbox.
// The model is seated as an agent with every permission denied, which leaves it no tool at all,
// and the event stream is checked for tool events like on the other routes.
function opencodeRoom() {
  const room = path.join(STATE, 'opencode-room');
  const file = path.join(room, 'opencode.json');
  const config = {
    $schema: 'https://opencode.ai/config.json',
    agent: {
      foggy: {
        description: 'Plays a board game in plain text',
        mode: 'primary',
        prompt: WRAPPER,
        permission: { '*': 'deny' },
      },
    },
  };
  const text = `${JSON.stringify(config, null, 2)}\n`;
  if (!existsSync(file)) {
    mkdirSync(room, { recursive: true });
    writeFileSync(file, text);
  }
  return room;
}

async function opencodeAttempt(spec, prompt, context = {}) {
  const bin = spec.bin || path.join(HOME, '.opencode', 'bin', 'opencode');
  const model = spec.effort ? `${spec.model}#${spec.effort}` : spec.model;
  const room = opencodeRoom();
  const run = await runProcess(bin, ['run', '--agent', 'foggy', '-m', model, '--format', 'json', '--archived', userText(prompt)], {
    timeoutMs: clockMs(spec, context),
    env: cleanEnv(),
    cwd: room,
  });
  trace(spec, run);
  if (run.failedToStart) return { problem: { kind: 'fatal', message: `could not start OpenCode: ${tail(run.err)}` } };

  let text = '';
  let failure = '';
  let session = '';
  let steps = 0;
  let waits = 0;
  const usage = { in: 0, out: 0, cached: 0, think: 0, costUsd: 0 };
  const toolsUsed = [];
  for (const event of jsonLines(run.out)) {
    session = session || event.sessionID || '';
    const part = event.part || {};
    if (event.type === 'text') text += part.text || '';
    // OpenCode does not hand a refusal of the service (too many calls at once, say) back as an
    // error: it waits and asks again inside the same call, while the answer clock runs.
    else if (event.type === 'retry') waits += 1;
    else if (event.type === 'step_finish') {
      steps += 1;
      const tokens = part.tokens || {};
      const cache = tokens.cache || {};
      usage.in += (tokens.input || 0) + (cache.read || 0) + (cache.write || 0);
      usage.out += (tokens.output || 0) + (tokens.reasoning || 0);
      usage.cached += cache.read || 0;
      usage.think += tokens.reasoning || 0;
      usage.costUsd += part.cost || 0;
    } else if (event.type === 'error') failure = (event.error && (event.error.message || event.error.type)) || 'error';
    else if (/tool/i.test(event.type || '') || /tool/i.test(part.type || '')) toolsUsed.push(part.tool || part.type || event.type);
  }
  // The conversation is of no use to anyone afterwards: take it out of the owner's history.
  if (session) runProcess(bin, ['session', 'delete', session], { timeoutMs: 60_000, env: cleanEnv(), cwd: room });
  if (run.timedOut) return { ...late(context), waits };
  if (failure || !steps) {
    const message = failure || tail(run.err || run.out) || 'OpenCode gave no answer';
    return { problem: { kind: classify(message), message: `OpenCode: ${tail(message)}` } };
  }
  const names = [...new Set(toolsUsed)];
  return { text, usage, note: '', waits, violation: names.length ? `tool use (${names.join(', ')})` : steps > 1 ? `more than one round (${steps} steps), no tool call seen` : '' };
}

// --- pi ------------------------------------------------------------------------------------------
//
// pi is called once per answer, with every tool, extension, skill, prompt template, context file
// and MCP server switched off and no session saved, inside the sandbox that hides the benchmark
// and the other programs' stores (pi's own saved sessions too). Its sign-ins stay where they are:
// pi renews a sign-in token itself and has to be able to write it back.

async function piAttempt(spec, prompt, context = {}) {
  const [provider, ...rest] = String(spec.model || '').split('/');
  const model = rest.join('/');
  if (!provider || !model) return { problem: { kind: 'fatal', message: `pi: write the model as "provider/model", as "pi --list-models" shows it (got "${spec.model}")` } };
  const argv = [
    spec.bin || path.join(HOME, '.local', 'bin', 'pi'), '-p',
    '--mode', 'json',
    '--no-session', '--no-tools', '--no-mcp', '--no-extensions', '--no-skills', '--no-prompt-templates',
    '--no-context-files', '--no-approve', '--no-themes', '--offline',
    '--provider', provider, '--model', model,
    '--system-prompt', WRAPPER,
  ];
  if (spec.effort) argv.push('--thinking', spec.effort);
  const jail = spec.jail === false ? null : {
    mode: 'mask',
    hide: commonHidden([path.join(HOME, '.codex'), path.join(HOME, '.claude'), path.join(HOME, '.pi', 'agent', 'sessions')]),
  };
  const run = await runJailed(argv, jail, { input: userText(prompt), timeoutMs: clockMs(spec, context), env: cleanEnv() });
  trace(spec, run);
  if (run.failedToStart) return { problem: { kind: 'fatal', message: `could not start pi: ${tail(run.err)}` } };
  if (run.timedOut) return late(context);

  // One answer is one turn of the agent with one assistant message. Anything that looks like a
  // tool (an event, a block in a message, a result handed back) means the answer is not read.
  let answer = null;
  let rounds = 0;
  const toolsUsed = [];
  for (const event of jsonLines(run.out)) {
    if (/tool/i.test(event.type || '')) toolsUsed.push(event.toolName || event.type);
    if (event.type !== 'turn_end' || !event.message) continue;
    rounds += 1;
    answer = event.message;
    if (Array.isArray(event.toolResults) && event.toolResults.length) toolsUsed.push('tool result');
    for (const block of Array.isArray(answer.content) ? answer.content : []) {
      if (block && /tool/i.test(block.type || '')) toolsUsed.push(block.name || block.type);
    }
  }
  if (!answer) return { problem: { kind: classify(run.err + run.out), message: `pi gave no answer: ${tail(run.err || run.out)}` } };
  if (answer.stopReason === 'error' || answer.errorMessage) {
    const message = String(answer.errorMessage || 'error');
    return { problem: { kind: classify(message), message: `pi: ${tail(message)}` } };
  }
  // The model that answered has to be the one that was asked for.
  if (answer.model && answer.model !== model) return { problem: { kind: 'fatal', message: `pi answered with ${answer.model}, not ${model}` } };
  const used = answer.usage || {};
  const usage = {
    in: (used.input || 0) + (used.cacheRead || 0) + (used.cacheWrite || 0),
    out: used.output || 0,
    cached: used.cacheRead || 0,
    think: used.reasoning || 0,
    costUsd: (used.cost && used.cost.total) || 0,
  };
  const text = (Array.isArray(answer.content) ? answer.content : []).filter((block) => block && block.type === 'text').map((block) => block.text || '').join('');
  const names = [...new Set(toolsUsed)];
  return {
    text,
    usage,
    note: answer.stopReason === 'length' ? 'max_tokens' : '',
    violation: names.length ? `tool use (${names.join(', ')})` : '',
    rounds,
  };
}

// --- Shared: retries, limits ---------------------------------------------------------------------

const ROUTES = { 'claude-cli': claudeAttempt, codex: codexAttempt, agy: agyAttempt, opencode: opencodeAttempt, pi: piAttempt };
export const CLI_PROVIDERS = Object.keys(ROUTES);

export class QuotaStop extends Error {
  constructor(message, resetAt = 0) {
    super(message);
    this.quota = true;
    this.resetAt = resetAt;
  }
}

export async function callCli(spec, prompt, hooks = {}, context = {}) {
  const attempt = hooks.attempt || ROUTES[spec.provider];
  const pause = hooks.sleep || sleep;
  const began = Date.now();
  const limitWaitMs = (spec.limitWaitMinutes ?? 360) * 60_000;
  let transient = 0;
  for (;;) {
    const stop = hooks.gate ? await hooks.gate(spec) : await gate(spec, context);
    if (stop) throw new QuotaStop(`${spec.name}: ${stop}`);
    const asked = Date.now();
    const result = await attempt(spec, prompt, context);
    audit(spec, asked, result);
    if (!result.problem) return result;
    const { kind, message } = result.problem;
    let { resetAt } = result.problem;
    if (kind === 'fatal') throw new Error(`${spec.name}: ${message}`);
    if (kind === 'declined') {
      // Counted like a declined request on the API routes: an unusable answer, no second asking
      // of the same request.
      log(`${spec.name}: request declined by the service (${message}); counted as an unusable answer`);
      return { text: '', usage: { in: 0, out: 0, cached: 0, think: 0, costUsd: 0 }, note: 'refusal', violation: '' };
    }
    if (kind === 'limit') {
      if (!resetAt) resetAt = await (hooks.readReset || resetFromReading)(spec).catch(() => 0);
      if (Date.now() - began > limitWaitMs) throw new QuotaStop(`${spec.name}: still limited after ${Math.round(limitWaitMs / 60_000)} min (${message})`);
      // A limit that resets after the longest wait (a weekly allowance used up, say) is not
      // waited for at all: the game stops now and is carried on in a later run.
      if (resetAt && resetAt - Date.now() > limitWaitMs) throw new QuotaStop(`${spec.name}: limited until ${new Date(resetAt).toISOString().slice(0, 16).replace('T', ' ')} UTC (${message})`, resetAt);
      const wait = Math.min(3_600_000, Math.max(60_000, resetAt ? resetAt - Date.now() + 60_000 : 600_000));
      log(`${spec.name}: limited (${message}); trying again in ${Math.round(wait / 60_000)} min`);
      // The game sleeps here. The scheduler is told, so the opponent is free for other games
      // meanwhile and the limited player is given no new one.
      if (context.onLimit) context.onLimit(message);
      try {
        await pause(wait);
      } finally {
        if (context.onResume) context.onResume();
      }
      continue;
    }
    transient += 1;
    if (transient > (spec.maxRetries ?? 5)) throw new Error(`${spec.name}: ${message}`);
    log(`${spec.name}: ${message}; retry ${transient}`);
    await pause(Math.min(120_000, 4000 * 2 ** (transient - 1)));
  }
}

// One harmless call per route, used by `run.mjs check`: confirms the sign-in works, that the
// model is the one asked for, and that the tool audit sees nothing.
export async function probe(spec) {
  const prompt = {
    system: 'This is a connection test, not a game.',
    stable: ['A knight stands on g1 on an otherwise empty chessboard.'],
    volatile: 'Name one square it can move to. Finish with a line of the form MOVE: g1f3',
  };
  const began = Date.now();
  const result = await callCli({ ...spec, maxRetries: 0, limitWaitMinutes: 0 }, prompt);
  return { ...result, ms: Date.now() - began };
}
