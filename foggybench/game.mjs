// One game of Blendchess between two seats. The umpire is the game's own room logic, on this machine; a player only
// ever gets text: the rules once, then after every move what the umpire says to that side and its own pieces.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const core = require('../chess-core.js');
const protocol = require('../shared/protocol.js');
require('../shared/engine-facade.js');
const rl = require('../shared/room-logic.js');

const NAMES = { P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king' };
const square = (p) => `${'abcdefgh'[p.c]}${8 - p.r}`;
const place = (s) => ({ r: 8 - Number(s[1]), c: 'abcdefgh'.indexOf(s[0]) });

export const rules = (color, minutes) => `You are playing a game of Blendchess as ${color === 'w' ? 'WHITE' : 'BLACK'}. Blendchess is chess in which each player sees only their own pieces (also known as Kriegspiel). An umpire sees the whole board, plays your moves and refuses the illegal ones. The whole game is played in this conversation: every message is from the umpire, and every reply of yours is a move.

- The pieces, the starting position and the rules are those of chess, with castling, en passant and promotion.
- You are told that your opponent has moved, never which piece or where. You are told every capture and its square. If you lost a piece you are told which one; if you took one you are not told what it was.
- You are told when you are in check, and from which direction: file, rank, diagonal or knight. Your opponent is not told that they gave check.
- If your move is illegal on the real board, nothing changes and you choose another, as often as you need. You are not told why it was illegal: a hidden piece may be in the way, a pawn may have nothing to capture, or your king would be in check. Each side is told when the other attempts an illegal move, but not which move.
- Checkmate wins. Stalemate, insufficient material, 50 moves by each side without a capture or pawn move, and the same position five times are draws. A win is 1 point, a draw half a point, a loss 0.
- Each reply has to arrive within ${minutes} minutes. If it does not, you lose the game.

End every reply with one line with your move as start square and end square, for example:
MOVE: e2e4
For castling give the king's move (e1g1). A pawn that reaches the last rank becomes a queen unless you add r, b or n (e7e8n). "MOVE: resign" gives up the game.`;

function say(event, color) {
  const mine = event.color === color;
  if (event.kind === 'move') return mine ? `Your move ${square(event.from)}${square(event.to)} was played.` : 'Your opponent moved.';
  if (event.kind === 'illegal') return mine ? `${event.fromSquare || square(event.from)}${event.toSquare || square(event.to)} is illegal. It is still your turn.` : 'Your opponent attempted an illegal move.';
  if (event.kind === 'capture') return mine ? `You captured something on ${event.square}.` : `Your ${NAMES[event.piece]} on ${event.square} was captured.`;
  if (event.kind === 'check' && mine) return `You are in check: ${event.directions.map((d) => (d === 'knight' ? 'from a knight' : `along the ${d}`)).join(' and ')}.`;
  return '';
}

const view = (game, color) => rl.createView(game.state, { role: 'player', color });

// Whatever the umpire has said since the last time goes into each side's next message.
function listen(game) {
  if (game.state.gameOver) return;
  for (const color of ['w', 'b']) {
    for (const event of view(game, color).events) {
      if (event.id <= game.heard[color]) continue;
      game.heard[color] = event.id;
      const line = say(event, color);
      if (line) game.inbox[color].push(line);
    }
  }
}

function message(game, color, minutes) {
  const board = view(game, color).board.map((row, r) => `${8 - r} ${row.map((p) => (p ? p.type : '.')).join(' ')}`);
  return [...(game.players[color].session ? [] : [rules(color, minutes), '']), ...game.inbox[color], '', 'Your pieces:', ...board, '  a b c d e f g h', '', 'Your move.'].join('\n').trim();
}

export function readMove(text) {
  const found = [...String(text).matchAll(/MOVE:[\s*`]*(resign|([a-h][1-8])\s*-?\s*([a-h][1-8])\s*=?\s*([qrbn])?)/gi)].at(-1);
  if (!found) return null;
  if (!found[2]) return 'resign';
  return { from: place(found[2].toLowerCase()), to: place(found[3].toLowerCase()), promotion: found[4] ? found[4].toUpperCase() : null };
}

const file = (dir) => path.join(dir, 'game.json');
export const load = (dir) => (existsSync(file(dir)) ? JSON.parse(readFileSync(file(dir), 'utf8')) : null);
function save(dir, game) {
  writeFileSync(`${file(dir)}.new`, JSON.stringify(game));
  renameSync(`${file(dir)}.new`, file(dir));
}

export function create(dir, id, white, black) {
  const state = rl.createRoomState('BENCH');
  rl.assignPlayer(state, 'white', white.name, () => '');
  rl.assignPlayer(state, 'black', black.name, () => '');
  const game = { id, players: { w: { ...white, session: null }, b: { ...black, session: null } }, state, heard: { w: 0, b: 0 }, inbox: { w: [], b: [] }, replies: [], asking: null, result: null };
  mkdirSync(dir, { recursive: true });
  listen(game);
  save(dir, game);
  return game;
}

// The seat as it was before the message, so that a message that got no answer (a service that blocks or limits the
// request, a stopped run) can be sent again without the session having seen it twice.
const mirror = (from, to) => {
  mkdirSync(from, { recursive: true });
  execFileSync('rsync', ['-a', '--delete', `${from}/`, `${to}/`]);
};

export class Trouble extends Error {}

// Everybody meets everybody twice, once with each colour. The first "start" players begin together; after that one
// player joins at a time, and plays everybody who is already there. "among" is how many players there are by then.
export function schedule({ players, start = players.length, pairs }) {
  const games = [];
  players.forEach((white, i) => players.forEach((black, j) => {
    if (i === j || (pairs && !pairs.some(([a, b]) => a === white.name && b === black.name))) return;
    games.push({ id: `${white.name}__${black.name}`, white, black, rest: 0, among: Math.max(start, i + 1, j + 1) });
  }));
  return games.sort((a, b) => a.among - b.among);
}

// The next game to start, if one can: the next player joins only when every game before that is finished.
export function nextUp(queue, playing, now) {
  const among = Math.min(...[...queue, ...playing].map((game) => game.among));
  return queue.findIndex((game) => game.among === among && game.rest <= now);
}

// Plays on until the game is over. Throws Trouble when a player's service gives no answer; the game stays as it was.
export async function play(dir, { minutes, ask, stop = () => {}, onReply = () => {} }) {
  const game = load(dir);
  const { state } = game;
  const seat = (color) => path.join(dir, color === 'w' ? 'white' : 'black');
  const kept = (color) => path.join(dir, color === 'w' ? 'white-before' : 'black-before');
  const back = (color) => {
    mirror(kept(color), seat(color));
    game.asking = null;
    save(dir, game);
  };
  const name = (color) => `foggybench-${game.id}-${color}`;
  // A run that was cut off may have left a player thinking: end that before its seat is put back.
  stop([name('w'), name('b')]);
  if (game.asking) back(game.asking);
  while (!state.gameOver) {
    const color = state.turn;
    const player = game.players[color];
    const text = message(game, color, minutes);
    mirror(seat(color), kept(color));
    game.asking = color;
    save(dir, game);
    const reply = await ask(player, seat(color), player.session, text, { seconds: minutes * 60, name: name(color) });
    if (reply.late || reply.failed) writeFileSync(path.join(dir, `no-answer-${Date.now()}-${color}.txt`), reply.raw || '');
    if (reply.failed && !reply.late) {
      back(color);
      throw new Trouble(`${player.name}: ${reply.failed}`);
    }
    game.asking = null;
    game.inbox[color] = [];
    if (reply.session) player.session = reply.session;
    if (reply.model) player.ran = reply.model;
    if (reply.total) {
      const before = player.total || { in: 0, cached: 0, out: 0 };
      reply.tokens = { in: reply.total.in - before.in, cached: reply.total.cached - before.cached, out: reply.total.out - before.out };
      player.total = reply.total;
    }
    const record = { color, move: '', outcome: '', ms: reply.ms, tokens: reply.tokens, tools: reply.tools, asked: text, text: reply.text };
    game.replies.push(record);
    const move = reply.late ? null : readMove(reply.text);
    const me = rl.getPlayerByColor(state, color);
    if (reply.late || move === 'resign') {
      rl.resign(state, me);
      if (reply.late) state.result = 'timeout';
      record.outcome = reply.late ? 'no answer in time' : 'resigned';
    } else if (!move) {
      record.outcome = 'no move';
      game.inbox[color].push('Your reply had no line of the form MOVE: e2e4. It is still your turn.');
    } else {
      record.move = `${square(move.from)}${square(move.to)}`;
      const own = view(game, color).board;
      const piece = own[move.from.r][move.from.c];
      if (!piece || !core.generatePlausibleMovesForPiece(own, move.from.r, move.from.c).some((m) => m.to.r === move.to.r && m.to.c === move.to.c)) {
        // The board of the game does not offer such a move either, so the opponent is told nothing.
        record.outcome = 'impossible';
        game.inbox[color].push(`${piece ? `Your ${NAMES[piece.type]} on ${square(move.from)} cannot move to ${square(move.to)}` : `You have no piece on ${square(move.from)}`}. It is still your turn.`);
      } else {
        const last = piece.type === 'P' && (move.to.r === 0 || move.to.r === 7);
        const result = rl.applyMove(state, me, { from: move.from, to: move.to, promotion: last ? move.promotion || 'Q' : null });
        if (!result.ok && result.reason !== protocol.ERROR_CODES.ILLEGAL_MOVE) throw new Error(`the umpire refused ${record.move}: ${result.reason}`);
        record.outcome = result.ok ? result.san : 'illegal';
        listen(game);
        if (!state.gameOver && rl.evaluateDrawEligibility(state, 'fiftyMove')) rl.claimDraw(state, rl.getPlayerByColor(state, state.turn), { reason: 'fiftyMove' });
      }
    }
    if (state.gameOver) {
      const points = state.winner === 'White' ? [1, 0] : state.winner === 'Black' ? [0, 1] : [0.5, 0.5];
      game.result = { w: points[0], b: points[1], how: state.result };
    }
    save(dir, game);
    onReply(game, record);
  }
  return game;
}
