import test from 'node:test';
import assert from 'node:assert/strict';

import { rl } from '../lib/engine.mjs';
import { buildPrompt, readReply, storyLines, systemPrompt } from '../lib/prompt.mjs';
import { DEFAULT_LIMITS } from '../lib/match.mjs';

test('readReply takes the last MOVE line and ignores moves mentioned in the reasoning', () => {
  assert.deepEqual(readReply('I could play e2e4.\nMy move: g1f3 maybe.\nNOTES: pawn on d5?\nMOVE: d2d4'), { move: 'd2d4', notes: 'pawn on d5?' });
  assert.equal(readReply('MOVE: e7e8=N').move, 'e7e8n');
  assert.equal(readReply('**MOVE:** `e2-e4`').move, 'e2e4');
  assert.equal(readReply('MOVE: a1a2\nwait\nMOVE: b1c3').move, 'b1c3');
  assert.equal(readReply('MOVE: resign').action, 'resign');
});

test('readReply returns no move when the answer never reaches a MOVE line', () => {
  assert.equal(readReply('Let me think about e2e4 and then perhaps move: Bc6 or Bxa8').move, '');
  assert.equal(readReply('MOVE: Nf3').move, 'Nf3');
  assert.equal(readReply('').move, '');
});

function playedState(hardMode, moves) {
  const state = rl.createRoomState('T', { hardMode });
  rl.assignPlayer(state, 'w', 'W', () => '');
  rl.assignPlayer(state, 'b', 'B', () => '');
  const told = { w: [], b: [] };
  const seen = { w: 0, b: 0 };
  const collect = () => {
    for (const color of ['w', 'b']) {
      for (const event of rl.createView(state, { role: 'player', color }).events) {
        if (event.id > seen[color]) {
          told[color].push(event);
          seen[color] = event.id;
        }
      }
    }
  };
  collect();
  const sq = (name) => ({ r: 8 - Number(name[1]), c: 'abcdefgh'.indexOf(name[0]) });
  for (const move of moves) {
    rl.applyMove(state, rl.getPlayerByColor(state, state.turn), { from: sq(move.slice(0, 2)), to: sq(move.slice(2, 4)) });
    collect();
  }
  return { state, told };
}

test('the story tells each side only what the umpire told it', () => {
  // 1. e4 d5 2. exd5, then Black tries a pawn capture on an empty square and takes back with the queen.
  const { told } = playedState(false, ['e2e4', 'd7d5', 'e4d5', 'c7b6', 'd8d5']);
  const white = storyLines(told.w, 'w').lines;
  const black = storyLines(told.b, 'b').lines;
  assert.deepEqual(white, [
    '1. You: e2e4 played (e4).',
    '1. Opponent: moved.',
    '2. You: e4d5 played (exd5). You captured something on d5.',
    '2. Opponent: attempted an illegal move, then moved. Your pawn on d5 was captured.',
  ]);
  assert.deepEqual(black, [
    '1. Opponent: moved.',
    '1. You: d7d5 played (d5).',
    '2. Opponent: moved. Your pawn on d5 was captured.',
    '2. You: c7b6 illegal. d8d5 played (Qxd5). You captured something on d5.',
  ]);
});

test('on hard rules an illegal move is a lost turn in the story', () => {
  const { told } = playedState(true, ['e2e4', 'c7b6', 'd2d4']);
  assert.equal(storyLines(told.b, 'b').lines[1], '1. You: c7b6 illegal: you lost the turn.');
  assert.equal(storyLines(told.w, 'w').lines[1], '1. Opponent: attempted an illegal move and lost the turn.');
});

test('the prompt never shows an enemy piece', () => {
  const { state, told } = playedState(false, ['e2e4', 'd7d5']);
  const view = rl.createView(state, { role: 'player', color: 'w' });
  const prompt = buildPrompt({ view, color: 'w', mode: 'easy', told: told.w, tries: [], limits: DEFAULT_LIMITS, illegalLeft: 5 });
  const text = `${prompt.stable.join('\n')}\n${prompt.volatile}`;
  assert.match(text, /4 \. \. \. \. P \. \. \./);
  assert.match(text, /5 \. \. \. \. \. \. \. \./);
  assert.ok(!/d7|d5 played/.test(text));
  assert.match(text, /pawn e4: e5 \| capture only: d5 f5/);
});

test('after an illegal move the next message says so first, names the move, and leaves it out of the list', () => {
  // 1. e4 d5 2. exd5, then Black tries c7b6: a pawn capture on an empty square. It stays Black's turn.
  const { state, told } = playedState(false, ['e2e4', 'd7d5', 'e4d5', 'c7b6']);
  assert.equal(state.turn, 'b');
  const view = rl.createView(state, { role: 'player', color: 'b' });
  const limits = { ...DEFAULT_LIMITS, maxIllegalPerTurn: 5 };
  const first = buildPrompt({ view, color: 'b', mode: 'easy', told: told.b, tries: [{ move: 'c7b6', outcome: 'illegal' }], limits, illegalLeft: 4, invalidLeft: 3 });
  assert.ok(first.volatile.startsWith('ILLEGAL MOVE. The umpire refused c7b6: it is not legal in the real position. Nothing changed on the board and it is still your turn. Choose a different move.\n'
    + 'Illegal so far this turn: c7b6. You have 4 of your 5 attempts left: if they are all illegal too, you lose the turn.\n'));
  assert.match(first.volatile, /the moves that were illegal this turn are left out/);
  assert.match(first.volatile, /pawn c7: c6 c5 \| capture only: d6\n/);
  // The record of the game does not change inside a turn, so a provider can keep it cached.
  assert.equal(first.stable[first.stable.length - 1], '2. Opponent: moved. Your pawn on d5 was captured.');

  const tries = ['c7b6', 'c7d6', 'e7d6', 'e7f6'].map((move) => ({ move, outcome: 'illegal' }));
  const last = buildPrompt({ view, color: 'b', mode: 'easy', told: told.b, tries, limits, illegalLeft: 1, invalidLeft: 3 });
  assert.match(last.volatile, /^ILLEGAL MOVE\. The umpire refused e7f6:/);
  assert.match(last.volatile, /Illegal so far this turn: c7b6, c7d6, e7d6, e7f6\. This is your last attempt of the 5: if it is illegal too, you lose the turn\./);
  assert.match(last.volatile, /pawn c7: c6 c5\n/);
  assert.match(last.volatile, /pawn e7: e6 e5\n/);
});

test('an answer that is not a move is answered with what was wrong, and the player is asked again', () => {
  const { state, told } = playedState(false, ['e2e4']);
  const view = rl.createView(state, { role: 'player', color: 'b' });
  const tries = [{ move: 'Nf9', outcome: 'invalid', reason: 'that is not a move: answer with two squares, like e2e4' }];
  const prompt = buildPrompt({ view, color: 'b', mode: 'easy', told: told.b, tries, limits: DEFAULT_LIMITS, illegalLeft: 5, invalidLeft: 2 });
  assert.ok(prompt.volatile.startsWith('YOUR ANSWER COULD NOT BE USED: that is not a move: answer with two squares, like e2e4. Nothing changed on the board and it is still your turn. Answer with one of the moves listed below.\n'
    + 'You can give 2 more answers like that this turn before the turn ends without a move of yours.\n'));
  assert.doesNotMatch(prompt.volatile, /Illegal so far this turn/);
});

test('the rules say what an illegal move is, what happens after one, and that nothing is remembered between turns', () => {
  const rules = systemPrompt({ color: 'b', mode: 'easy', limits: { ...DEFAULT_LIMITS, maxIllegalPerTurn: 5, maxPlies: 100 }, useNotes: true });
  assert.match(rules, /You are playing a game of Blendchess as BLACK\./);
  assert.match(rules, /You are told that the move was illegal, and you choose a different move\./);
  assert.match(rules, /You have 5 attempts per turn\. If all 5 are illegal, you lose the turn/);
  assert.match(rules, /WHY A MOVE CAN BE ILLEGAL/);
  assert.match(rules, /you remember nothing of your earlier turns/);
  assert.match(rules, /The game stops after 50 moves by each side/);
});

test('the rules of a run with no cap and plain draws say so, and say nothing of a decision on material', () => {
  const rules = systemPrompt({ color: 'w', mode: 'easy', limits: { ...DEFAULT_LIMITS, maxPlies: 0, materialDecides: 'never' }, useNotes: true });
  assert.match(rules, /The game is also a draw when 50 moves by each side have passed with no capture and no pawn move/);
  assert.match(rules, /There is no other limit on the length of a game/);
  assert.match(rules, /A win is 1 point, a draw is half a point, a loss is nothing\. Being ahead on material is worth nothing by itself/);
  assert.doesNotMatch(rules, /The game stops after/);
  assert.doesNotMatch(rules, /decided on material|three quarters/);
  // A cap with plain draws, and a cap where only the cap is decided on material.
  const capped = systemPrompt({ color: 'w', mode: 'easy', limits: { ...DEFAULT_LIMITS, maxPlies: 400, materialDecides: 'never' }, useNotes: true });
  assert.match(capped, /A game that has not ended after 200 moves by each side is stopped and is a draw\./);
  assert.doesNotMatch(capped, /decided on material/);
  const guard = systemPrompt({ color: 'w', mode: 'easy', limits: { ...DEFAULT_LIMITS, maxPlies: 400, materialDecides: 'cap' }, useNotes: true });
  assert.match(guard, /A game that has not ended after 200 moves by each side is stopped and decided on material/);
  assert.match(guard, /The game is also a draw when 50 moves/);
  assert.doesNotMatch(guard, /worth nothing by itself/);
  // The rules of the earlier runs read as they did.
  const old = systemPrompt({ color: 'w', mode: 'easy', limits: { ...DEFAULT_LIMITS, maxPlies: 100 }, useNotes: true });
  assert.match(old, /The game stops after 50 moves by each side \(a lost turn counts as a move\)\. It also stops on the 50-move rule/);
  assert.match(old, /A game that stops in one of these ways is decided on material/);
});

test('the rules and the message of a turn with no limit on attempts name no number and no lost turn', () => {
  const limits = { ...DEFAULT_LIMITS, maxPlies: 0, materialDecides: 'never', maxIllegalPerTurn: 0, outOfTries: 'interrupt' };
  const rules = systemPrompt({ color: 'w', mode: 'easy', limits, useNotes: true });
  assert.match(rules, /There is no limit on attempts: you choose again until a move is legal\. At least one of the listed moves always is\./);
  assert.match(rules, /never reaches the umpire\. You are told what was wrong and asked again\.\n/);
  assert.doesNotMatch(rules, /attempts per turn|lose the turn|lost turn|random legal move|such answers in one turn/);

  const state = rl.createRoomState('TEST', { hardMode: false });
  rl.assignPlayer(state, 'white', 'a', () => '');
  rl.assignPlayer(state, 'black', 'b', () => '');
  const view = rl.createView(state, { role: 'player', color: 'w' });
  const tries = [{ move: 'a2b3', outcome: 'illegal' }, { move: 'b2c3', outcome: 'illegal' }];
  const prompt = buildPrompt({ view, color: 'w', mode: 'easy', told: view.events, tries, limits, illegalLeft: null, invalidLeft: 3 });
  assert.match(prompt.volatile, /ILLEGAL MOVE\. The umpire refused b2c3/);
  assert.match(prompt.volatile, /Illegal so far this turn: a2b3, b2c3\. They are off the list below\. Choose again until a move is legal\./);
  assert.doesNotMatch(prompt.volatile, /attempts left|last attempt|lose the turn/);
  const unusable = buildPrompt({ view, color: 'w', mode: 'easy', told: view.events, tries: [{ move: 'zz', outcome: 'invalid', reason: 'that is not a move: answer with two squares, like e2e4' }], limits, illegalLeft: null, invalidLeft: 2 });
  assert.match(unusable.volatile, /YOUR ANSWER COULD NOT BE USED/);
  assert.doesNotMatch(unusable.volatile, /before the turn ends/);
});
