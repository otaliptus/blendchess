// Runs a model's command-line client where it cannot see the game.
//
// Models reached through an agent program (Claude Code, Codex, Antigravity) are a risk for a
// hidden-information game: such a program can come with file and shell tools, and the full
// position, the opponent's prompts and every finished game are on this machine. Three layers
// keep a model from using them:
//
//   1. tools are switched off wherever the program allows it (see cli.mjs);
//   2. the program runs inside a bubblewrap sandbox built here, in which the benchmark's files,
//      the other programs' conversation stores and the runner's process are not visible at all;
//   3. every call's event stream is audited, and an answer that touched a tool is thrown away.
//
// Two kinds of sandbox:
//   mask    the normal file system with the listed folders replaced by empty ones. For programs
//           whose tools can be switched off completely.
//   strict  an empty home folder and only the system folders, plus what is bound in on purpose.
//           For programs that keep working tools.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOME = os.homedir();
export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const STATE = path.join(HOME, '.cache', 'foggybench');
// The folder a jailed program starts in. It exists only inside the sandbox and is always empty.
export const ROOM = '/tmp/room';

const SYSTEM_DIRS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32', '/etc', '/opt', '/run/systemd/resolve'];

const real = (target) => {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
};

// Folders no model process may read, whatever program it runs in.
export function commonHidden(extra = []) {
  return [
    REPO,
    STATE,
    path.join(HOME, '.cache', 'opencode', 'tmp'),
    path.join(HOME, '.claude', 'projects'),
    path.join(HOME, '.claude', 'file-history'),
    path.join(HOME, '.claude', 'shell-snapshots'),
    path.join(HOME, '.codex', 'sessions'),
    path.join(HOME, '.codex', 'archived_sessions'),
    path.join(HOME, '.codex', 'log'),
    path.join(HOME, '.gemini'),
    path.join(HOME, '.local', 'share', 'opencode'),
    path.join(HOME, '.local', 'state', 'opencode'),
    ...extra,
  ].map(real);
}

// A file the jailed program needs (instructions, settings). It is written once outside the
// sandbox and bound in read-only.
export function stageFile(name, content) {
  const dir = path.join(STATE, 'stage');
  mkdirSync(dir, { recursive: true });
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 12);
  const file = path.join(dir, `${hash}-${name}`);
  if (!existsSync(file)) writeFileSync(file, content);
  return file;
}

export function jailArgs({ mode = 'mask', hide = [], roBinds = [], binds = [], dirs = [] }) {
  const args = ['--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-uts'];
  if (mode === 'strict') {
    for (const dir of SYSTEM_DIRS) args.push('--ro-bind-try', dir, dir);
    args.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', HOME);
  } else {
    args.push('--bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp');
    for (const dir of hide) if (existsSync(dir)) args.push('--tmpfs', dir);
  }
  for (const dir of dirs) args.push('--dir', dir);
  for (const [from, to] of roBinds) if (existsSync(from)) args.push('--ro-bind', from, to || from);
  for (const [from, to] of binds) if (existsSync(from)) args.push('--bind', from, to || from);
  args.push('--dir', ROOM, '--chdir', ROOM);
  return args;
}

let bwrapChecked = null;
export function haveBwrap() {
  if (bwrapChecked === null) {
    bwrapChecked = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].some((file) => existsSync(file));
  }
  return bwrapChecked;
}

// Every child process that is still alive, so a runner that is stopped takes them with it.
const live = new Set();
function killChild(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}
export function killAllChildren() {
  for (const child of live) killChild(child);
  live.clear();
}
process.on('exit', killAllChildren);

// A program that stays open for a whole game (one conversation per seat), inside the sandbox.
// The caller talks to it over stdin and stdout and must call `kill` when the game is over.
export function spawnJailed(argv, jail, { env = null } = {}) {
  const useJail = Boolean(jail);
  if (useJail && !haveBwrap()) throw new Error('bubblewrap (bwrap) is not installed, and this route may only run inside its sandbox');
  const program = useJail ? 'bwrap' : argv[0];
  const args = useJail ? [...jailArgs(jail), ...argv] : argv.slice(1);
  const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], env: env || process.env, detached: true });
  live.add(child);
  child.on('close', () => live.delete(child));
  child.on('error', () => live.delete(child));
  child.stdin.on('error', () => {});
  return { child, kill: () => { live.delete(child); killChild(child); } };
}

// Starts a program, feeds it `input`, and gives back what it printed. Never rejects: a failure
// to start or a timeout comes back as a field, so the caller can decide what it means.
export function runProcess(program, args, { input = '', timeoutMs = 900_000, env = null, cwd = undefined } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], env: env || process.env, cwd, detached: true });
    } catch (failure) {
      resolve({ code: -1, out: '', err: String(failure.message || failure), timedOut: false, failedToStart: true });
      return;
    }
    live.add(child);
    let out = '';
    let err = '';
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      live.delete(child);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // The child leads its own process group, so this takes its helpers with it.
      killChild(child);
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { if (err.length < 200_000) err += chunk; });
    child.on('error', (failure) => finish({ code: -1, out, err: String(failure.message || failure), timedOut, failedToStart: true }));
    child.on('close', (code) => finish({ code, out, err, timedOut, failedToStart: false }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// Runs `argv` inside the sandbox described by `jail`, or directly when jail is null.
export function runJailed(argv, jail, options) {
  if (!jail) return runProcess(argv[0], argv.slice(1), options);
  if (!haveBwrap()) {
    return Promise.resolve({ code: -1, out: '', err: 'bubblewrap (bwrap) is not installed, and this route may only run inside its sandbox', timedOut: false, failedToStart: true });
  }
  return runProcess('bwrap', [...jailArgs(jail), ...argv], options);
}
