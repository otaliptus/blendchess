// One player in one game: the provider's own harness (Claude Code, Codex, Antigravity, pi) in a container, with its
// normal instructions and no tools, and one session that lasts from the first move to the last.
//
// A seat is a folder on this machine with the player's home and workspace; the container is started for each
// message and sees nothing else. Its network has no way out but the relay to the models' services (relay.conf).
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const IMAGE = 'foggybench:2';
const HOST = os.homedir();
const readJson = (file) => JSON.parse(readFileSync(path.join(HOST, file), 'utf8'));
const lines = (text) => text.split('\n').flatMap((line) => {
  try {
    return line.startsWith('{') ? [JSON.parse(line)] : [];
  } catch {
    return [];
  }
});

function put(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
}

// Sign-ins: a container gets the access token of the moment and nothing that could renew it, so a player can never
// log the owner out. The owner's own programs keep the tokens on this machine fresh.
const CODEX_TOOLS = ['shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation', 'multi_agent',
  'sleep_tool', 'tool_suggest', 'hooks', 'in_app_browser', 'goals', 'code_mode_host', 'incremental_tools', 'incremental_tools_legacy', 'memories', 'workspace_dependencies'];

// Codex waits 300 seconds for a service that says nothing and then quietly asks again. Its session shows that as a
// count of tokens, in the middle of an answer, that has not grown.
export function codexResent(home) {
  let before = 0;
  let resent = false;
  for (const file of globSync(path.join(home, '.codex/sessions/**/*.jsonl'))) {
    for (const { payload } of lines(readFileSync(file, 'utf8'))) {
      if (!payload) continue;
      if (payload.type === 'task_started') resent = false;
      if (payload.type !== 'token_count' || !payload.info) continue;
      const now = payload.info.total_token_usage.output_tokens;
      if (now === before) resent = true;
      before = now;
    }
  }
  return resent;
}

// Antigravity takes every message after the first for a restart and tells the player that its "subagents and
// background tasks have been stopped". It leaves that notice in this folder of the session: one that is empty and
// cannot be written to keeps it out.
export function noNotices(home, session) {
  const dir = path.join(home, '.gemini/antigravity-cli/brain', session, '.system_generated/messages');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o555);
}

// No player has tools: each harness is told so in its own way, on every message.
const HARNESS = {
  claude: {
    service: 'api.anthropic.com',
    signIn() {
      return { env: { CLAUDE_CODE_OAUTH_TOKEN: readJson('.claude/.credentials.json').claudeAiOauth.accessToken, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } };
    },
    command: (p, session, fresh) => ['claude', '-p', '--model', p.model, '--effort', p.effort, '--tools', '', '--disable-slash-commands', '--strict-mcp-config',
      '--output-format', 'stream-json', '--verbose', ...(fresh ? ['--session-id', session] : ['--resume', session])],
    read(events) {
      const result = events.findLast((e) => e.type === 'result');
      const init = events.find((e) => e.type === 'system' && e.subtype === 'init') || {};
      const u = (result && result.usage) || {};
      return {
        text: result && !result.is_error ? result.result : '',
        failed: !result ? (events.length && events.at(-1).subtype === 'api_retry' ? `no way through to the service (try ${events.at(-1).attempt})` : 'no result') : result.is_error ? String(result.result || result.subtype) : '',
        session: init.session_id, model: init.model, connectors: (init.mcp_servers || []).map((s) => s.name),
        tools: events.flatMap((e) => (e.type === 'assistant' ? e.message.content : [])).filter((c) => c.type === 'tool_use').map((c) => c.name),
        tokens: { in: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), cached: u.cache_read_input_tokens || 0, out: u.output_tokens || 0 },
      };
    },
  },
  codex: {
    service: 'chatgpt.com',
    resent: codexResent,
    signIn(home) {
      const { auth_mode, tokens } = readJson('.codex/auth.json');
      const file = path.join(home, '.codex/auth.json');
      put(file, { auth_mode, OPENAI_API_KEY: null, tokens: { id_token: tokens.id_token, access_token: tokens.access_token, refresh_token: '', account_id: tokens.account_id }, last_refresh: new Date().toISOString() });
      return { files: [file] };
    },
    command: (p, session, fresh) => ['codex', 'exec', ...(fresh ? [] : ['resume']), '-m', p.model, '--effort', p.effort,
      ...CODEX_TOOLS.flatMap((name) => ['--disable', name]), '-c', 'web_search="disabled"', '-c', 'agents.enabled=false', '-c', 'model_catalog_json="/etc/codex-models.json"',
      '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check', '--json', ...(fresh ? [] : [session]), '-'],
    read(events) {
      const done = events.findLast((e) => e.type === 'turn.completed');
      const failure = events.findLast((e) => e.type === 'turn.failed' || e.type === 'error');
      const items = events.filter((e) => e.type === 'item.completed').map((e) => e.item);
      return {
        text: done ? (items.findLast((i) => i.type === 'agent_message') || {}).text || '' : '',
        failed: done ? '' : failure ? failure.message || (failure.error && failure.error.message) || 'failed' : 'no result',
        session: (events.find((e) => e.type === 'thread.started') || {}).thread_id,
        tools: items.filter((i) => !['agent_message', 'reasoning', 'error'].includes(i.type)).map((i) => i.type),
        // Codex and Antigravity count from the start of the session, the other two per message.
        total: done && { in: done.usage.input_tokens, cached: done.usage.cached_input_tokens, out: done.usage.output_tokens },
      };
    },
  },
  agy: {
    service: 'daily-cloudcode-pa.googleapis.com',
    signIn(home, p, session) {
      if (session) noNotices(home, session);
      const own = readJson('.gemini/antigravity-cli/antigravity-oauth-token');
      const file = path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token');
      put(file, { ...own, token: { ...own.token, refresh_token: '' } });
      // Antigravity takes its tools from the agent it runs. This one has none, and Antigravity's own instructions.
      const agent = path.join(home, '.gemini/config/agents/player.md');
      mkdirSync(path.dirname(agent), { recursive: true });
      writeFileSync(agent, '---\nname: player\ndescription: Plays a board game.\ntools: []\nmainAgent: true\nsubagent: false\n---\n');
      return { files: [file] };
    },
    command: (p, session, fresh, text) => ['agy', '--agent', 'player', '--model', p.model, '--effort', p.effort, '--no-server',
      '--output-format', 'stream-json', ...(fresh ? [] : ['--conversation', session]), `-p=${text}`],
    read(events) {
      const { result } = events.findLast((e) => e.event === 'result') || {};
      const u = (result && result.usage) || {};
      const good = result && result.status === 'SUCCESS';
      return {
        model: (events.find((e) => e.event === 'init') || { init: {} }).init.model,
        text: good ? result.response : '', failed: good ? '' : result ? `${result.status} ${result.error || ''}` : 'no result',
        session: result && (result.conversation_id || result.conversationId),
        tools: events.filter((e) => e.event === 'step_update' && e.step_update.step_type === 'tool').map((e) => e.step_update.tool_name),
        total: { in: (u.input_tokens || 0) + (u.cache_read_tokens || 0), cached: u.cache_read_tokens || 0, out: u.output_tokens || 0 },
      };
    },
  },
  pi: {
    service: 'opencode.ai',
    signIn(home, p) {
      const provider = p.model.split('/')[0];
      const file = path.join(home, '.pi/agent/auth.json');
      put(file, { [provider]: readJson('.pi/agent/auth.json')[provider] });
      // pi's list of models, without which it takes a similar name for the one asked for.
      put(path.join(home, '.pi/agent/models-store.json'), readJson('.pi/agent/models-store.json'));
      return { files: [file] };
    },
    command: (p, session) => ['pi', '--mode', 'json', '--model', p.model, '--thinking', p.effort, '--session-id', session, '--no-tools', '--no-mcp', '--no-extensions', '--no-skills'],
    read(events) {
      const said = events.filter((e) => e.type === 'message_end' && e.message.role === 'assistant').map((e) => e.message);
      const last = said.at(-1);
      const failed = !last || !events.some((e) => e.type === 'agent_end') ? 'no result' : last.stopReason === 'error' ? last.errorMessage || 'error' : '';
      return {
        text: failed ? '' : last.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), failed,
        session: (events.find((e) => e.type === 'session') || {}).id, model: last && last.model,
        tools: said.flatMap((m) => m.content).filter((c) => c.type === 'toolCall').map((c) => c.name),
        tokens: { in: said.reduce((n, m) => n + m.usage.input + m.usage.cacheRead + m.usage.cacheWrite, 0), cached: said.reduce((n, m) => n + m.usage.cacheRead, 0), out: said.reduce((n, m) => n + m.usage.output, 0) },
      };
    },
  },
};

// When a token is about to run out, the owner's own program is used once, which renews it. Antigravity takes a token
// for expired five minutes before its end, and renews it only then: so from eight minutes on this waits for the new
// one, before the message goes out and off the player's clock.
const EARLY = 8 * 60_000;
const RENEW = {
  claude: [() => readJson('.claude/.credentials.json').claudeAiOauth.expiresAt, 'claude', ['-p', '--model', 'claude-haiku-5-5', '--no-session-persistence', 'Reply only: OK']],
  codex: [() => JSON.parse(Buffer.from(readJson('.codex/auth.json').tokens.access_token.split('.')[1], 'base64url')).exp * 1000, 'codex', ['exec', '--ephemeral', '--skip-git-repo-check', '-m', 'gpt-6.2-sol', 'Reply only: OK']],
  agy: [() => Date.parse(readJson('.gemini/antigravity-cli/antigravity-oauth-token').token.expiry), 'agy', ['models']],
};
const renewing = {};
async function renew(kind) {
  const [ends, program, args] = RENEW[kind];
  const left = () => ends() - Date.now();
  for (let afterEnd = 0; left() < EARLY;) {
    if (left() < 0 && ++afterEnd > 4) return false;
    await new Promise((resolve) => {
      spawn(program, args, { cwd: os.tmpdir(), stdio: 'ignore', timeout: 120_000 }).on('close', resolve).on('error', resolve);
    });
    if (left() < EARLY) await new Promise((resolve) => { setTimeout(resolve, 20_000); });
  }
  return true;
}
const signedIn = (kind) => (RENEW[kind] ? renewing[kind] ||= renew(kind).finally(() => { renewing[kind] = null; }) : true);

// Ends these seats' containers, if there are any.
export const stop = (names) => names.length && spawnSync('docker', ['rm', '-f', ...names], { stdio: 'ignore' });

// Sends one message into the seat's session and returns the reply. "late": no reply within the time.
export async function ask(player, seat, session, text, { seconds, name = `foggybench-${randomUUID().slice(0, 8)}` } = {}) {
  const harness = HARNESS[player.harness];
  const home = path.join(seat, 'home');
  const work = path.join(seat, 'workspace');
  for (const dir of [home, work]) mkdirSync(dir, { recursive: true });
  const id = session || randomUUID();
  if (!await signedIn(player.harness)) return { text: '', failed: 'the sign-in on this machine has run out and was not renewed', late: false, ms: 0 };
  const { env = {}, files = [] } = harness.signIn(home, player, session);
  const argv = ['run', '--rm', '-i', '--name', name, '--network', 'foggybench', '-u', `${process.getuid()}:${process.getgid()}`, '--memory', '6g', '--pids-limit', '2048',
    '-e', 'HOME=/home/player', ...Object.keys(env).flatMap((key) => ['-e', key]), '-v', `${home}:/home/player`, '-v', `${work}:/workspace`,
    IMAGE, ...harness.command(player, id, !session, text)];
  const began = Date.now();
  let out = '';
  let err = '';
  let late = false;
  let down = false;
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('docker', argv, { env: { ...process.env, ...env } });
      const clock = seconds && setTimeout(() => {
        late = true;
        stop([name]);
      }, seconds * 1000);
      const watch = setInterval(() => {
        spawn('docker', ['exec', name, 'timeout', '5', 'openssl', 's_client', '-connect', `${harness.service}:443`, '-servername', harness.service], { stdio: 'ignore' })
          .on('error', () => {})
          .on('close', (code) => { down ||= code !== 0 && !late; });
      }, 15_000);
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('error', reject);
      child.on('close', () => {
        clearTimeout(clock);
        clearInterval(watch);
        resolve();
      });
      child.stdin.on('error', () => {});
      child.stdin.end(player.harness === 'agy' ? '' : text);
    });
  } finally {
    for (const file of files) rmSync(file, { force: true });
  }
  const events = lines(out);
  const reply = harness.read(events);
  // Late is only a player that was still thinking: not one whose answer was already there while its harness had not
  // ended yet, and not one whose harness was turned away by its service or cut off from it.
  if (late && reply.failed !== 'no result') late = false;
  if (late && (down || (harness.resent && harness.resent(home)))) {
    late = false;
    reply.failed = down ? 'the connection to the service was down' : 'the service gave no response and had to be asked again';
  }
  if (reply.failed === 'no result' && !late) reply.failed = err.trim().slice(-300) || 'no result';
  return { ...reply, raw: out + (err ? `\n--- stderr\n${err}` : ''), session: reply.session || session || (player.harness === 'agy' ? undefined : id), late, ms: Date.now() - began };
}
