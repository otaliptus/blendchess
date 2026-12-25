import test from 'node:test';
import assert from 'node:assert/strict';

import { core, bots, moveText } from '../lib/engine.mjs';
import { playGame, scoreOutcome, finishedTurns, cutShort, DEFAULT_LIMITS } from '../lib/match.mjs';
import { botAgent } from '../lib/agents.mjs';
import { summarize, fitRatings } from '../lib/score.mjs';
import { systemPrompt } from '../lib/prompt.mjs';

const bot = (name, seed) => botAgent({ name, bot: name }, { seed, limits: DEFAULT_LIMITS });

// A stand-in for a model: answers from a script, then with whatever the fallback says.
function scripted(name, answers, fallback = { move: 'zz' }) {
  let index = 0;
  return { name, act: async () => (index < answers.length ? answers[index++] : fallback) };
}

test('a game hands out a snapshot of itself after every turn, for watching it live', async () => {
  const seen = [];
  const game = await playGame({
    id: 'live', mode: 'hard', seed: 2, white: bot('tracker', 'a'), black: bot('random', 'b'), limits: { maxPlies: 12 },
    onTurn: (turn, state, snapshot) => seen.push(JSON.parse(JSON.stringify(snapshot()))),
  });
  assert.equal(seen.length, game.turns.length);
  seen.forEach((shot, index) => {
    assert.equal(shot.live, true);
    assert.equal(shot.outcome, undefined);
    assert.equal(shot.moves.length, index + 1);
    assert.equal(shot.turns.length, index + 1);
    assert.deepEqual(shot.moves, game.moves.slice(0, index + 1));
  });
  assert.equal(seen[0].toMove, 'b');
  assert.equal(seen[0].white.name, 'tracker');
  assert.equal(seen[0].id, 'live');
});

test('a game between bots is recorded move by move and scored', async () => {
  const game = await playGame({ id: 't', mode: 'easy', seed: 5, white: bot('hunter', 'a'), black: bot('random', 'b'), limits: { maxPlies: 60 } });
  assert.equal(game.error, null);
  assert.equal(game.moves.length, game.outcome.plies);
  assert.equal(game.turns.length, game.outcome.plies);
  assert.equal(game.outcome.points.w + game.outcome.points.b, 1);
  assert.ok(game.outcome.plies <= 60);
  // The record replays on the chess engine.
  let board = core.createInitialBoard();
  let enPassant = null;
  let turn = 'w';
  for (const ply of game.moves) {
    if (!ply.forfeit) {
      const from = core.squareFromName(ply.from);
      const to = core.squareFromName(ply.to);
      const legal = core.generateLegalMoves(board, turn, enPassant).find((move) => move.from.r === from.r && move.from.c === from.c
        && move.to.r === to.r && move.to.c === to.c && (move.promotion || '') === ply.promotion);
      assert.ok(legal, `${ply.san} replays`);
      ({ board, enPassant } = core.applyMove(board, legal, enPassant));
    } else {
      enPassant = null;
    }
    turn = core.otherColor(turn);
  }
});

test('the same seed gives the same game', async () => {
  const play = () => playGame({ mode: 'hard', seed: 8, white: bot('tracker', 'a'), black: bot('hunter', 'b'), limits: { maxPlies: 40 } });
  const [one, two] = [await play(), await play()];
  assert.deepEqual(one.moves, two.moves);
});

test('easy rules: refused tries leave the turn, and when they are used up the turn is lost', async () => {
  // e2e4 is played. Then White keeps trying a pawn capture onto an empty square.
  const stubborn = () => scripted('stubborn', [{ move: 'e2e4' }], { move: 'e4d5' });
  const quiet = () => scripted('quiet', [{ move: 'a7a6' }, { move: 'a6a5' }, { move: 'h7h6' }]);
  const seenByBlack = [];
  const black = quiet();
  const watching = { name: black.name, act: async (turn) => { seenByBlack.push(turn.told.map((event) => ({ ...event }))); return black.act(turn); } };
  const game = await playGame({ mode: 'easy', seed: 1, white: stubborn(), black: watching, limits: { maxPlies: 4 } });
  const second = game.turns[2];
  assert.equal(second.color, 'w');
  assert.deepEqual(second.tries.map((attempt) => attempt.outcome), ['illegal', 'illegal', 'illegal', 'illegal', 'illegal', 'forfeit']);
  assert.equal(second.tries[5].by, 'umpire');
  assert.equal(game.stats.w.illegal, 5);
  assert.equal(game.stats.w.forfeits, 1);
  assert.equal(game.stats.w.umpireMoves, 0);
  assert.equal(game.moves.length, 4);
  assert.equal(game.moves[2].forfeit, true, 'the lost turn is an empty ply, and Black is to move');
  assert.equal(game.moves[3].san, 'a5');
  // Black is told that White lost the turn for running out of tries, and the game stays on easy rules.
  const { storyLines } = await import('../lib/prompt.mjs');
  const story = storyLines(seenByBlack[seenByBlack.length - 1], 'b').lines.join('\n');
  assert.match(story, /2\. Opponent: attempted 5 illegal moves and lost the turn\./);

  // The rule of the first runs can still be asked for: the umpire plays a random legal move.
  const old = await playGame({ mode: 'easy', seed: 1, white: stubborn(), black: quiet(), limits: { maxPlies: 4, outOfTries: 'umpire' } });
  assert.deepEqual(old.turns[2].tries.map((attempt) => attempt.outcome), ['illegal', 'illegal', 'illegal', 'illegal', 'illegal', 'umpire']);
  assert.equal(old.stats.w.umpireMoves, 1);
  assert.equal(old.moves[2].forfeit, false);
});

test('a player in check cannot lose the turn: out of tries there, the umpire moves for it', async () => {
  // 1.e4 d5 2.Bb5+ and Black, in check, keeps answering with a move that does not meet the check.
  const white = scripted('checker', [{ move: 'e2e4' }, { move: 'f1b5' }, { move: 'a2a3' }]);
  const black = scripted('lost', [{ move: 'd7d5' }], { move: 'h7h6' });
  for (const mode of ['easy', 'hard']) {
    const game = await playGame({ mode, seed: 2, white: scripted('checker', [{ move: 'e2e4' }, { move: 'f1b5' }, { move: 'a2a3' }]), black: scripted('lost', [{ move: 'd7d5' }], { move: 'h7h6' }), limits: { maxPlies: 4, maxIllegalPerTurn: 3 } });
    const inCheck = game.turns[3];
    assert.equal(game.moves[2].san, 'Bb5+', mode);
    assert.deepEqual(inCheck.tries.map((attempt) => attempt.outcome), ['illegal', 'illegal', 'illegal', 'umpire'], mode);
    assert.equal(game.moves[3].forfeit, false, mode);
    assert.equal(game.stats.b.umpireMoves, 1, mode);
  }
  assert.ok(white && black);
});

test('hard rules: a refused try costs the turn', async () => {
  const white = scripted('stubborn', [{ move: 'e2e4' }], { move: 'e4d5' });
  const game = await playGame({ mode: 'hard', seed: 1, white, black: scripted('quiet', [{ move: 'a7a6' }, { move: 'a6a5' }]), limits: { maxPlies: 4 } });
  assert.deepEqual(game.turns[2].tries.map((attempt) => attempt.outcome), ['forfeit']);
  assert.equal(game.moves[2].forfeit, true);
  assert.equal(game.stats.w.forfeits, 1);
});

test('answers that are not possible moves never reach the umpire and are counted', async () => {
  const white = scripted('confused', [{ move: 'Nf3' }, { move: 'e2e5' }, { move: 'a1a3' }]);
  const easy = await playGame({ mode: 'easy', seed: 1, white, black: bot('random', 'b'), limits: { maxPlies: 1 } });
  // Three unusable answers lose the turn, on either rule set.
  assert.deepEqual(easy.turns[0].tries.map((attempt) => attempt.outcome), ['invalid', 'invalid', 'invalid', 'forfeit']);
  assert.match(easy.turns[0].tries[2].reason, /own pieces is in the way|cannot go/);
  assert.equal(easy.stats.w.invalid, 3);
  assert.equal(easy.stats.w.forfeits, 1);
  const hard = await playGame({ mode: 'hard', seed: 1, white: scripted('confused', []), black: bot('random', 'b'), limits: { maxPlies: 1 } });
  assert.deepEqual(hard.turns[0].tries.map((attempt) => attempt.outcome), ['invalid', 'invalid', 'invalid', 'forfeit']);
});

test('a resignation ends the game for the other side', async () => {
  const game = await playGame({ mode: 'easy', seed: 1, white: scripted('quitter', [{ action: 'resign' }]), black: bot('random', 'b') });
  assert.equal(game.outcome.reason, 'resign');
  assert.deepEqual(game.outcome.points, { w: 0, b: 1 });
});

test('a provider failure ends the game as an error without a score', async () => {
  const broken = { name: 'broken', act: async () => { throw new Error('server down'); } };
  const game = await playGame({ mode: 'easy', seed: 1, white: broken, black: bot('random', 'b') });
  assert.equal(game.outcome.reason, 'error');
  assert.equal(game.outcome.points, null);
  assert.match(game.error, /server down/);
});

test('a game without a mate is decided on material only past the margin', () => {
  const board = core.createInitialBoard();
  assert.deepEqual(scoreOutcome({ winner: null, reason: 'plyLimit', board }).points, { w: 0.5, b: 0.5 });
  board[0][3] = null; // Black's queen is gone.
  const decided = scoreOutcome({ winner: null, reason: 'plyLimit', board });
  assert.deepEqual(decided.points, { w: 0.75, b: 0.25 });
  assert.equal(decided.adjudicated, true);
  assert.deepEqual(scoreOutcome({ winner: null, reason: 'stalemate', board }).points, { w: 0.5, b: 0.5 });
  assert.deepEqual(scoreOutcome({ winner: 'b', reason: 'checkmate', board }).points, { w: 0, b: 1 });
});

test('the summary scores a player against each reference bot', () => {
  const game = (white, black, w, mode = 'easy') => ({
    id: `${white}-${black}-${w}`, mode, white: { name: white }, black: { name: black },
    outcome: { winner: w === 1 ? 'w' : w === 0 ? 'b' : null, reason: w === 0.5 ? 'stalemate' : 'checkmate', plies: 40, adjudicated: false, points: { w, b: 1 - w } },
    stats: { w: { turns: 20, illegal: 4, invalid: 1 }, b: { turns: 20 } },
  });
  const games = [game('m', 'random', 1), game('random', 'm', 0), game('m', 'hunter', 0.5), game('hunter', 'm', 0.5), game('m', 'tracker', 0), game('tracker', 'm', 1)];
  const players = [{ name: 'random', bot: 'random' }, { name: 'hunter', bot: 'hunter' }, { name: 'tracker', bot: 'tracker' }, { name: 'm', provider: 'openai', model: 'x' }];
  const summary = summarize(games, players);
  const row = summary.leaderboard.find((item) => item.name === 'm');
  assert.equal(row.versus.random.percent, 100);
  assert.equal(row.versus.hunter.percent, 50);
  assert.equal(row.versus.tracker.percent, 0);
  assert.equal(row.foggy, 50);
  assert.equal(row.kind, 'model');
  const ratings = fitRatings(games, players.map((player) => player.name));
  assert.equal(ratings.random, 500);
  assert.ok(ratings.tracker > ratings.m && ratings.m > ratings.random);
});

// A stand-in for a model as the benchmark calls one: it has no memory, so its answer depends only
// on what the turn hands it (what its seat can see, what it has been told, what it tried in this
// turn) and on the notes it left itself. It tries wrong moves and unusable answers often, so
// turns are lost and the umpire has to move. It writes down everything it was handed.
function forgetful(name) {
  let notes = '';
  const calls = [];
  return {
    name,
    calls,
    recall(text) {
      notes = text;
    },
    async act({ view, color, told, tries }) {
      const options = [];
      for (let from = 0; from < 64; from += 1) {
        for (let to = 0; to < 64; to += 1) {
          const intent = { from: { r: from >> 3, c: from & 7 }, to: { r: to >> 3, c: to & 7 }, promotion: null };
          if (bots.isPlausible(view.board, color, intent)) options.push(intent);
        }
      }
      const tried = new Set(tries.map((attempt) => attempt.move));
      const open = options.filter((intent) => !tried.has(moveText(intent)));
      const count = Number(notes.replace('call ', '')) || 0;
      calls.push({ told: JSON.stringify(told.map(({ at, ...rest }) => rest)), tries: JSON.stringify(tries.map((attempt) => [attempt.move, attempt.outcome])), notes, board: JSON.stringify(view.board) });
      notes = `call ${count + 1}`;
      const key = told.length * 7 + tries.length * 3 + count * 5;
      const usage = { in: 10, out: 2 };
      if (key % 6 === 0 || !open.length) return { move: 'zz', notes, usage };
      // A pawn that tries to take on a square where it sees nothing: mostly refused.
      const hopeful = open.filter((intent) => view.board[intent.from.r][intent.from.c].type === 'P' && intent.from.c !== intent.to.c);
      if (key % 3 === 1 && hopeful.length) return { intent: hopeful[key % hopeful.length], notes, usage };
      return { intent: open[key % open.length], notes, usage };
    },
  };
}

const COUNTS = ['turns', 'played', 'illegal', 'forfeits', 'invalid', 'umpireMoves', 'captures', 'checks'];
const counts = (game) => ['w', 'b'].map((color) => COUNTS.map((key) => game.stats[color][key]));
const shapes = (game) => game.turns.map((turn) => [turn.ply, turn.color, turn.tries.map((attempt) => [attempt.move, attempt.outcome, attempt.notes || ''])]);

for (const [label, mode, extra] of [['easy rules', 'easy', {}], ['hard rules', 'hard', {}], ['easy rules with the umpire moving for a player out of tries', 'easy', { outOfTries: 'umpire' }]]) {
  test(`a game carried on after its move limit was raised is the game it would have been in one go (${label})`, async () => {
    const limits = { maxPlies: 70, maxIllegalPerTurn: 2, maxInvalidPerTurn: 2, ...extra };
    const whole = [forgetful('a'), forgetful('b')];
    const full = await playGame({ mode, seed: 4, white: whole[0], black: whole[1], limits });
    const cut = await playGame({ mode, seed: 4, white: forgetful('a'), black: forgetful('b'), limits: { ...limits, maxPlies: 24 } });
    assert.equal(cut.outcome.reason, 'plyLimit');
    assert.equal(cutShort(cut, limits), true);
    assert.equal(cutShort(cut, { ...limits, maxPlies: 24 }), false);
    assert.ok(full.outcome.plies > 24, 'the game goes on past the old limit');

    const later = [forgetful('a'), forgetful('b')];
    const seen = [];
    const on = await playGame({
      mode, seed: 4, white: later[0], black: later[1], limits, resume: JSON.parse(JSON.stringify(cut)),
      onTurn: (turn, state) => seen.push(turn ? turn.ply : `picked up at ${state.log.length}`),
    });
    assert.deepEqual(on.moves, full.moves);
    assert.deepEqual(on.outcome, full.outcome);
    assert.deepEqual(shapes(on), shapes(full));
    assert.deepEqual(counts(on), counts(full));
    assert.deepEqual(['w', 'b'].map((color) => on.stats[color].calls), ['w', 'b'].map((color) => full.stats[color].calls));
    // The players were asked nothing about the first 24 plies, and from there on they were handed
    // exactly what they were handed in the game played in one go: the same story, the same notes.
    assert.equal(seen[0], 'picked up at 24');
    assert.equal(seen[1], 25);
    for (const seat of [0, 1]) {
      assert.ok(later[seat].calls.length > 0);
      assert.deepEqual(later[seat].calls, whole[seat].calls.slice(-later[seat].calls.length));
    }
    assert.equal(on.carriedOn.length, 1);
    assert.equal(on.carriedOn[0].ply, 24);
    assert.equal(on.carriedOn[0].why, 'limit');
    assert.equal(on.carriedOn[0].limitWas, 24);
    // The time on the game's clock is the time that was played, not the wait in between.
    assert.ok(on.finishedAt - on.startedAt >= cut.finishedAt - cut.startedAt);
    // What the test is worth: the stretch that was played again had refused moves and lost turns in it.
    const before = cut.turns.flatMap((turn) => turn.tries.map((attempt) => attempt.outcome));
    assert.ok(before.includes('invalid'));
    if (mode === 'easy') assert.ok(before.includes('illegal'));
    assert.ok(before.includes(extra.outOfTries === 'umpire' ? 'umpire' : 'forfeit'));
  });
}

test('a game cut off in the middle of a turn is carried on from the turn before', async () => {
  const limits = { maxPlies: 50, maxIllegalPerTurn: 3, maxInvalidPerTurn: 2 };
  const whole = [forgetful('a'), forgetful('b')];
  const full = await playGame({ mode: 'easy', seed: 9, white: whole[0], black: whole[1], limits });

  // Black's line goes dead after a refused move, some way into the game.
  const black = forgetful('b');
  let dead = false;
  const failing = {
    name: 'b',
    act: async (turn) => {
      if (!dead && turn.told.length > 20 && turn.tries.some((attempt) => attempt.outcome === 'illegal')) {
        dead = true;
        throw new Error('the line went dead');
      }
      return black.act(turn);
    },
  };
  const broken = await playGame({ mode: 'easy', seed: 9, white: forgetful('a'), black: failing, limits });
  assert.match(broken.error, /the line went dead/);
  const last = broken.turns[broken.turns.length - 1];
  assert.ok(last.tries.length > 0 && last.tries.every((attempt) => ['illegal', 'invalid'].includes(attempt.outcome)), 'the record ends with a turn that was not finished');
  assert.equal(finishedTurns(broken).length, broken.turns.length - 1);

  const on = await playGame({ mode: 'easy', seed: 9, white: forgetful('a'), black: forgetful('b'), limits, resume: JSON.parse(JSON.stringify(broken)) });
  assert.equal(on.error, null);
  assert.deepEqual(on.moves, full.moves);
  assert.deepEqual(on.outcome, full.outcome);
  assert.deepEqual(shapes(on), shapes(full));
  assert.deepEqual(counts(on), counts(full));
  assert.equal(on.carriedOn[0].ply, broken.turns.length - 1);
  assert.equal(on.carriedOn[0].why, 'stopped');
});

test('a record that does not fit the rules in force is not carried on', async () => {
  const limits = { maxPlies: 12, maxIllegalPerTurn: 2, maxInvalidPerTurn: 2 };
  const cut = await playGame({ mode: 'easy', seed: 4, white: forgetful('a'), black: forgetful('b'), limits });
  // A changed move in the record: the game would be carried on from a position that never was.
  const changed = JSON.parse(JSON.stringify(cut));
  const turn = changed.turns.find((one) => one.tries[one.tries.length - 1].outcome === 'played');
  turn.tries[turn.tries.length - 1].move = 'a1a8';
  await assert.rejects(
    playGame({ mode: 'easy', seed: 4, white: forgetful('a'), black: forgetful('b'), limits: { ...limits, maxPlies: 30 }, resume: changed }),
    (failure) => failure.carryOn === true && /could not carry the game on/.test(failure.message),
  );
  // Another number of tries per turn than the record was played with.
  const hasLostTurn = cut.turns.some((one) => one.tries.some((attempt) => attempt.by === 'umpire'));
  assert.ok(hasLostTurn);
  await assert.rejects(
    playGame({ mode: 'easy', seed: 4, white: forgetful('a'), black: forgetful('b'), limits: { ...limits, maxPlies: 30, maxIllegalPerTurn: 4, maxInvalidPerTurn: 4 }, resume: JSON.parse(JSON.stringify(cut)) }),
    (failure) => failure.carryOn === true,
  );
});

test('which games are decided on material is a setting of the run', () => {
  // White is a rook ahead and the game ended by the 50-move rule, by repetition or at the cap.
  const board = core.createInitialBoard();
  board[0][0] = null;
  const points = (reason, materialDecides) => scoreOutcome({ winner: null, reason, board, materialDecides }).points;
  // The rule of the first runs: every such game goes to the side that is ahead.
  for (const reason of ['plyLimit', 'fiftyMove', 'fivefold']) assert.deepEqual(points(reason, 'stopped'), { w: 0.75, b: 0.25 });
  assert.deepEqual(points('fiftyMove', undefined), { w: 0.75, b: 0.25 });
  // Only a game stopped at the cap: a draw by a rule of chess is a draw.
  assert.deepEqual(points('plyLimit', 'cap'), { w: 0.75, b: 0.25 });
  assert.deepEqual(points('fiftyMove', 'cap'), { w: 0.5, b: 0.5 });
  assert.deepEqual(points('fivefold', 'cap'), { w: 0.5, b: 0.5 });
  // Never: without a checkmate it is a draw, as in chess.
  for (const reason of ['plyLimit', 'fiftyMove', 'fivefold', 'stalemate']) {
    const scored = scoreOutcome({ winner: null, reason, board, materialDecides: 'never' });
    assert.deepEqual(scored.points, { w: 0.5, b: 0.5 });
    assert.equal(scored.adjudicated, false);
  }
  // A checkmate is a win under every setting.
  assert.deepEqual(scoreOutcome({ winner: 'b', reason: 'checkmate', board, materialDecides: 'never' }).points, { w: 0, b: 1 });
});

test('with no cap on its length a game is played until chess ends it, and without a mate it is a plain draw', async () => {
  const limits = { maxPlies: 0, materialDecides: 'never' };
  const ends = {};
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const game = await playGame({ mode: 'easy', seed, white: bot('random', `a${seed}`), black: bot('random', `b${seed}`), limits });
    assert.equal(game.error, null);
    assert.notEqual(game.outcome.reason, 'plyLimit');
    assert.equal(game.outcome.adjudicated, false);
    const { w, b } = game.outcome.points;
    assert.ok((w === 1 && b === 0) || (w === 0 && b === 1) || (w === 0.5 && b === 0.5), `${w}-${b} is a result of chess`);
    if (!game.outcome.winner) assert.deepEqual(game.outcome.points, { w: 0.5, b: 0.5 });
    ends[game.outcome.reason] = (ends[game.outcome.reason] || 0) + 1;
  }
  // The stand-in for a model that loses turns and gets moves from the umpire ends too: a lost
  // turn counts towards the 50-move rule and repeats the position.
  const odd = await playGame({ mode: 'easy', seed: 3, white: forgetful('a'), black: forgetful('b'), limits: { ...limits, maxIllegalPerTurn: 2, maxInvalidPerTurn: 2 } });
  assert.equal(odd.error, null);
  assert.notEqual(odd.outcome.reason, 'plyLimit');
  assert.equal(odd.outcome.adjudicated, false);
});

test('with no limit on attempts a player chooses again until a move is legal, and no turn is lost', async () => {
  const limits = { maxPlies: 2, maxIllegalPerTurn: 0, outOfTries: 'interrupt' };
  // Seven pawn captures onto empty squares, all illegal, then a legal move.
  const wrong = ['a2b3', 'b2a3', 'b2c3', 'c2b3', 'c2d3', 'd2c3', 'd2e3'];
  const handed = [];
  const white = scripted('patient', [...wrong.map((move) => ({ move })), { move: 'e2e4' }]);
  const watching = { name: 'patient', act: async (turn) => { handed.push({ illegalLeft: turn.illegalLeft, tries: turn.tries.length }); return white.act(turn); } };
  const game = await playGame({ mode: 'easy', seed: 1, white: watching, black: scripted('quiet', [{ move: 'a7a6' }]), limits });
  assert.equal(game.error, null);
  assert.deepEqual(game.turns[0].tries.map((attempt) => attempt.outcome), [...wrong.map(() => 'illegal'), 'played']);
  assert.equal(game.stats.w.illegal, 7);
  assert.equal(game.stats.w.forfeits, 0);
  assert.equal(game.stats.w.umpireMoves, 0);
  assert.equal(game.moves[0].san, 'e4');
  assert.ok(handed.every((turn) => turn.illegalLeft === null), 'the player is not handed a number of attempts left');
});

test('with no limit on attempts a move that was illegal in the turn cannot be tried again, and a model with no usable answer stops the game without a result', async () => {
  const limits = { maxPlies: 4, maxIllegalPerTurn: 0, maxInvalidPerTurn: 3, outOfTries: 'interrupt' };
  // The same illegal capture over and over: the second time on it is an unusable answer.
  const stuck = scripted('stuck', [], { move: 'a2b3' });
  const game = await playGame({ mode: 'easy', seed: 1, white: stuck, black: scripted('quiet', [{ move: 'a7a6' }]), limits });
  assert.match(game.error, /^stuck: no usable answer in 3 tries in one turn \(ply 1\)/);
  assert.equal(game.outcome.points, null);
  assert.deepEqual(game.turns[0].tries.map((attempt) => attempt.outcome), ['illegal', 'invalid', 'invalid', 'invalid']);
  assert.match(game.turns[0].tries[1].reason, /a2b3 was illegal earlier in this turn/);
  assert.equal(game.stats.w.forfeits, 0);
  assert.equal(game.moves.length, 0, 'nothing happened on the board');
  // The game is carried on later, from the turn before the one that failed.
  const on = await playGame({ mode: 'easy', seed: 1, white: scripted('stuck', [{ move: 'e2e4' }, { move: 'd2d4' }]), black: scripted('quiet', [{ move: 'a7a6' }, { move: 'a6a5' }]), limits, resume: JSON.parse(JSON.stringify(game)) });
  assert.equal(on.error, null);
  assert.deepEqual(on.moves.map((move) => move.san), ['e4', 'a6', 'd4', 'a5']);
  // The stand-in without a memory plays a whole game this way: no lost turn, no move by the umpire.
  const whole = await playGame({ mode: 'easy', seed: 6, white: forgetful('a'), black: forgetful('b'), limits: { maxPlies: 0, materialDecides: 'never', maxIllegalPerTurn: 0, maxInvalidPerTurn: 50, outOfTries: 'interrupt' } });
  assert.equal(whole.error, null);
  const outcomes = new Set(whole.turns.flatMap((turn) => turn.tries.map((attempt) => attempt.outcome)));
  assert.ok(outcomes.has('illegal') && outcomes.has('played'));
  assert.ok(!outcomes.has('forfeit') && !outcomes.has('umpire'));
  assert.equal(whole.outcome.plies, whole.turns.length);
});

test('with no limit on unusable answers a player is told what was wrong and asked again, and the game goes on', async () => {
  const limits = { maxPlies: 2, maxIllegalPerTurn: 0, maxInvalidPerTurn: 0, outOfTries: 'interrupt' };
  // Five answers that cannot be used (no move, one square, a list), then a legal move.
  const junk = ['', 'h8', 'e4', 'e2e4, d2d4', 'e2'];
  const handed = [];
  const white = scripted('sloppy', [...junk.map((move) => ({ move })), { move: 'e2e4' }]);
  const watching = { name: 'sloppy', act: async (turn) => { handed.push(turn.invalidLeft); return white.act(turn); } };
  const game = await playGame({ mode: 'easy', seed: 1, white: watching, black: scripted('quiet', [{ move: 'a7a6' }]), limits });
  assert.equal(game.error, null);
  assert.deepEqual(game.turns[0].tries.map((attempt) => attempt.outcome), [...junk.map(() => 'invalid'), 'played']);
  assert.equal(game.stats.w.invalid, 5);
  assert.equal(game.stats.w.forfeits, 0);
  assert.equal(game.moves[0].san, 'e4');
  assert.ok(handed.every((left) => left === null), 'the player is not handed a number of answers left');
  const text = systemPrompt({ color: 'w', mode: 'easy', limits: { ...DEFAULT_LIMITS, ...limits } });
  assert.doesNotMatch(text, /such answers in one turn/);
});
