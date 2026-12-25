#!/usr/bin/env node
// Foggy Bench: language models play Blendchess (chess where you see only your own pieces).
//
//   node foggybench/run.mjs foggybench/configs/reference.json
//   node foggybench/run.mjs <config.json> [--games N] [--modes easy,hard] [--concurrency N]
//                                         [--only a,b] [--among a,b] [--max-games N]
//                                         [--out <dir>] [--redo]
//   node foggybench/run.mjs check <config.json>     one test call per model: sign-in, tool audit
//   node foggybench/run.mjs standings <run dir>     the table and the matrix as text, for a terminal
//
// --moves prints one line per turn while games are played.
//   node foggybench/run.mjs summarize <run dir>
//
// A run can be stopped and started again: finished games are kept and skipped, and a game that
// was stopped before its end (by Ctrl-C twice, a failed call, an account limit, or a move limit
// that has since been raised) is carried on from where it stood. To stop a run and let the games
// in progress finish first, create a file called STOP in its results folder: no new game is
// started and the run ends when the running ones are done. See README.md.

import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { playGame, DEFAULT_LIMITS, finishedTurns, cutShort } from './lib/match.mjs';
import { makeAgent } from './lib/agents.mjs';
import { callModel } from './lib/providers.mjs';
import { summarize, leaderboardText, standingsText } from './lib/score.mjs';
import { REFERENCE_NAMES } from './lib/constants.mjs';
import { CLI_PROVIDERS, probe, quotaAllowsStart, quotaSnapshot, setAuditLog } from './lib/cli.mjs';
import { killAllChildren } from './lib/jail.mjs';
import { replayGame, headerText } from './lib/replay.mjs';
import { systemPrompt } from './lib/prompt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESULTS = path.join(HERE, 'results');

function parseArgs(argv) {
  const options = { positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--redo') options.redo = true;
    else if (arg === '--no-bots') options.noBots = true;
    else if (arg === '--moves') options.moves = true;
    else if (arg.startsWith('--')) {
      options[arg.slice(2)] = argv[i + 1];
      i += 1;
    } else options.positional.push(arg);
  }
  return options;
}

const safeName = (text) => String(text).replace(/[^A-Za-z0-9._-]+/g, '-');

function loadConfig(file, options) {
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.name = safeName(config.name || path.basename(file, '.json'));
  config.modes = (options.modes ? options.modes.split(',') : config.modes || ['easy', 'hard'])
    .filter((mode) => mode === 'easy' || mode === 'hard');
  if (!config.modes.length) throw new Error('No rule set to play: modes must name easy, hard or both.');
  config.gamesPerPairing = Number(options.games || config.gamesPerPairing || 2);
  config.referenceGames = Number(config.referenceGames || config.gamesPerPairing);
  config.limits = { ...DEFAULT_LIMITS, ...(config.limits || {}) };
  config.seed = config.seed ?? 1;
  config.schedule = config.schedule || 'ladder';
  // A player marked "disabled" stays in the file (a model waiting for a key, say) but is not seated.
  const players = (config.players || []).filter((player) => !player.disabled);
  // The three reference bots are always in the field, unless the config names its own set.
  const bots = options.noBots ? [] : (config.bots || REFERENCE_NAMES);
  for (const name of [...bots].reverse()) {
    if (!players.some((player) => player.name === name)) players.unshift({ name, bot: name });
  }
  const seen = new Set();
  for (const player of players) {
    if (!player.name) throw new Error('Every player needs a "name".');
    if (seen.has(player.name)) throw new Error(`Two players are called "${player.name}".`);
    seen.add(player.name);
    if (!player.bot && !player.provider) throw new Error(`${player.name}: give either "bot" or "provider".`);
    if (player.bot && REFERENCE_NAMES.includes(player.name) && player.bot !== player.name) {
      throw new Error(`"${player.name}" is the name of a reference bot.`);
    }
  }
  config.players = players;
  return config;
}

// ladder: every entrant meets every reference bot, and the reference bots meet each other.
// round-robin: everybody meets everybody, pairing after pairing.
// arena: everybody meets everybody, in rounds (see arenaSchedule).
function buildSchedule(config, filter = {}) {
  const wanted = (one, two) => {
    if (filter.only && !filter.only.includes(one.name) && !filter.only.includes(two.name)) return false;
    if (filter.among && !(filter.among.includes(one.name) && filter.among.includes(two.name))) return false;
    return true;
  };
  if (config.schedule === 'arena') return stagedSchedule(config).filter((game) => wanted(game.white, game.black));
  const games = [];
  const players = config.players;
  const isReference = (player) => REFERENCE_NAMES.includes(player.name);
  for (const mode of config.modes) {
    for (let a = 0; a < players.length; a += 1) {
      for (let b = a + 1; b < players.length; b += 1) {
        const one = players[a];
        const two = players[b];
        if (config.schedule !== 'round-robin' && !isReference(one) && !isReference(two)) continue;
        if (!wanted(one, two)) continue;
        // Bot against bot costs nothing, so those pairings can be played more often.
        const count = isReference(one) && isReference(two) ? config.referenceGames : config.gamesPerPairing;
        for (let n = 0; n < count; n += 1) {
          // Colours alternate, so each side of a pairing has White equally often.
          const white = n % 2 === 0 ? one : two;
          const black = n % 2 === 0 ? two : one;
          games.push({ id: `${mode}__${safeName(white.name)}__${safeName(black.name)}__${Math.floor(n / 2) + 1}`, mode, white, black });
        }
      }
    }
  }
  return games;
}

// The arena is an all-play-all tournament played in rounds, the way a chess round-robin is
// paired: in every round each player has one game, and after a full cycle of rounds everybody has
// met everybody once. A run that has to stop early (an account's allowance runs out, say) has
// then still given every player about the same number of games against a spread of opponents.
//
// gamesPerPairing is the number of cycles. The rule set alternates every two rounds, and the
// next cycle gives each pairing the other rule set with colours swapped. So:
//   1  every pairing once (half of them on easy rules, half on hard)
//   2  every pairing once on each rule set, once with each colour
//   4  every pairing with both colours on both rule sets
// With one rule set, 2 cycles give every pairing one game with each colour.
export function arenaSchedule(config) {
  const seats = [...config.players];
  if (seats.length % 2) seats.push(null);
  const n = seats.length;
  const modes = config.modes;
  const games = [];
  const count = new Map();
  for (let cycle = 0; cycle < config.gamesPerPairing; cycle += 1) {
    // With one rule set the colours swap every cycle. With two, a pairing gets the other rule set
    // in the next cycle with colours swapped, and both again the other way round after that.
    const swapCycle = modes.length === 1
      ? cycle % 2 === 1
      : (cycle % 2 === 1) !== (Math.floor(cycle / modes.length) % 2 === 1);
    for (let round = 0; round < n - 1; round += 1) {
      // Circle method: the first seat stays, the others move round one place each round.
      const order = [seats[0]];
      for (let k = 0; k < n - 1; k += 1) order.push(seats[1 + ((k + round) % (n - 1))]);
      // The rule set changes every two rounds, so a player meets each rule set with both colours
      // inside a cycle; the next cycle gives every pairing the other rule set.
      const mode = modes[(Math.floor(round / 2) + (cycle % modes.length)) % modes.length];
      for (let i = 0; i < n / 2; i += 1) {
        const one = order[i];
        const two = order[n - 1 - i];
        if (!one || !two) continue;
        // Colours as in a chess round-robin table: the fixed seat alternates by round, and the
        // boards alternate along the row, so inside one cycle everybody has White about as
        // often as Black.
        const firstIsWhite = (i === 0 ? round % 2 === 0 : i % 2 === 1) !== swapCycle;
        const white = firstIsWhite ? one : two;
        const black = firstIsWhite ? two : one;
        const key = `${mode}__${safeName(white.name)}__${safeName(black.name)}`;
        const k = (count.get(key) || 0) + 1;
        count.set(key, k);
        games.push({ id: `${key}__${k}`, mode, white, black, cycle: cycle + 1, round: cycle * (n - 1) + round + 1 });
      }
    }
  }
  return games;
}

// A table that is finished can be widened: a player with "joined": 2 (then 3, and so on) in the
// config comes in after the players before it and meets each of them. The games of the earlier
// players keep their rounds, and a newcomer's games get rounds of their own after them: one round
// per cycle, so with two games a pairing the first round has the newcomer's first game against
// everybody and the second the same pairings with the colours swapped.
const stageOf = (player) => Math.max(1, Number(player && player.joined) || 1);

export function stagedSchedule(config) {
  const stages = [...new Set(config.players.map(stageOf))].sort((a, b) => a - b);
  if (stages.length === 1) return arenaSchedule(config);
  const games = [];
  let rounds = 0;
  for (const stage of stages) {
    const field = config.players.filter((player) => stageOf(player) <= stage);
    const all = arenaSchedule({ ...config, players: field });
    if (stage === stages[0]) {
      games.push(...all);
      rounds = all.reduce((most, game) => Math.max(most, game.round), 0);
      continue;
    }
    for (const game of all) {
      if (Math.max(stageOf(game.white), stageOf(game.black)) !== stage) continue;
      games.push({ ...game, round: rounds + game.cycle, stage });
    }
    rounds += config.gamesPerPairing;
  }
  return games;
}

// For the results page: what to print beside the number of a round that belongs to a newcomer.
function roundNotes(config) {
  const notes = {};
  if (config.schedule !== 'arena') return notes;
  for (const game of stagedSchedule(config)) {
    if (!game.stage || notes[game.round]) continue;
    const names = config.players.filter((player) => stageOf(player) === game.stage).map((player) => player.name).join(' and ');
    notes[game.round] = game.cycle > 1 ? `${names} joins, colours swapped` : `${names} joins`;
  }
  return notes;
}

// What a published summary says about a player: who it is and how it was asked to think. Server
// addresses, key files, account limits and tuning stay in the config.
function publicPlayer(player) {
  const kept = {};
  for (const key of ['name', 'kind', 'bot', 'provider', 'model', 'effort', 'thinking', 'hints', 'notes']) {
    if (player[key] !== undefined) kept[key] = player[key];
  }
  return kept;
}

// For a published copy: the model is named without the route it was reached by ("gateway/model"
// in OpenCode's way of writing it), which says something about the owner's accounts and nothing
// about the game.
function withoutRoute(player) {
  const kept = publicPlayer(player);
  if (['opencode', 'pi'].includes(kept.provider) && typeof kept.model === 'string') kept.model = kept.model.replace(/^[^/]+\//, '');
  return kept;
}

// A copy of the results that can be put on a web site while runs are still going: every run's
// summary and finished games, without the games in play, the per-call audit and anything about
// the accounts. The summary of a run that is not finished is marked as a snapshot, so the page
// does not present it as live.
function snapshotResults(from, to) {
  const index = JSON.parse(readFileSync(path.join(from, 'index.json'), 'utf8'));
  const runs = [];
  for (const run of index.runs || []) {
    const source = path.join(from, run.name);
    if (!existsSync(path.join(source, 'summary.json'))) continue;
    // The summary first, then the games: a game that ends in between is copied but not listed,
    // which does no harm; the other way round a listed game would be missing.
    const summary = JSON.parse(readFileSync(path.join(source, 'summary.json'), 'utf8'));
    const target = path.join(to, run.name);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(path.join(target, 'games'), { recursive: true });
    const listed = new Set((summary.games || []).map((game) => game.id));
    let copied = 0;
    for (const file of readdirSync(path.join(source, 'games')).filter((name) => name.endsWith('.json')).sort()) {
      if (!listed.has(file.replace(/\.json$/, ''))) continue;
      const game = JSON.parse(readFileSync(path.join(source, 'games', file), 'utf8'));
      game.white = withoutRoute(game.white);
      game.black = withoutRoute(game.black);
      writeFileSync(path.join(target, 'games', file), `${JSON.stringify(game)}\n`);
      copied += 1;
    }
    summary.players = (summary.players || []).map(withoutRoute);
    // The leaderboard rows repeat provider and model.
    for (const row of summary.leaderboard || []) {
      if (['opencode', 'pi'].includes(row.provider) && typeof row.model === 'string') row.model = row.model.replace(/^[^/]+\//, '');
    }
    if (summary.progress) {
      const unfinished = summary.progress.played < summary.progress.scheduled;
      summary.progress = { scheduled: summary.progress.scheduled, played: summary.progress.played, left: summary.progress.left, running: [], upcoming: summary.progress.upcoming || [], parked: {} };
      if (unfinished) summary.snapshot = true;
    }
    writeFileSync(path.join(target, 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`);
    runs.push({ ...run, games: copied });
    console.log(`${run.name}: ${copied} games${summary.snapshot ? ' (snapshot of a run that is not finished)' : ''}`);
  }
  mkdirSync(to, { recursive: true });
  writeFileSync(path.join(to, 'index.json'), `${JSON.stringify({ runs }, null, 1)}\n`);
}

// The results page may be reading while a run is writing: never leave a half-written file.
function writeAtomic(file, text) {
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, text);
  renameSync(temp, file);
}

function readGames(dir) {
  const folder = path.join(dir, 'games');
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((file) => file.endsWith('.json')).sort()
    .map((file) => JSON.parse(readFileSync(path.join(folder, file), 'utf8')));
}

function writeSummary(dir, config, every, progress = null) {
  // A game that stopped at a move limit lower than the one in force now is not finished: it is
  // carried on at the next start, and until then it is not in the table.
  const games = every.filter((game) => !cutShort(game, config.limits));
  const summary = summarize(games, config.players, { arena: config.schedule === 'arena' });
  const out = {
    name: config.name,
    // A name for people ("Foggy Cup 1"); the run's folder keeps the short name.
    title: config.title || '',
    updatedAt: Date.now(),
    // While a run is going: how many games it means to play and which are on the boards now.
    // Account allowances are not written here: this file is published with the results page.
    progress,
    modes: config.modes,
    gamesPerPairing: config.gamesPerPairing,
    schedule: config.schedule,
    limits: config.limits,
    // The rules exactly as a model is given them (here for the White seat), for the results page.
    rules: systemPrompt({ color: 'w', mode: config.modes[0], limits: config.limits, useNotes: true }),
    players: config.players.map(publicPlayer),
    // Rounds played by a player who joined the table later, with a few words for the page.
    roundNotes: roundNotes(config),
    ...summary,
    games: games.map((game) => ({
      id: game.id,
      mode: game.mode,
      white: game.white.name,
      black: game.black.name,
      winner: game.outcome.winner,
      reason: game.outcome.reason,
      adjudicated: game.outcome.adjudicated,
      plies: game.outcome.plies,
      points: game.outcome.points,
      material: game.outcome.material,
      round: game.round || null,
      seconds: game.startedAt && game.finishedAt ? Math.round((game.finishedAt - game.startedAt) / 1000) : null,
    })),
  };
  writeAtomic(path.join(dir, 'summary.json'), `${JSON.stringify(out, null, 1)}\n`);

  // The results page lists every run under results/.
  if (path.dirname(dir) === RESULTS) {
    const indexFile = path.join(RESULTS, 'index.json');
    const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : { runs: [] };
    const entry = { name: config.name, title: config.title || '', updatedAt: out.updatedAt, games: games.length, players: config.players.length, schedule: config.schedule };
    index.runs = [entry, ...index.runs.filter((run) => run.name !== config.name)];
    writeAtomic(indexFile, `${JSON.stringify(index, null, 1)}\n`);
  }
  return out;
}

function resultText(game) {
  const { outcome } = game;
  if (game.error) return `ERROR ${game.error}`;
  const score = `${outcome.points.w}-${outcome.points.b}`.replace(/0\.5/g, '½');
  return `${score} ${outcome.reason}${outcome.adjudicated ? ' (on material)' : ''}, ${outcome.plies} plies`;
}

// Ctrl-C once: finish the games on the boards, start no new ones. Twice: stop now.
let stopRequested = false;
let interrupts = 0;
function watchSignals() {
  process.on('SIGINT', () => {
    interrupts += 1;
    if (interrupts === 1) {
      stopRequested = true;
      console.log('\nCtrl-C: no new games will be started; the games on the boards are played to the end.');
      console.log('Press Ctrl-C again to stop right now (those games are then played again next time).');
    } else {
      killAllChildren();
      process.exit(130);
    }
  });
  process.on('SIGTERM', () => {
    killAllChildren();
    process.exit(143);
  });
}

const clockText = () => new Date().toTimeString().slice(0, 8);

// One line for the terminal when a turn is over, for people watching a run.
function turnLine(item, turn) {
  const last = turn.tries[turn.tries.length - 1] || {};
  const who = turn.color === 'w' ? item.white.name : item.black.name;
  const refused = turn.tries.filter((attempt) => attempt.outcome === 'illegal').length;
  const unusable = turn.tries.filter((attempt) => attempt.outcome === 'invalid').length;
  const what = {
    played: last.san,
    umpire: `${last.san || last.move} (played by the umpire)`,
    forfeit: last.by === 'umpire' ? 'out of attempts, turn lost' : `${last.move} illegal, turn lost`,
    resign: 'resigns',
    timeout: 'no answer in time, loses the game',
  }[last.outcome] || last.outcome || '?';
  const extra = `${refused && !(last.outcome === 'forfeit' && last.by !== 'umpire') ? `  [${refused} illegal]` : ''}${unusable ? `  [${unusable} unusable]` : ''}`;
  const board = `${item.white.name} v ${item.black.name}`;
  return `${clockText()}  ${item.mode.padEnd(4)} ${board.padEnd(40)} ${String(Math.ceil(turn.ply / 2)).padStart(2)}${turn.color === 'w' ? '. ' : '..'} ${who.padEnd(20)} ${what}${extra}`;
}

async function runAll(config, schedule, dir, options) {
  const gamesDir = path.join(dir, 'games');
  mkdirSync(gamesDir, { recursive: true });
  // Games in play are saved here after every turn, so they can be watched (the results page and
  // the replay command read them). A file goes when its game ends. What an earlier start left
  // behind is a game that was cut off: it is carried on from that file.
  const liveDir = path.join(dir, 'live');
  mkdirSync(liveDir, { recursive: true });
  const liveFile = (id) => path.join(liveDir, `${id}.json`);
  const readRecord = (file) => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  };
  // One line per call to a model behind an agent program: what the tool audit saw.
  setAuditLog(path.join(dir, 'audit.jsonl'));
  const todo = [];
  let kept = 0;
  for (const item of schedule) {
    const file = path.join(gamesDir, `${item.id}.json`);
    // The record to carry the game on from, if there is one: the game's own file when it stopped
    // at a move limit that has been raised or ended in an error, or else what was saved of it
    // while it was being played.
    let resume = null;
    if (!options.redo && existsSync(file)) {
      const old = JSON.parse(readFileSync(file, 'utf8'));
      if (!old.error && !cutShort(old, config.limits)) {
        kept += 1;
        continue;
      }
      if (finishedTurns(old).length) resume = old;
    }
    if (!resume && !options.redo) {
      const saved = readRecord(liveFile(item.id));
      if (saved && finishedTurns(saved).length) resume = saved;
    }
    todo.push({ ...item, file, resume, pliesSoFar: resume ? finishedTurns(resume).length : 0 });
  }
  // Saved games that are not carried on are of no use.
  const carried = new Set(todo.filter((item) => item.resume).map((item) => `${item.id}.json`));
  for (const name of readdirSync(liveDir)) {
    if (!carried.has(name)) rmSync(path.join(liveDir, name), { force: true });
  }
  // Two players that draw on the same account allowance (two Gemini models, say) cost that
  // allowance twice in one game. Inside a cycle such games go to the back of the queue, so a
  // short allowance is spent on games against the rest of the field first.
  const family = (player) => (player.quota && CLI_PROVIDERS.includes(player.provider) ? player.provider : '');
  const shared = (item) => (family(item.white) && family(item.white) === family(item.black) ? 1 : 0);
  // Games between two models come before games against a reference bot, so the model-against-model
  // table fills first. A bot is always free, so this is a preference, not a strict order: a model
  // whose model opponents are all busy takes a bot game in the meantime.
  const withBot = (item) => (item.white.bot || item.black.bot ? 1 : 0);
  todo.sort((a, b) => (a.stage || 1) - (b.stage || 1) || (a.cycle || 0) - (b.cycle || 0) || shared(a) - shared(b) || withBot(a) - withBot(b) || (a.round || 0) - (b.round || 0));
  const maxGames = Number(options['max-games'] || 0);
  if (maxGames && todo.length > maxGames) todo.length = maxGames;
  console.log(`${config.name}: ${schedule.length} games scheduled, ${kept} already played, ${todo.length} to play${maxGames ? ` (capped at ${maxGames} for this start)` : ''}.`);
  const carriedOn = todo.filter((item) => item.resume);
  if (carriedOn.length) {
    console.log(`${carriedOn.length} of them were stopped before their end and are carried on from where they stood:`);
    for (const item of carriedOn) console.log(`  ${item.id} from ply ${item.pliesSoFar}`);
  }

  const limit = Math.max(1, Number(options.concurrency || config.concurrency || 4));
  const busy = new Map();
  const cap = (player) => Number(player.concurrency) || (player.bot ? Infinity : 2);
  const free = (player) => (busy.get(player.name) || 0) < cap(player);
  // A parked player gets no new game: its account allowance is at the limit set for this run,
  // or its calls keep failing. Its unplayed games stay in the schedule for a later start.
  const parked = new Map();
  const failures = new Map();
  const running = new Map();
  // Games whose next call is waiting for a limit to lift. They keep their place on the board
  // but hold no seat: their players are free (the limited one only for games already running).
  const suspended = new Map();
  const stopFile = path.join(dir, 'STOP');
  let stopping = false;
  let done = 0;
  const started = Date.now();
  const models = config.players.filter((player) => !player.bot);

  const progress = () => ({
    scheduled: schedule.length,
    played: kept + done,
    left: todo.length,
    startedAt: started,
    running: [...running.values()],
    // The games that are still to come, so the page can show the whole list of fixtures.
    // "pliesSoFar": the game was stopped after that many plies and will be carried on from there.
    upcoming: todo.map((item) => ({ id: item.id, mode: item.mode, white: item.white.name, black: item.black.name, round: item.round || null, ...(item.pliesSoFar ? { pliesSoFar: item.pliesSoFar } : {}) })),
    parked: Object.fromEntries(parked),
  });
  let lastSummary = 0;
  const saveSummary = (force = false) => {
    if (!force && Date.now() - lastSummary < 20_000) return;
    lastSummary = Date.now();
    try {
      writeSummary(dir, config, readGames(dir), progress());
    } catch (failure) {
      console.error(`could not write the summary: ${failure.message}`);
    }
  };

  async function refreshParked() {
    for (const player of models) {
      const held = parked.get(player.name);
      if (held && (held.sticky || held.limited)) continue;
      const answer = await quotaAllowsStart(player).catch(() => ({ ok: true }));
      if (answer.ok) parked.delete(player.name);
      else if (!held) {
        parked.set(player.name, { why: answer.why });
        console.log(`${player.name} is parked: ${answer.why}.`);
      }
    }
  }
  // A player marked "sitOut" in the config plays no game in this run. Its games stay in the
  // schedule (and on the page as games to come) for a later run without the mark.
  for (const player of config.players) {
    if (player.sitOut) parked.set(player.name, { why: 'sits out this run (sitOut in the config)', sticky: true });
  }
  await refreshParked();

  await new Promise((resolve) => {
    let ticker = null;
    // A table that is being widened is played one newcomer at a time: a game of a later stage
    // waits until the games of the stages before it are finished. Games that cannot be played in
    // this run (a parked player) do not hold the next stage back, and neither does a game whose
    // player is waiting out an allowance limit.
    // With "stagesAtOnce" in the config every newcomer plays at once; the earlier stages' games
    // still come first in the queue.
    const stageNow = () => {
      let stage = Infinity;
      if (config.stagesAtOnce) return stage;
      for (const entry of running.values()) if (!suspended.has(entry.id)) stage = Math.min(stage, entry.stage || 1);
      for (const item of todo) {
        if (!parked.has(item.white.name) && !parked.has(item.black.name)) stage = Math.min(stage, item.stage || 1);
      }
      return stage;
    };
    const startable = (item) => free(item.white) && free(item.black)
      && !parked.has(item.white.name) && !parked.has(item.black.name);
    const pump = () => {
      for (const [name, held] of parked) {
        if (held.until && Date.now() >= held.until) {
          parked.delete(name);
          failures.delete(name);
          console.log(`${name} is back: its limit has reset.`);
        }
      }
      if (!stopping && (stopRequested || existsSync(stopFile))) {
        stopping = true;
        console.log(`${stopRequested ? 'Stopping' : 'STOP file found'}: no new games. ${running.size} still on the boards.`);
      }
      while (!stopping && running.size - suspended.size < limit) {
        const stage = stageNow();
        const index = todo.findIndex((item) => (item.stage || 1) <= stage && startable(item));
        if (index < 0) break;
        const [item] = todo.splice(index, 1);
        for (const player of [item.white, item.black]) busy.set(player.name, (busy.get(player.name) || 0) + 1);
        const seed = `${config.seed}:${item.id}`;
        const began = Date.now();
        const entry = { id: item.id, mode: item.mode, white: item.white.name, black: item.black.name, round: item.round || null, stage: item.stage || 1, startedAt: began, plies: item.pliesSoFar || 0, waiting: '', ...(item.pliesSoFar ? { pliesSoFar: item.pliesSoFar } : {}) };
        running.set(item.id, entry);
        const seats = [item.white, item.black];
        const context = (player) => ({
          seed: `${seed}:${player.name}`,
          limits: config.limits,
          onLimit: (message) => {
            if (suspended.has(item.id)) return;
            suspended.set(item.id, player.name);
            for (const seat of seats) busy.set(seat.name, busy.get(seat.name) - 1);
            entry.waiting = `${player.name} is waiting: ${String(message).slice(0, 120)}`;
            if (!parked.has(player.name)) parked.set(player.name, { why: String(message).slice(0, 160), limited: true });
            saveSummary(true);
            pump();
          },
          onResume: () => {
            if (!suspended.has(item.id)) return;
            suspended.delete(item.id);
            for (const seat of seats) busy.set(seat.name, (busy.get(seat.name) || 0) + 1);
            entry.waiting = '';
            const held = parked.get(player.name);
            if (held && held.limited && ![...suspended.values()].includes(player.name)) parked.delete(player.name);
          },
        });
        const showMoves = options.moves && !(item.white.bot && item.black.bot);
        playGame({
          id: item.id,
          mode: item.mode,
          seed,
          limits: config.limits,
          keepText: config.keepText ?? 400,
          white: makeAgent(item.white, context(item.white)),
          black: makeAgent(item.black, context(item.black)),
          resume: item.resume || null,
          // Called after every turn, and once (without a turn) when a game that is carried on has
          // been brought back to where it stood.
          onTurn: (turn, state, snapshot) => {
            entry.plies = state.log.length;
            if (showMoves && turn) console.log(turnLine(item, turn));
            if (showMoves && !turn) console.log(`${clockText()}  ${item.mode.padEnd(4)} ${`${item.white.name} v ${item.black.name}`.padEnd(40)} carried on from ply ${state.log.length}`);
            // Bot against bot is over in a second: nothing to watch.
            if (item.white.bot && item.black.bot) return;
            try {
              writeAtomic(liveFile(item.id), `${JSON.stringify(snapshot())}\n`);
              // The first saved turn makes the game watchable: tell the page at once. After
              // that the ply counts in the summary are refreshed at most every 20 seconds.
              const first = !entry.live;
              entry.live = true;
              saveSummary(first);
            } catch {
              // watching is a convenience: it must never cost a game
            }
          },
        }).catch((failure) => ({
          id: item.id, mode: item.mode, error: String(failure && failure.stack ? failure.stack : failure),
          carryOnFailed: Boolean(failure && failure.carryOn),
          white: { name: item.white.name }, black: { name: item.black.name }, outcome: { points: null, reason: 'error', plies: 0 },
        })).then((game) => {
          if (game.carryOnFailed) {
            // The record could not be played through again, so nothing was played and nothing is
            // written. A game that had stopped at the move limit keeps its record as it was; a
            // game that was cut off starts over.
            console.log(`${item.id}: ${String(game.error).split('\n')[0]}`);
            running.delete(item.id);
            if (suspended.has(item.id)) suspended.delete(item.id);
            else for (const player of seats) busy.set(player.name, busy.get(player.name) - 1);
            const finished = item.resume.outcome && item.resume.outcome.points;
            if (finished) console.log(`${item.id} is left as it was, stopped at ply ${item.pliesSoFar}.`);
            else {
              rmSync(liveFile(item.id), { force: true });
              todo.push({ ...item, resume: null, pliesSoFar: 0 });
              console.log(`${item.id} starts over.`);
            }
            saveSummary(true);
            pump();
            return;
          }
          if (item.round) game.round = item.round;
          writeAtomic(item.file, `${JSON.stringify(game)}\n`);
          rmSync(liveFile(item.id), { force: true });
          done += 1;
          running.delete(item.id);
          if (suspended.has(item.id)) suspended.delete(item.id);
          else for (const player of seats) busy.set(player.name, busy.get(player.name) - 1);
          const seconds = Math.round((Date.now() - began) / 1000);
          console.log(`${showMoves ? '\n' : ''}[${done + kept}/${schedule.length}] ${item.mode.padEnd(4)} ${item.white.name} (W) vs ${item.black.name}: ${resultText(game)}, ${seconds} s${item.pliesSoFar ? ` (carried on from ply ${item.pliesSoFar})` : ''}${showMoves ? '\n' : ''}`);
          if (game.error) {
            // The game goes back on the list for a later start. A player whose calls fail twice
            // in a row is taken out, so it cannot burn its opponents' calls game after game.
            const culprit = [item.white, item.black].find((player) => String(game.error).startsWith(`${player.name}:`));
            if (culprit) {
              const count = (failures.get(culprit.name) || 0) + 1;
              failures.set(culprit.name, count);
              if (game.stoppedForQuota || count >= 2) {
                // A limit whose reset time is known parks the player until then (and two minutes);
                // the run waits for it and takes the player back. Any other stop is for the run.
                const until = game.stoppedForQuota && game.quotaUntil ? game.quotaUntil + 120_000 : 0;
                parked.set(culprit.name, { why: game.stoppedForQuota ? 'allowance limit reached during a game' : `calls failed: ${String(game.error).slice(0, 160)}`, sticky: true, until });
                console.log(until ? `${culprit.name} is parked until ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC.` : `${culprit.name} is parked for the rest of this run.`);
              }
            }
          } else for (const player of [item.white, item.black]) failures.delete(player.name);
          saveSummary(true);
          pump();
        });
      }
      // A game whose players are free now, or will be once a limit resets.
      const back = (player) => !parked.has(player.name) || parked.get(player.name).until;
      const playable = todo.some((item) => back(item.white) && back(item.black));
      if (!running.size && (stopping || !playable)) {
        clearInterval(ticker);
        resolve();
      }
    };
    let ticks = 0;
    ticker = setInterval(() => {
      refreshParked().then(() => {
        saveSummary();
        pump();
        ticks += 1;
        // Every ten minutes the log gets the allowance readings, so a run can be followed there.
        if (ticks % 10 === 0) {
          const parts = [];
          for (const [family, state] of Object.entries(quotaSnapshot())) {
            for (const [name, window] of Object.entries(state.windows)) if (window.used > 0) parts.push(`${family} ${name} ${Math.round(window.used * 100)}%`);
          }
          console.log(`allowances used: ${parts.join(', ') || 'no reading'}; ${running.size} games on the boards, ${todo.length} waiting`);
        }
      });
    }, 60_000);
    pump();
    // The boards are known from the first second: write them down, so the page can show them.
    saveSummary(true);
  });
  console.log(`Played ${done} games in ${Math.round((Date.now() - started) / 1000)} s.`);
  if (todo.length) {
    console.log(`${todo.length} scheduled games were not played${stopping ? ' (run stopped)' : ''}. Start the same command again to go on.`);
    for (const [name, held] of parked) console.log(`  parked: ${name}: ${held.why}`);
  }
  // A run that ends with games still to play (stopped, or every player left is parked) keeps its
  // progress in the final summary, so the page shows it as paused, not as finished.
  return { left: todo.length, parked: Object.fromEntries(parked), progress: todo.length ? { ...progress(), running: [] } : null };
}

// One test call per model: is the sign-in alive, does the model answer, did the tool audit pass.
async function check(config) {
  const models = config.players.filter((player) => !player.bot && !player.sitOut);
  const prompt = {
    system: 'This is a connection test, not a game.',
    stable: ['A knight stands on g1 on an otherwise empty chessboard.'],
    volatile: 'Name one square it can move to. Finish with a line of the form MOVE: g1f3',
  };
  let bad = 0;
  await Promise.all(models.map(async (player) => {
    const began = Date.now();
    try {
      const answer = CLI_PROVIDERS.includes(player.provider)
        ? await probe(player)
        : await callModel({ ...player, maxRetries: 0 }, prompt, { seed: 1 });
      const usage = answer.usage || {};
      const ok = /MOVE\s*:\s*g1(f3|h3|e2)/i.test(answer.text || '') && !answer.violation;
      if (!ok) bad += 1;
      console.log(`${ok ? 'ok  ' : 'BAD '} ${player.name.padEnd(22)} ${String(Math.round((Date.now() - began) / 100) / 10).padStart(6)} s  in ${usage.in || 0}  out ${usage.out || 0}  thinking ${usage.think || 0}${answer.violation ? `  VIOLATION ${answer.violation}` : ''}${ok ? '' : `  answer: ${JSON.stringify(String(answer.text || '').slice(-80))}`}`);
    } catch (failure) {
      bad += 1;
      console.log(`FAIL ${player.name.padEnd(22)} ${failure.message}`);
    }
  }));
  const quota = quotaSnapshot();
  for (const [family, state] of Object.entries(quota)) {
    for (const [name, window] of Object.entries(state.windows)) {
      console.log(`allowance ${family} ${name}: ${Math.round(window.used * 100)}% used`);
    }
  }
  return bad;
}

const listOf = (text) => (text ? String(text).split(',').map((name) => name.trim()).filter(Boolean) : null);

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const [first, second] = options.positional;
  if (!first) {
    console.log('Usage: node foggybench/run.mjs <config.json> [--games N] [--modes easy,hard] [--concurrency N] [--only a,b] [--among a,b] [--max-games N] [--out <dir>] [--redo]');
    console.log('       node foggybench/run.mjs check <config.json>');
    console.log('       node foggybench/run.mjs standings <run dir>');
    console.log('       node foggybench/run.mjs summarize <run dir>');
    console.log('       node foggybench/run.mjs replay <run dir> [game | player player] [--view all|w|b] [--delay seconds] [--from ply]');
    console.log('       node foggybench/run.mjs snapshot <results dir> <copy to>');
    process.exit(1);
  }

  if (first === 'snapshot') {
    const [, , to] = options.positional;
    if (!second || !to) {
      console.log('Usage: node foggybench/run.mjs snapshot <results dir> <copy to>');
      process.exit(1);
    }
    snapshotResults(path.resolve(second), path.resolve(to));
    return;
  }

  if (first === 'replay') {
    // With no game named: the list of finished games. With one: step through it with the keys,
    // or let it run by itself with --delay.
    const dir = path.resolve(second || '.');
    const readJson = (file) => {
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
    };
    // Finished games, and the games in play that the run saves after every turn.
    const liveDir = path.join(dir, 'live');
    const inPlay = existsSync(liveDir) ? readdirSync(liveDir).filter((file) => file.endsWith('.json')).sort().map((file) => readJson(path.join(liveDir, file))).filter(Boolean) : [];
    const games = [...readGames(dir).filter((game) => game.outcome && !game.error), ...inPlay];
    const wanted = options.positional.slice(2).map((word) => word.toLowerCase());
    const seats = (game) => [game.white.name, game.black.name].map((name) => name.toLowerCase());
    let found = games.filter((game) => wanted.length === 1 && game.id.toLowerCase() === wanted[0]);
    // Otherwise every word has to match: part of the game's name, or part of a player's name.
    if (!found.length) {
      found = games.filter((game) => wanted.every((word) => game.id.toLowerCase().includes(word) || seats(game).some((name) => name.includes(word))));
    }
    if (!wanted.length || found.length !== 1) {
      const list = wanted.length ? found : games;
      console.log(wanted.length ? `${found.length} games match "${wanted.join(' ')}":` : `${games.length - inPlay.length} finished games and ${inPlay.length} in play in ${dir}:`);
      for (const game of list) console.log(`  ${game.id.padEnd(52)} ${headerText(game).split(' · ').slice(2).join(' · ')}`);
      console.log('\nReplay one with: node foggybench/run.mjs replay <run dir> <game name, or parts of the two player names and the rule set>');
      process.exit(wanted.length && !found.length ? 1 : 0);
    }
    const view = { w: 'w', white: 'w', b: 'b', black: 'b' }[String(options.view || 'all').toLowerCase()] || 'all';
    // A game in play is read again every few seconds; when it ends, its finished file takes over.
    const id = found[0].id;
    const reload = () => readJson(path.join(dir, 'games', `${id}.json`)) || readJson(path.join(liveDir, `${id}.json`));
    await replayGame(found[0], { view, delay: Number(options.delay) || 0, from: options.from === undefined ? null : Number(options.from) || 0, reload });
    return;
  }

  if (first === 'summarize') {
    const dir = path.resolve(second || '.');
    const old = JSON.parse(readFileSync(path.join(dir, 'summary.json'), 'utf8'));
    const config = { name: old.name, title: old.title || '', modes: old.modes, gamesPerPairing: old.gamesPerPairing, schedule: old.schedule, limits: old.limits, players: old.players };
    const summary = writeSummary(dir, config, readGames(dir));
    console.log(leaderboardText(summary));
    return;
  }

  if (first === 'standings') {
    const dir = path.resolve(second || '.');
    const summary = JSON.parse(readFileSync(path.join(dir, 'summary.json'), 'utf8'));
    console.log(standingsText(summary));
    console.log(`\nReplay a finished game: node foggybench/run.mjs replay ${path.relative(process.cwd(), dir) || '.'} <player> <player>`);
    return;
  }

  if (first === 'check') {
    const bad = await check(loadConfig(second, options));
    process.exit(bad ? 1 : 0);
  }

  const config = loadConfig(first, options);
  const dir = path.resolve(options.out || path.join(RESULTS, config.name));
  const schedule = buildSchedule(config, { only: listOf(options.only), among: listOf(options.among) });
  watchSignals();
  const outcome = await runAll(config, schedule, dir, options);
  const summary = writeSummary(dir, config, readGames(dir), outcome.progress);
  console.log('');
  console.log(leaderboardText(summary));
  if (summary.errors.length) {
    console.log(`\n${summary.errors.length} game(s) ended in an error and were not scored. Run the same command again to replay them.`);
    for (const item of summary.errors.slice(0, 5)) console.log(`  ${item.id}: ${String(item.error).split('\n')[0]}`);
  }
  console.log(`\nResults: ${dir}`);
}

// Imported by the tests for the schedule; run as a program otherwise.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((failure) => {
    console.error(failure.message || failure);
    process.exit(1);
  });
}
