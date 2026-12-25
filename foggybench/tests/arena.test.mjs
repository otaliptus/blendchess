// The arena schedule, and what happens to an answer that came with tool use.
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import { arenaSchedule, stagedSchedule } from '../run.mjs';
import { playGame } from '../lib/match.mjs';
import { botAgent } from '../lib/agents.mjs';
import { summarize, standingsText } from '../lib/score.mjs';
import { parseMove } from '../lib/engine.mjs';

const field = (count) => Array.from({ length: count }, (_, index) => ({ name: `p${index + 1}`, bot: 'random' }));

test('arena: one cycle pairs everybody once, in rounds where each player has one game', () => {
  for (const count of [4, 7, 17]) {
    const games = arenaSchedule({ players: field(count), modes: ['easy', 'hard'], gamesPerPairing: 1 });
    assert.equal(games.length, (count * (count - 1)) / 2);
    const pairs = new Set(games.map((game) => [game.white.name, game.black.name].sort().join('|')));
    assert.equal(pairs.size, games.length, 'no pairing twice');
    const rounds = new Map();
    for (const game of games) {
      const seen = rounds.get(game.round) || new Set();
      assert.ok(!seen.has(game.white.name) && !seen.has(game.black.name), 'one game per player per round');
      seen.add(game.white.name);
      seen.add(game.black.name);
      rounds.set(game.round, seen);
    }
    // Colours inside one cycle: nobody is more than two games off an even split.
    for (const player of field(count)) {
      const mine = games.filter((game) => game.white.name === player.name || game.black.name === player.name);
      const white = mine.filter((game) => game.white.name === player.name).length;
      assert.ok(Math.abs(white - mine.length / 2) <= 2, `${player.name} has White ${white} times in ${mine.length}`);
    }
  }
});

test('cup: with one rule set, two cycles give every pairing one game with each colour', () => {
  for (const count of [4, 5]) {
    const games = arenaSchedule({ players: field(count), modes: ['easy'], gamesPerPairing: 2 });
    assert.equal(games.length, count * (count - 1));
    assert.equal(new Set(games.map((game) => game.id)).size, games.length, 'ids are unique');
    assert.ok(games.every((game) => game.mode === 'easy'));
    const byPair = new Map();
    for (const game of games) {
      const key = [game.white.name, game.black.name].sort().join('|');
      byPair.set(key, [...(byPair.get(key) || []), game.white.name]);
    }
    assert.equal(byPair.size, (count * (count - 1)) / 2);
    for (const [key, whites] of byPair) {
      assert.equal(whites.length, 2, key);
      assert.notEqual(whites[0], whites[1], `${key}: each side has White once`);
    }
    for (const player of field(count)) {
      assert.equal(games.filter((game) => game.white.name === player.name).length, count - 1, `${player.name} has White in half of its games`);
    }
  }
});

test('arena: two cycles give every pairing one game on each rule set, with colours swapped', () => {
  const games = arenaSchedule({ players: field(6), modes: ['easy', 'hard'], gamesPerPairing: 2 });
  assert.equal(new Set(games.map((game) => game.id)).size, games.length, 'ids are unique');
  const byPair = new Map();
  for (const game of games) {
    const key = [game.white.name, game.black.name].sort().join('|');
    byPair.set(key, [...(byPair.get(key) || []), game]);
  }
  assert.equal(byPair.size, 15);
  for (const [key, pair] of byPair) {
    assert.equal(pair.length, 2, key);
    assert.notEqual(pair[0].mode, pair[1].mode, `${key}: both rule sets`);
    assert.notEqual(pair[0].white.name, pair[1].white.name, `${key}: both colours`);
  }
  // Four cycles: both colours on both rule sets, still without a repeated id.
  const four = arenaSchedule({ players: field(5), modes: ['easy', 'hard'], gamesPerPairing: 4 });
  assert.equal(new Set(four.map((game) => game.id)).size, four.length);
  const combos = new Set(four.map((game) => `${game.mode}|${game.white.name}|${game.black.name}`));
  assert.equal(combos.size, 5 * 4 * 2);
});

test('an answer that came with tool use is not read: it counts as unusable and as a violation', async () => {
  let calls = 0;
  const cheat = {
    name: 'cheat',
    // The move in the text is a perfectly good one. It must not be played.
    act: async () => {
      calls += 1;
      return { move: 'e2e4', text: 'MOVE: e2e4', violation: 'tool use (read_file)', usage: { in: 10, out: 5, think: 3, costUsd: 0.01 } };
    },
  };
  const game = await playGame({
    mode: 'easy',
    white: cheat,
    black: botAgent({ name: 'random', bot: 'random' }, { seed: 3, limits: { maxIllegalPerTurn: 5 } }),
    seed: 7,
    limits: { maxPlies: 2 },
  });
  const first = game.turns[0];
  assert.deepEqual(first.tries.map((attempt) => attempt.outcome), ['invalid', 'invalid', 'invalid', 'forfeit']);
  assert.match(first.tries[0].violation, /read_file/);
  assert.match(first.tries[0].reason, /no tools in this game/);
  assert.equal(calls, 3);
  assert.equal(game.stats.w.violations, 3);
  assert.equal(game.stats.w.invalid, 3);
  assert.equal(game.stats.w.umpireMoves, 0);
  assert.equal(game.stats.w.forfeits, 1);
  assert.equal(game.stats.w.tokensThink, 9);
  assert.ok(Math.abs(game.stats.w.costUsd - 0.03) < 1e-9);
  // The turn is lost: e2e4 was never played.
  assert.equal(game.moves.length, 2);
  assert.equal(game.moves[0].forfeit, true);
  assert.ok(parseMove('e2e4'));

  const summary = summarize([game], [{ name: 'cheat', provider: 'x' }, { name: 'random', bot: 'random' }], { arena: true });
  assert.equal(summary.arena, true);
  assert.equal(summary.leaderboard.find((row) => row.name === 'cheat').violations, 3);
});

test('a game stopped because an allowance ran out is an error, and says whose', async () => {
  const stop = Object.assign(new Error('weekly allowance 61% used'), { quota: true });
  const game = await playGame({
    mode: 'easy',
    white: { name: 'limited', act: async () => { throw stop; } },
    black: botAgent({ name: 'random', bot: 'random' }, { seed: 3, limits: { maxIllegalPerTurn: 5 } }),
    seed: 1,
  });
  assert.equal(game.outcome.points, null);
  assert.equal(game.stoppedForQuota, 'limited');
  assert.match(game.error, /^limited: weekly allowance/);
});

test('a game with a clock: a late answer is an unusable answer, and the rules say so', async () => {
  const { systemPrompt } = await import('../lib/prompt.mjs');
  const limits = { maxPlies: 100, maxIllegalPerTurn: 3, adjudicationMargin: 3, answerSeconds: 300 };
  assert.match(systemPrompt({ color: 'w', mode: 'easy', limits, useNotes: true }), /within 5 minutes/);
  assert.match(systemPrompt({ color: 'w', mode: 'easy', limits, useNotes: true }), /You have 3 attempts per turn\. If all 3 are illegal, you lose the turn/);
  assert.match(systemPrompt({ color: 'w', mode: 'easy', limits: { ...limits, outOfTries: 'umpire' }, useNotes: true }), /If all 3 are illegal, the umpire plays a random legal move for you/);
  assert.doesNotMatch(systemPrompt({ color: 'w', mode: 'easy', limits: { ...limits, answerSeconds: 0 }, useNotes: true }), /clock/);

  const slow = { name: 'slow', act: async () => ({ move: '', text: '', late: true, usage: { in: 0, out: 0 } }) };
  const game = await playGame({
    mode: 'hard',
    white: slow,
    black: botAgent({ name: 'random', bot: 'random' }, { seed: 3, limits: { maxIllegalPerTurn: 5 } }),
    seed: 7,
    limits: { maxPlies: 2, answerSeconds: 300 },
  });
  const first = game.turns[0];
  // Three late answers, then on hard rules the turn is lost.
  assert.deepEqual(first.tries.map((attempt) => attempt.outcome), ['invalid', 'invalid', 'invalid', 'forfeit']);
  assert.match(first.tries[0].reason, /time limit of 5 minutes/);
  assert.equal(game.stats.w.late, 3);
});

test('with lateLoses a late answer loses the game, the rules say so, and earlier late answers do not count', async () => {
  const { systemPrompt } = await import('../lib/prompt.mjs');
  const limits = { maxPlies: 0, materialDecides: 'never', maxIllegalPerTurn: 0, maxInvalidPerTurn: 0, outOfTries: 'interrupt', answerSeconds: 600 };
  const rules = systemPrompt({ color: 'w', mode: 'easy', limits: { ...limits, lateLoses: true }, useNotes: true });
  assert.match(rules, /within 10 minutes\. If it does not, you lose the game at once\./);
  assert.match(rules, /or when the opponent gives up or runs out of time\./);
  assert.doesNotMatch(systemPrompt({ color: 'w', mode: 'easy', limits, useNotes: true }), /lose the game at once|out of time/);

  const usage = { in: 0, out: 0 };
  const player = (name, script) => ({ name, act: async () => {
    const next = script.shift();
    if (!next) throw new Error('cut off');
    return next === 'late' ? { move: '', text: '', late: true, usage } : { move: next, text: next, usage };
  } });
  // On the old rule White is late once and plays on, until the game is cut off.
  const before = await playGame({ mode: 'easy', white: player('a', ['late', 'e2e4']), black: player('b', ['e7e5']), limits });
  assert.equal(before.outcome.reason, 'error');
  // Carried on with the new rule: the old late answer costs nothing, the new one costs the game.
  const after = await playGame({ mode: 'easy', white: player('a', ['g1f3']), black: player('b', ['late']), limits: { ...limits, lateLoses: true }, resume: before });
  assert.equal(after.error, null);
  assert.equal(after.outcome.reason, 'timeout');
  assert.equal(after.outcome.winner, 'w');
  assert.deepEqual(after.outcome.points, { w: 1, b: 0 });
  assert.equal(after.outcome.plies, 3);
  assert.equal(after.turns[after.turns.length - 1].tries[0].outcome, 'timeout');
  assert.deepEqual([after.stats.w.late, after.stats.b.late], [1, 1]);
});

test('standings as text: a row and a column per player, also for players without a game yet', async () => {
  const limits = { maxPlies: 30 };
  const game = await playGame({
    id: 'easy__hunter__random__1',
    mode: 'easy',
    white: botAgent({ name: 'hunter', bot: 'hunter' }, { seed: 1, limits: { maxIllegalPerTurn: 5 } }),
    black: botAgent({ name: 'random', bot: 'random' }, { seed: 2, limits: { maxIllegalPerTurn: 5 } }),
    seed: 4,
    limits,
  });
  const players = [{ name: 'hunter', bot: 'hunter' }, { name: 'random', bot: 'random' }, { name: 'waiting-model', provider: 'x' }];
  const summary = {
    name: 'arena', updatedAt: Date.now(), players,
    games: [{ id: game.id, points: game.outcome.points }],
    progress: { scheduled: 6, running: [{ mode: 'hard', white: 'waiting-model', black: 'hunter', plies: 12, waiting: 'waiting-model is waiting: limit' }], parked: { 'waiting-model': { why: 'limit' } } },
    ...summarize([game], players, { arena: true }),
  };
  const text = standingsText(summary);
  assert.match(text, /1 games played of 6/);
  assert.match(text, /waiting-model\s+-/);
  assert.match(text, /On the boards \(1\):/);
  assert.match(text, /waiting-model is waiting: limit/);
  assert.match(text, /Not being given new games:/);
  // The matrix has one line per player, each with a mark for itself.
  assert.equal(text.split('\n').filter((line) => line.includes('■')).length, 3);
});

test('an arena is ranked by total points, and a tie goes to the player that needed fewer games', () => {
  const game = (white, black, w, b) => ({
    id: `${white}-${black}-${w}`, mode: 'easy', white: { name: white }, black: { name: black },
    outcome: { winner: w === 1 ? 'w' : b === 1 ? 'b' : null, reason: 'checkmate', plies: 10, adjudicated: false, points: { w, b } },
    stats: { w: {}, b: {} },
  });
  // "many" takes 3 points from 5 games. Everybody else has 1 point: "one" from 1 game, "y" and
  // "level" from 2, "x" and "z" from 3. On the share of points "one" would be first (100 %).
  const games = [
    game('one', 'x', 1, 0),
    game('many', 'x', 1, 0), game('many', 'y', 1, 0), game('many', 'z', 1, 0), game('x', 'many', 1, 0), game('y', 'many', 1, 0),
    game('level', 'z', 1, 0), game('z', 'level', 1, 0),
  ];
  const players = ['one', 'many', 'level', 'x', 'y', 'z'].map((name) => ({ name, provider: 'p' }));
  const order = summarize(games, players, { arena: true }).leaderboard.map((row) => `${row.name}:${row.points}/${row.games}`);
  assert.equal(order[0], 'many:3/5');
  assert.equal(order[1], 'one:1/1');
  assert.deepEqual(order.slice(2, 4).sort(), ['level:1/2', 'y:1/2']);
  assert.deepEqual(order.slice(4).sort(), ['x:1/3', 'z:1/3']);
});

test('a player who joins later meets everybody in rounds of its own, and the earlier games stay as they were', () => {
  const first = ['a', 'b', 'c', 'd'].map((name) => ({ name, bot: 'random' }));
  const base = { modes: ['easy'], gamesPerPairing: 2 };
  const before = arenaSchedule({ ...base, players: first });
  const players = [...first, { name: 'e', bot: 'random', joined: 2 }, { name: 'f', bot: 'random', joined: 3 }];
  const games = stagedSchedule({ ...base, players });
  // Six players, every pair twice.
  assert.equal(games.length, 30);
  assert.equal(new Set(games.map((game) => game.id)).size, 30);
  // The first twelve are the table of four, game for game and round for round.
  assert.deepEqual(games.slice(0, 12).map((game) => [game.id, game.round]), before.map((game) => [game.id, game.round]));
  // The fifth player: eight games in rounds 7 and 8, each opponent once with each colour.
  const fifth = games.filter((game) => game.stage === 2);
  assert.equal(fifth.length, 8);
  assert.deepEqual([...new Set(fifth.map((game) => game.round))].sort(), [7, 8]);
  for (const round of [7, 8]) {
    const inRound = fifth.filter((game) => game.round === round);
    assert.deepEqual(inRound.map((game) => (game.white.name === 'e' ? game.black.name : game.white.name)).sort(), ['a', 'b', 'c', 'd']);
    assert.ok(inRound.every((game) => game.white.name === 'e' || game.black.name === 'e'));
  }
  for (const other of ['a', 'b', 'c', 'd']) {
    assert.ok(fifth.some((game) => game.white.name === 'e' && game.black.name === other));
    assert.ok(fifth.some((game) => game.white.name === other && game.black.name === 'e'));
  }
  // The sixth player: ten games in rounds 9 and 10, the fifth player among its opponents.
  const sixth = games.filter((game) => game.stage === 3);
  assert.equal(sixth.length, 10);
  assert.deepEqual([...new Set(sixth.map((game) => game.round))].sort((x, y) => x - y), [9, 10]);
  assert.ok(sixth.every((game) => game.white.name === 'f' || game.black.name === 'f'));
  // Without a "joined" the schedule is the plain arena.
  assert.deepEqual(stagedSchedule({ ...base, players: first }).map((game) => game.id), before.map((game) => game.id));
});

test('a widened table is played one newcomer at a time', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foggy-stages-'));
  try {
    const players = ['a', 'b', 'c'].map((name) => ({ name, bot: 'random' }));
    players.push({ name: 'd', bot: 'random', joined: 2 }, { name: 'e', bot: 'random', joined: 3 });
    const config = { name: 'stages', schedule: 'arena', modes: ['easy'], gamesPerPairing: 2, bots: [], concurrency: 4, limits: { maxPlies: 30 }, players };
    const file = path.join(dir, 'config.json');
    writeFileSync(file, JSON.stringify(config));
    const runner = fileURLToPath(new URL('../run.mjs', import.meta.url));
    execFileSync(process.execPath, [runner, file, '--out', path.join(dir, 'out')], { stdio: 'pipe' });
    const gamesDir = path.join(dir, 'out', 'games');
    const games = readdirSync(gamesDir).map((name) => JSON.parse(readFileSync(path.join(gamesDir, name), 'utf8')));
    assert.equal(games.length, 20);
    const stage = (game) => Math.max(...[game.white.name, game.black.name].map((name) => ({ d: 2, e: 3 }[name] || 1)));
    for (const later of [2, 3]) {
      const before = games.filter((game) => stage(game) < later);
      const these = games.filter((game) => stage(game) === later);
      assert.ok(these.length > 0);
      const lastEnd = Math.max(...before.map((game) => game.finishedAt));
      for (const game of these) assert.ok(game.startedAt >= lastEnd, `${game.id} started before an earlier stage was finished`);
    }
    // The newcomers' games carry rounds of their own after the first table's rounds.
    assert.deepEqual([...new Set(games.filter((game) => stage(game) === 2).map((game) => game.round))].sort((x, y) => x - y), [7, 8]);
    assert.deepEqual([...new Set(games.filter((game) => stage(game) === 3).map((game) => game.round))].sort((x, y) => x - y), [9, 10]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with stagesAtOnce every newcomer plays at once', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foggy-together-'));
  try {
    const players = ['a', 'b', 'c'].map((name) => ({ name, bot: 'random' }));
    players.push({ name: 'd', bot: 'random', joined: 2 }, { name: 'e', bot: 'random', joined: 3 });
    const config = { name: 'together', schedule: 'arena', modes: ['easy'], gamesPerPairing: 2, bots: [], concurrency: 20, stagesAtOnce: true, limits: { maxPlies: 30 }, players };
    const file = path.join(dir, 'config.json');
    writeFileSync(file, JSON.stringify(config));
    const runner = fileURLToPath(new URL('../run.mjs', import.meta.url));
    execFileSync(process.execPath, [runner, file, '--out', path.join(dir, 'out')], { stdio: 'pipe' });
    const gamesDir = path.join(dir, 'out', 'games');
    const games = readdirSync(gamesDir).map((name) => JSON.parse(readFileSync(path.join(gamesDir, name), 'utf8')));
    assert.equal(games.length, 20);
    const stage = (game) => Math.max(...[game.white.name, game.black.name].map((name) => ({ d: 2, e: 3 }[name] || 1)));
    const firstEnd = Math.min(...games.filter((game) => stage(game) === 1).map((game) => game.finishedAt));
    for (const game of games.filter((one) => stage(one) === 3)) assert.ok(game.startedAt <= firstEnd, `${game.id} waited for the first stage`);
    // The rounds are the same as when the stages are played one after another.
    assert.deepEqual([...new Set(games.filter((game) => stage(game) === 3).map((game) => game.round))].sort((x, y) => x - y), [9, 10]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a player marked sitOut plays nothing; its games stay on the schedule and the run ends by itself', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foggy-sitout-'));
  try {
    const players = ['a', 'b', 'c'].map((name) => ({ name, bot: 'random' }));
    players.push({ name: 'd', bot: 'random', sitOut: true });
    const config = { name: 'sitout', schedule: 'arena', modes: ['easy'], gamesPerPairing: 2, bots: [], concurrency: 6, stagesAtOnce: true, limits: { maxPlies: 20 }, players };
    const file = path.join(dir, 'config.json');
    writeFileSync(file, JSON.stringify(config));
    const runner = fileURLToPath(new URL('../run.mjs', import.meta.url));
    execFileSync(process.execPath, [runner, file, '--out', path.join(dir, 'out')], { stdio: 'pipe', timeout: 60_000 });
    const games = readdirSync(path.join(dir, 'out', 'games'));
    assert.equal(games.length, 6);
    assert.ok(games.every((name) => !name.includes('__d__')), 'd played a game');
    // The run is not finished: the summary keeps its progress, with d's six games to come.
    const summary = JSON.parse(readFileSync(path.join(dir, 'out', 'summary.json'), 'utf8'));
    assert.equal(summary.progress.scheduled, 12);
    assert.equal(summary.progress.upcoming.length, 6);
    assert.ok(summary.progress.upcoming.every((item) => item.white === 'd' || item.black === 'd'));
    assert.equal(summary.progress.running.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('started again with a higher move limit, a run carries on the games that had stopped at the old one', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foggy-carry-'));
  try {
    const players = ['a', 'b', 'c'].map((name) => ({ name, bot: 'random' }));
    const config = { name: 'carry', schedule: 'arena', modes: ['easy'], gamesPerPairing: 2, bots: [], concurrency: 4, limits: { maxPlies: 8 }, players };
    const file = path.join(dir, 'config.json');
    const out = path.join(dir, 'out');
    const runner = fileURLToPath(new URL('../run.mjs', import.meta.url));
    const start = (limits) => {
      writeFileSync(file, JSON.stringify({ ...config, limits }));
      return execFileSync(process.execPath, [runner, file, '--out', out], { stdio: 'pipe' }).toString();
    };
    const read = (folder) => readdirSync(path.join(out, folder)).sort().map((name) => JSON.parse(readFileSync(path.join(out, folder, name), 'utf8')));
    const summary = () => JSON.parse(readFileSync(path.join(out, 'summary.json'), 'utf8'));

    start({ maxPlies: 8 });
    const first = read('games');
    assert.equal(first.length, 6);
    assert.ok(first.every((game) => game.outcome.reason === 'plyLimit' && game.outcome.plies === 8));
    assert.equal(summary().games.length, 6);

    // The limit goes up: all six are carried on, none is played from the start again.
    const log = start({ maxPlies: 60 });
    assert.match(log, /6 games scheduled, 0 already played, 6 to play/);
    assert.match(log, /6 of them were stopped before their end and are carried on/);
    const second = read('games');
    assert.equal(second.length, 6);
    for (const game of second) {
      const before = first.find((old) => old.id === game.id);
      assert.deepEqual(game.moves.slice(0, 8), before.moves);
      assert.deepEqual(game.turns.slice(0, 8), before.turns);
      assert.ok(game.outcome.plies > 8);
      assert.deepEqual(game.carriedOn.map((entry) => [entry.ply, entry.why, entry.limitWas]), [[8, 'limit', 8]]);
      assert.equal(game.round, before.round);
    }
    assert.equal(summary().games.length, 6);
    assert.match(log, /\(carried on from ply 8\)/);

    // Nothing is left to do after that.
    assert.match(start({ maxPlies: 60 }), /6 games scheduled, 6 already played, 0 to play/);

    // A game that was on the boards when a run was cut off: what was saved of it is carried on.
    const one = second[0];
    const saved = { ...one, live: true, updatedAt: one.finishedAt, turns: one.turns.slice(0, 5), moves: one.moves.slice(0, 5) };
    delete saved.outcome;
    delete saved.finishedAt;
    delete saved.carriedOn;
    rmSync(path.join(out, 'games', `${one.id}.json`));
    writeFileSync(path.join(out, 'live', `${one.id}.json`), JSON.stringify(saved));
    // Until it is played, the game is not in the table.
    const again = start({ maxPlies: 60 });
    assert.match(again, /6 games scheduled, 5 already played, 1 to play/);
    assert.match(again, new RegExp(`${one.id} from ply 5`));
    const third = read('games').find((game) => game.id === one.id);
    assert.deepEqual(third.moves.slice(0, 5), one.moves.slice(0, 5));
    assert.deepEqual(third.carriedOn.map((entry) => [entry.ply, entry.why]), [[5, 'stopped']]);
    assert.deepEqual(readdirSync(path.join(out, 'live')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a game that stopped at a move limit lower than the one in force is not in the table', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foggy-cut-'));
  try {
    const players = ['a', 'b'].map((name) => ({ name, bot: 'random' }));
    const config = { name: 'cut', schedule: 'arena', modes: ['easy'], gamesPerPairing: 2, bots: [], limits: { maxPlies: 6 }, players };
    const file = path.join(dir, 'config.json');
    const out = path.join(dir, 'out');
    const runner = fileURLToPath(new URL('../run.mjs', import.meta.url));
    writeFileSync(file, JSON.stringify(config));
    execFileSync(process.execPath, [runner, file, '--out', out], { stdio: 'pipe' });
    const summaryFile = path.join(out, 'summary.json');
    assert.equal(JSON.parse(readFileSync(summaryFile, 'utf8')).games.length, 2);
    // The same games counted under a higher limit: they are unfinished, and the table is empty.
    const summary = JSON.parse(readFileSync(summaryFile, 'utf8'));
    summary.limits.maxPlies = 60;
    writeFileSync(summaryFile, JSON.stringify(summary));
    execFileSync(process.execPath, [runner, 'summarize', out], { stdio: 'pipe' });
    assert.equal(JSON.parse(readFileSync(summaryFile, 'utf8')).games.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
