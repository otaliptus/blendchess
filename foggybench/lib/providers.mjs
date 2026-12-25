// How a prompt reaches a model.
//
//   anthropic   Claude models, through the official SDK (@anthropic-ai/sdk) and an API key
//   openai      any server that speaks the OpenAI chat-completions format: local llama.cpp or vLLM
//               servers and hosted models from other vendors
//   command     a command-line program that reads the prompt on stdin and prints the answer
//   claude-cli, codex, agy, opencode
//               models reached through a signed-in agent program, sandboxed and audited so the
//               model has no tools (see cli.mjs)
//
// Each returns { text, usage: { in, out, cached, think, costUsd }, note, violation }. A failure
// that survives the retries throws; the match then ends as an error and is not scored, so an
// outage is never counted as bad play.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { callCli, CLI_PROVIDERS } from './cli.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function keyFor(spec) {
  if (spec.apiKey) return spec.apiKey;
  if (spec.apiKeyEnv && process.env[spec.apiKeyEnv]) return process.env[spec.apiKeyEnv];
  if (spec.apiKeyFile) return readFileSync(spec.apiKeyFile, 'utf8').trim();
  return '';
}

// --- Claude -------------------------------------------------------------------------------------

let anthropicModule = null;
const anthropicClients = new Map();

async function anthropicClient(spec) {
  if (!anthropicModule) {
    try {
      anthropicModule = (await import('@anthropic-ai/sdk')).default;
    } catch {
      throw new Error('The anthropic provider needs the SDK: run "npm install" in foggybench/.');
    }
  }
  const key = keyFor(spec);
  const cacheKey = `${key}|${spec.baseUrl || ''}`;
  if (!anthropicClients.has(cacheKey)) {
    const options = { maxRetries: spec.maxRetries ?? 4, timeout: spec.timeoutMs ?? 600_000 };
    // Without a key here the SDK looks for ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an
    // `ant auth login` profile.
    if (key) options.apiKey = key;
    if (spec.baseUrl) options.baseURL = spec.baseUrl;
    anthropicClients.set(cacheKey, new anthropicModule(options));
  }
  return { Anthropic: anthropicModule, client: anthropicClients.get(cacheKey) };
}

async function callAnthropic(spec, prompt) {
  const { Anthropic, client } = await anthropicClient(spec);
  // The game so far is sent as one block per finished ply. It only grows at the end, so a cache
  // breakpoint on its last block lets every later turn reuse everything before it.
  const content = prompt.stable.map((text) => ({ type: 'text', text }));
  content[content.length - 1].cache_control = { type: 'ephemeral' };
  content.push({ type: 'text', text: prompt.volatile });

  const request = {
    model: spec.model,
    max_tokens: spec.maxTokens ?? 16000,
    system: [{ type: 'text', text: prompt.system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content }],
  };
  if (spec.thinking) request.thinking = { type: spec.thinking };
  if (spec.effort) request.output_config = { effort: spec.effort };

  let message;
  try {
    message = await client.messages.create(request);
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      throw new Error('Claude API: not signed in. Run "ant auth login" or set ANTHROPIC_API_KEY.');
    }
    if (error instanceof Anthropic.NotFoundError) throw new Error(`Claude API: unknown model "${spec.model}".`);
    if (error instanceof Anthropic.BadRequestError) throw new Error(`Claude API refused the request: ${error.message}`);
    if (error instanceof Anthropic.RateLimitError) throw new Error('Claude API: still rate limited after the retries.');
    if (error instanceof Anthropic.APIConnectionError) throw new Error(`Claude API: connection failed (${error.message}).`);
    if (error instanceof Anthropic.APIError) throw new Error(`Claude API error ${error.status}: ${error.message}`);
    throw error;
  }

  const usage = {
    in: (message.usage.input_tokens || 0) + (message.usage.cache_read_input_tokens || 0) + (message.usage.cache_creation_input_tokens || 0),
    out: message.usage.output_tokens || 0,
    cached: message.usage.cache_read_input_tokens || 0,
  };
  // A declined request has no move in it. It is counted as an unusable answer for that turn. No
  // fallback model is asked instead: the benchmark has to measure the model that was named.
  if (message.stop_reason === 'refusal') return { text: '', usage, note: 'refusal' };
  const text = message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  return { text, usage, note: message.stop_reason === 'max_tokens' ? 'max_tokens' : '' };
}

// --- OpenAI-compatible servers ----------------------------------------------------------------

async function callOpenAi(spec, prompt, { seed, answerSeconds = 0 }) {
  const base = String(spec.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error(`${spec.name}: the openai provider needs "baseUrl".`);
  const headers = { 'Content-Type': 'application/json' };
  const key = keyFor(spec);
  if (key) headers.Authorization = `Bearer ${key}`;
  const body = {
    model: spec.model,
    messages: [
      { role: 'system', content: prompt.system },
      { role: 'user', content: `${prompt.stable.join('\n')}\n\n${prompt.volatile}` },
    ],
    ...(spec.params || {}),
  };
  if (spec.maxTokens) body.max_tokens = spec.maxTokens;
  if (spec.temperature !== undefined) body.temperature = spec.temperature;
  if (spec.sendSeed) body.seed = bitsOf(seed);

  const attempts = (spec.maxRetries ?? 4) + 1;
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt) await sleep(Math.min(30_000, 1500 * 2 ** (attempt - 1)));
    let response;
    try {
      response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(answerSeconds ? answerSeconds * 1000 : spec.timeoutMs ?? 300_000),
      });
    } catch (error) {
      // In a game with a clock, an answer that is not there in time is late, not a failure.
      if (answerSeconds && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return { text: '', usage: { in: 0, out: 0, cached: 0, think: 0 }, note: 'timeout' };
      }
      lastError = new Error(`${spec.name}: request failed (${error.message})`);
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      lastError = new Error(`${spec.name}: server answered ${response.status}`);
      continue;
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw new Error(`${spec.name}: server answered ${response.status}: ${detail}`);
    }
    const data = await response.json();
    const message = data.choices && data.choices[0] && data.choices[0].message;
    if (!message) {
      lastError = new Error(`${spec.name}: answer had no message`);
      continue;
    }
    // Some reasoning models put everything in reasoning_content and leave content empty when
    // they run out of tokens; the move may still be in there.
    const text = message.content || message.reasoning_content || '';
    const usage = data.usage || {};
    return {
      text: typeof text === 'string' ? text : JSON.stringify(text),
      usage: {
        in: usage.prompt_tokens || 0,
        out: usage.completion_tokens || 0,
        cached: (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || 0,
        think: (usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens) || 0,
      },
      note: data.choices[0].finish_reason === 'length' ? 'max_tokens' : '',
    };
  }
  throw lastError || new Error(`${spec.name}: request failed`);
}

function bitsOf(seed) {
  let hash = 0;
  for (const char of String(seed)) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return hash % 2147483647;
}

// --- A command-line program -----------------------------------------------------------------------

function callCommand(spec, prompt) {
  const [program, ...args] = spec.command || [];
  if (!program) throw new Error(`${spec.name}: the command provider needs "command": ["program", "arg", ...].`);
  const input = `${prompt.system}\n\n${prompt.stable.join('\n')}\n\n${prompt.volatile}\n`;
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${spec.name}: no answer within ${Math.round((spec.timeoutMs ?? 300_000) / 1000)} s`));
    }, spec.timeoutMs ?? 300_000);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new Error(`${spec.name}: could not start ${program} (${error.message})`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${spec.name}: ${program} exited with ${code}: ${err.slice(-300)}`));
      else resolve({ text: out, usage: { in: 0, out: 0, cached: 0 }, note: '' });
    });
    child.stdin.end(input);
  });
}

// A player may sit at more boards than its server can answer at once: a local model on one
// graphics card answers one question at a time. "callsAtOnce" makes its calls wait their turn
// here, before the game clock of the answer starts, so that waiting is not counted as thinking.
// Players that are served by the same account share one limit: give each of them the same
// "callGroup" name and the same "callsAtOnce", and their calls wait in one line. "callGapMs"
// keeps two calls of the line from starting within that many milliseconds of each other, for a
// route that opens a second, short request when a call starts.
const callQueues = new Map();
async function inTurn(spec, work) {
  const most = Number(spec.callsAtOnce) || 0;
  if (!most) return work();
  const line = spec.callGroup ? `group:${spec.callGroup}` : `player:${spec.name}`;
  let queue = callQueues.get(line);
  if (!queue) callQueues.set(line, (queue = { active: 0, waiting: [], nextStart: 0 }));
  if (queue.active >= most) await new Promise((resolve) => queue.waiting.push(resolve));
  else queue.active += 1;
  try {
    const gap = Number(spec.callGapMs) || 0;
    if (gap) {
      const now = Date.now();
      const startAt = Math.max(now, queue.nextStart);
      queue.nextStart = startAt + gap;
      if (startAt > now) await new Promise((resolve) => setTimeout(resolve, startAt - now));
    }
    return await work();
  } finally {
    const next = queue.waiting.shift();
    if (next) next();
    else queue.active -= 1;
  }
}

export async function callModel(spec, prompt, context = {}) {
  return inTurn(spec, () => dispatch(spec, prompt, context));
}

async function dispatch(spec, prompt, context = {}) {
  if (spec.provider === 'anthropic') return callAnthropic(spec, prompt);
  if (spec.provider === 'openai') return callOpenAi(spec, prompt, context);
  if (spec.provider === 'command') return callCommand(spec, prompt);
  if (CLI_PROVIDERS.includes(spec.provider)) return callCli(spec, prompt, {}, context);
  throw new Error(`${spec.name}: unknown provider "${spec.provider}" (use anthropic, openai, command, ${CLI_PROVIDERS.join(', ')}).`);
}
