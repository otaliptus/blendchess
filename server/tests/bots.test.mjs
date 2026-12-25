import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { core, rl } from '../shared.js';

const require = createRequire(import.meta.url);
const bots = require('../../shared/bots.js');

function newGame(hardMode = false) {
  const state = rl.createRoomState('BOTS', { hardMode });
  rl.assignPlayer(state, 'white', 'White', () => '');
  rl.assignPlayer(state, 'black', 'Black', () => '');
  return state;
}

const viewOf = (state, color) => rl.createView(state, { role: 'player', color });

// Plays bot against bot through the room logic, the way the browser and the benchmark do.
function playOut(kinds, { hardMode = false, seed = 1, maxPlies = 120, maxTries = 5 } = {}) {
  const state = newGame(hardMode);
  const players = {
    w: bots.createBot(kinds[0], { seed: `${seed}w`, maxTries }),
    b: bots.createBot(kinds[1], { seed: `${seed}b`, maxTries }),
  };
  let refusedTries = 0;
  while (!state.gameOver && state.log.length < maxPlies) {
    const color = state.turn;
    let tries = 0;
    for (;;) {
      const view = viewOf(state, color);
      const intent = players[color].choose(view);
      assert.ok(intent, `${kinds[color === 'w' ? 0 : 1]} always has a move to offer`);
      assert.ok(bots.isPlausible(view.board, color, intent), 'bots only offer moves their own pieces could make');
      const result = rl.applyMove(state, rl.getPlayerByColor(state, color), intent);
      players.w.observe(viewOf(state, 'w'));
      players.b.observe(viewOf(state, 'b'));
      if (result.ok || result.forfeited) break;
      refusedTries += 1;
      tries += 1;
      if (tries >= maxTries) {
        const legal = core.generateLegalMoves(state.board, color, state.enPassant);
        rl.applyMove(state, rl.getPlayerByColor(state, color), legal[0]);
        players.w.observe(viewOf(state, 'w'));
        players.b.observe(viewOf(state, 'b'));
        break;
      }
    }
  }
  return { state, players, refusedTries };
}

test('every kind of bot plays whole games on easy and hard rules', () => {
  for (const kind of Object.keys(bots.KINDS)) {
    for (const hardMode of [false, true]) {
      const { state } = playOut([kind, 'random'], { hardMode, seed: 3, maxPlies: 60 });
      assert.ok(state.log.length > 0);
    }
  }
});

test('the same seeds give the same game', () => {
  const first = playOut(['tracker', 'hunter'], { seed: 11, maxPlies: 50 }).state.log.map((ply) => ply.san);
  const second = playOut(['tracker', 'hunter'], { seed: 11, maxPlies: 50 }).state.log.map((ply) => ply.san);
  assert.deepEqual(first, second);
});

test('a bot does not repeat a try the umpire just refused', () => {
  const state = newGame(false);
  const sq = (name) => core.squareFromName(name);
  const move = (color, from, to) => rl.applyMove(state, rl.getPlayerByColor(state, color), { from: sq(from), to: sq(to) });
  move('w', 'e2', 'e4');
  move('b', 'e7', 'e5');
  // White's e-pawn is blocked. Every refused try must differ from the ones before it.
  for (const kind of Object.keys(bots.KINDS)) {
    const copy = JSON.parse(JSON.stringify(state));
    const bot = bots.createBot(kind, { seed: 5, maxTries: 30 });
    const tried = new Set();
    for (let i = 0; i < 12 && copy.turn === 'w'; i += 1) {
      const intent = bot.choose(viewOf(copy, 'w'));
      const key = JSON.stringify(intent);
      assert.ok(!tried.has(key), `${kind} offered ${key} twice`);
      tried.add(key);
      rl.applyMove(copy, rl.getPlayerByColor(copy, 'w'), intent);
    }
  }
});

test('the tracker takes back on the square where its piece was captured', () => {
  const state = newGame(false);
  const sq = (name) => core.squareFromName(name);
  const tracker = bots.createBot('tracker', { seed: 2 });
  const play = (color, from, to) => {
    const result = rl.applyMove(state, rl.getPlayerByColor(state, color), { from: sq(from), to: sq(to) });
    assert.ok(result.ok, `${from}${to} should be legal`);
    tracker.observe(viewOf(state, 'w'));
  };
  tracker.observe(viewOf(state, 'w'));
  play('w', 'e2', 'e4');
  play('b', 'd7', 'd5');
  play('w', 'b1', 'c3');
  play('b', 'd5', 'e4'); // Black takes the e4 pawn; the knight on c3 and nothing else can take back.
  const intent = tracker.choose(viewOf(state, 'w'));
  assert.deepEqual(intent.to, sq('e4'));
});

test('the tracker keeps worlds that agree with its own board', () => {
  const { state, players } = playOut(['tracker', 'hunter'], { seed: 7, maxPlies: 40 });
  const worlds = players.w.debugWorlds();
  assert.ok(worlds.length >= 20);
  for (const world of worlds) {
    for (let r = 0; r < 8; r += 1) {
      for (let c = 0; c < 8; c += 1) {
        const real = state.board[r][c];
        const guess = world.board[r][c];
        if (real && real.color === 'w') assert.equal(guess && guess.color === 'w' && guess.type, real.type);
        else assert.ok(!guess || guess.color === 'b', 'no white piece where White has none');
      }
    }
    assert.ok(core.findKing(world.board, 'b'), 'every world has an enemy king');
  }
});

test('a tracker that joins a game late catches up from the move list', () => {
  const { state } = playOut(['hunter', 'hunter'], { seed: 9, maxPlies: 30 });
  if (state.gameOver) return;
  const color = state.turn;
  const bot = bots.createBot('tracker', { seed: 4 });
  bot.replay(viewOf(state, color), bots.observationsFromLog(state.log, color));
  const intent = bot.choose(viewOf(state, color));
  assert.ok(bots.isPlausible(viewOf(state, color).board, color, intent));
});

test('a bot handed a game without its history still plays', () => {
  const { state } = playOut(['hunter', 'hunter'], { seed: 13, maxPlies: 110 });
  if (state.gameOver) return;
  // More than 40 events have gone by, so the room's log no longer reaches the start.
  for (const kind of Object.keys(bots.KINDS)) {
    const color = state.turn;
    const intent = bots.createBot(kind, { seed: 1 }).choose(viewOf(state, color));
    assert.ok(bots.isPlausible(viewOf(state, color).board, color, intent));
  }
});

test('stronger bots beat weaker ones over a handful of games', () => {
  const material = (board, color) => {
    let total = 0;
    for (const row of board) for (const piece of row) if (piece && piece.color === color) total += bots.VALUE[piece.type];
    return total;
  };
  // Result from the first bot's side: 1 win, 0 loss, else who is ahead on material.
  const margin = (first, second) => {
    let score = 0;
    for (let game = 0; game < 6; game += 1) {
      const firstIsWhite = game % 2 === 0;
      const { state } = playOut(firstIsWhite ? [first, second] : [second, first], { seed: 20 + game, maxPlies: 100 });
      const mine = firstIsWhite ? 'w' : 'b';
      if (state.winner) score += (state.winner === 'White') === firstIsWhite ? 1 : -1;
      else score += Math.sign(material(state.board, mine) - material(state.board, core.otherColor(mine))) * 0.5;
    }
    return score;
  };
  assert.ok(margin('hunter', 'random') > 0, 'hunter beats random');
  assert.ok(margin('tracker', 'random') > 0, 'tracker beats random');
});

test('the side that loses a piece is told which piece, the other side is not', () => {
  const state = newGame(false);
  const sq = (name) => core.squareFromName(name);
  const move = (color, from, to) => rl.applyMove(state, rl.getPlayerByColor(state, color), { from: sq(from), to: sq(to) });
  move('w', 'e2', 'e4');
  move('b', 'd7', 'd5');
  move('w', 'e4', 'd5');
  const forBlack = viewOf(state, 'b').events.find((event) => event.kind === 'capture');
  const forWhite = viewOf(state, 'w').events.find((event) => event.kind === 'capture');
  assert.equal(forBlack.piece, 'P');
  assert.equal(forWhite.piece, undefined);
  assert.equal(forWhite.square, 'd5');
});
