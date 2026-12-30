// The umpire's side of the bench, with stand-in players: no container is started and no model is asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { create, load, nextUp, play, readMove, schedule, Trouble } from '../game.mjs';
import { codexResent, noNotices } from '../harness.mjs';

const core = createRequire(import.meta.url)('../../chess-core.js');
const square = (p) => `${'abcdefgh'[p.c]}${8 - p.r}`;
const temp = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foggybench-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'game');
};
const A = { name: 'a', harness: 'x' };
const B = { name: 'b', harness: 'x' };

test('a whole game: one session per side, rules once, and nothing said about the other side\'s moves', async (t) => {
  const dir = temp(t);
  create(dir, 'a__b', A, B);
  const got = { w: [], b: [] };
  const sessions = { w: new Set(), b: new Set() };
  const ask = async (player, seat, session, text) => {
    const { state } = load(dir);
    const color = state.turn;
    got[color].push(text);
    sessions[color].add(session);
    const legal = core.generateLegalMoves(state.board, color, state.enPassant);
    const m = legal[Math.floor(Math.random() * legal.length)];
    const wild = Math.random();
    return { text: wild < 0.1 ? 'I am not sure.' : wild < 0.2 ? 'MOVE: a1h8' : `Hm.\nMOVE: ${square(m.from)}${square(m.to)}`, session: `session-${color}`, ms: 1 };
  };
  const game = await play(dir, { minutes: 10, ask });
  assert.equal(game.result.w + game.result.b, 1);
  for (const color of ['w', 'b']) {
    assert.deepEqual([...sessions[color]], [null, `session-${color}`]);
    assert.equal(got[color].filter((text) => text.includes('You are playing a game of Blendchess')).length, 1);
    // The only squares in a message are the player's own moves, captures, and what was wrong with its own answer.
    for (const text of got[color].slice(1)) {
      for (const line of text.split('\n').filter((l) => /opponent/i.test(l))) assert.doesNotMatch(line, /[a-h][1-8]/);
    }
  }
});

test('each side is told what the rules promise it, and only that', async (t) => {
  const dir = temp(t);
  create(dir, 'a__b', A, B);
  const plan = { w: ['e2e4', 'd1h5', 'h5g6', 'resign'], b: ['f7f5', 'a7a6', 'a8a3', 'g7g6', 'h7g6'] };
  const got = { w: [], b: [] };
  const game = await play(dir, { minutes: 10, ask: async (player, seat, session, text) => {
    const color = player.name === 'a' ? 'w' : 'b';
    got[color].push(text.split('Your pieces:')[0].split('\n').filter((l) => /^(Your|You) .*\.$|^[a-h][1-8].*illegal/.test(l) && !l.startsWith('You are playing') && !l.startsWith('You are told')));
    return { text: `MOVE: ${plan[color].shift()}`, session: 's', ms: 1 };
  } });
  assert.deepEqual(got.b.slice(1), [
    ['Your move f7f5 was played.', 'Your opponent moved.', 'You are in check: along the diagonal.'],
    ['a7a6 is illegal. It is still your turn.'],
    ['Your rook on a8 cannot move to a3. It is still your turn.'],
    ['Your move g7g6 was played.', 'Your opponent moved.', 'Your pawn on g6 was captured.', 'You are in check: along the diagonal.'],
  ]);
  assert.deepEqual(got.w.slice(1), [
    ['Your move e2e4 was played.', 'Your opponent moved.'],
    ['Your move d1h5 was played.', 'Your opponent attempted an illegal move.', 'Your opponent moved.'],
    ['Your move h5g6 was played.', 'You captured something on g6.', 'Your opponent moved.', 'Your queen on g6 was captured.'],
  ]);
  assert.deepEqual(game.result, { w: 0, b: 1, how: 'resign' });
});

test('no answer in time loses; a service that fails does not, and the message goes out again to the session as it was', async (t) => {
  const dir = temp(t);
  create(dir, 'a__b', A, B);
  const texts = [];
  let fail = true;
  const ask = async (player, seat, session, text) => {
    texts.push(text);
    mkdirSync(seat, { recursive: true });
    const log = path.join(seat, 'session.txt');
    const before = existsSync(log) ? readFileSync(log, 'utf8') : '';
    writeFileSync(log, `${before}${player.name}\n`);
    if (player.name === 'a') return { text: 'MOVE: e2e4', session: 's', ms: 1 };
    assert.equal(before, '', 'the failed message is still in the session');
    if (fail) return { text: '', failed: 'Request blocked.', ms: 1 };
    return { text: '', failed: 'no result', late: true, ms: 600_000 };
  };
  await assert.rejects(play(dir, { minutes: 10, ask }), Trouble);
  assert.equal(load(dir).result, null);
  assert.equal(load(dir).state.log.length, 1);
  fail = false;
  const game = await play(dir, { minutes: 10, ask });
  assert.equal(texts[1], texts[2]);
  assert.deepEqual(game.result, { w: 1, b: 0, how: 'timeout' });
});

test('a run that was cut off while a player was thinking asks again from the session as it was', async (t) => {
  const dir = temp(t);
  create(dir, 'a__b', A, B);
  const seat = path.join(dir, 'white', 'session.txt');
  const never = play(dir, { minutes: 10, ask: async () => {
    writeFileSync(seat, 'half a turn');
    return new Promise(() => {});
  } });
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  void never;
  assert.equal(load(dir).asking, 'w');
  const game = await play(dir, { minutes: 10, ask: async () => {
    assert.equal(existsSync(seat), false);
    return { text: 'MOVE: resign', session: 's', ms: 1 };
  } });
  assert.deepEqual(game.result, { w: 0, b: 1, how: 'resign' });
});

test('a Codex answer whose request had to be sent again is told from one that is only slow', (t) => {
  const home = temp(t);
  const dir = path.join(home, '.codex/sessions/2026/12/29');
  mkdirSync(dir, { recursive: true });
  const count = (n) => ({ type: 'token_count', info: { total_token_usage: { output_tokens: n } } });
  const start = { type: 'task_started' };
  const write = (...payloads) => writeFileSync(path.join(dir, 'a.jsonl'), payloads.map((payload) => JSON.stringify({ type: 'event_msg', payload })).join('\n'));
  write(start, count(50), start);
  assert.equal(codexResent(home), false);
  write(start, count(50), start, count(50));
  assert.equal(codexResent(home), true);
  write(start, count(50), start, count(50), count(90), start);
  assert.equal(codexResent(home), false);
});

test('Antigravity cannot leave its notices in a session', (t) => {
  const home = path.dirname(temp(t));
  const dir = path.join(home, '.gemini/antigravity-cli/brain/s1/.system_generated/messages');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'old.json'), '{}');
  noNotices(home, 's1');
  assert.deepEqual(readdirSync(dir), []);
  assert.throws(() => writeFileSync(path.join(dir, 'new.json'), '{}'), /EACCES/);
  noNotices(home, 's1');
  assert.equal(statSync(dir).mode & 0o777, 0o555);
});

test('players join one at a time, each only when every game before is finished', () => {
  const players = ['a', 'b', 'c', 'd'].map((name) => ({ name }));
  const queue = schedule({ players, start: 2 });
  assert.equal(queue.length, 12);
  const rounds = [];
  while (queue.length) {
    const playing = [];
    for (let next = nextUp(queue, playing, 0); next >= 0; next = nextUp(queue, playing, 0)) playing.push(...queue.splice(next, 1));
    rounds.push(playing.map((game) => game.id).sort());
    if (rounds.length === 2) {
      // One game of this round rests: the next player waits for it.
      const [resting] = playing;
      assert.equal(nextUp([...queue, { ...resting, rest: 100 }], [], 50), -1);
      assert.equal([...queue, { ...resting, rest: 100 }][nextUp([...queue, { ...resting, rest: 100 }], [], 100)].id, resting.id);
    }
  }
  assert.deepEqual(rounds, [['a__b', 'b__a'], ['a__c', 'b__c', 'c__a', 'c__b'], ['a__d', 'b__d', 'c__d', 'd__a', 'd__b', 'd__c']]);
  assert.equal(schedule({ players }).every((game) => game.among === 4), true);
});

test('reading a move', () => {
  assert.deepEqual(readMove('MOVE: e2e4\nno\n**MOVE: e7e8n**'), { from: { r: 1, c: 4 }, to: { r: 0, c: 4 }, promotion: 'N' });
  assert.equal(readMove('MOVE: resign'), 'resign');
  assert.equal(readMove('e2e4'), null);
});
