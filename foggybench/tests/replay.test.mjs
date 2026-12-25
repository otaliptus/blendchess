// The terminal replay: positions rebuilt from a game file, and the board as text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';

import { positionsOf, boardText, turnText, headerText, replayGame } from '../lib/replay.mjs';

const ply = (color, from, to, extra = {}) => ({ color, san: '', from, to, promotion: '', capture: '', forfeit: false, ...extra });
const GAME = {
  id: 'easy__a__b__1',
  mode: 'easy',
  white: { name: 'a' },
  black: { name: 'b' },
  outcome: { winner: 'w', reason: 'plyLimit', adjudicated: true, points: { w: 0.75, b: 0.25 } },
  moves: [
    ply('w', 'e2', 'e4', { san: 'e4' }),
    ply('b', 'd7', 'd5', { san: 'd5' }),
    ply('w', 'e4', 'd5', { san: 'exd5', capture: 'd5' }),
    ply('b', 'e8', 'e8', { san: '--', forfeit: true }),
    ply('w', 'g1', 'f3', { san: 'Nf3' }),
  ],
  turns: [
    { ply: 1, color: 'w', tries: [{ move: 'e2e4', outcome: 'played', san: 'e4', notes: 'nothing known yet' }] },
    { ply: 2, color: 'b', tries: [{ move: 'd7d5', outcome: 'played', san: 'd5' }] },
    { ply: 3, color: 'w', tries: [{ move: 'e4e5', outcome: 'illegal' }, { move: 'e4d5', outcome: 'played', san: 'exd5' }] },
    { ply: 4, color: 'b', tries: [{ move: '', outcome: 'invalid', late: true }, { move: '', outcome: 'forfeit', by: 'umpire' }] },
    { ply: 5, color: 'w', tries: [{ move: 'g1f3', outcome: 'played', san: 'Nf3' }] },
  ],
};

test('replay: one position per ply, a lost turn leaves the board as it was', () => {
  const positions = positionsOf(GAME);
  assert.equal(positions.length, GAME.moves.length + 1);
  assert.equal(positions[3].board[3][3].color, 'w', 'the white pawn stands on d5 after the capture');
  assert.equal(positions[4].board, positions[3].board, 'nothing moves on a lost turn');
  assert.equal(positions[5].board[5][5].type, 'N');
});

test('replay: the board as text, whole and as one player saw it', () => {
  const positions = positionsOf(GAME);
  const whole = boardText(positions[3], { view: 'all', index: 3, color: false }).split('\n');
  assert.equal(whole.length, 9);
  assert.equal(whole[3], '5  · · · ♙ · · · ·');
  assert.equal(whole[8], '   a b c d e f g h');
  const black = boardText(positions[3], { view: 'b', index: 3, color: false }).split('\n');
  assert.equal(black[3], '5  ░ ░ ░ ░ ░ ░ ░ ░', 'Black does not see the pawn that took on d5');
  assert.equal(black[0], '8  ♜ ♞ ♝ ♛ ♚ ♝ ♞ ♜');
  assert.ok(!black.join('').includes('♙'));
});

test('replay: the text of a turn names illegal moves, late answers and lost turns', () => {
  assert.match(headerText(GAME), /a \(White\) vs b \(Black\) · easy rules · ¾-¼, stopped at the longest allowed length \(decided on material\)/);
  assert.match(turnText(GAME, 0), /^START\. Easy rules/);
  assert.match(turnText(GAME, 1), /1\. a \(White\)\n {3}e2e4 played \(e4\)\n {3}Notes: nothing known yet/);
  assert.match(turnText(GAME, 3), /e4e5 illegal\n {3}e4d5 played \(exd5\)/);
  assert.match(turnText(GAME, 4), /2\.\.\. b \(Black\)\n {3}no answer inside the time limit\n {3}out of attempts: turn lost/);
});

test('replay: without a terminal the whole game is printed, one board per ply', async () => {
  let text = '';
  const out = new Writable({ write(chunk, _encoding, done) { text += chunk; done(); } });
  await replayGame(GAME, { out, input: { isTTY: false } });
  assert.equal(text.match(/^ply \d+ of 5 · whole board$/gm).length, 6);
  assert.ok(!text.includes('\x1b['), 'no colour codes outside a terminal');
});
