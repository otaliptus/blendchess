// Replays a finished game in the terminal: the board after every ply, who moved, what the umpire
// refused, and the notes the model left for itself. The positions are rebuilt from the moves in
// the game file with the game's own rules, the same way the results page does it.
import readline from 'node:readline';

import { core } from './engine.mjs';

const GLYPH = {
  w: { K: '♔', Q: '♕', R: '♖', B: '♗', N: '♘', P: '♙' },
  b: { K: '♚', Q: '♛', R: '♜', B: '♝', N: '♞', P: '♟' },
};
const REASONS = {
  checkmate: 'checkmate', resign: 'resignation', stalemate: 'stalemate', plyLimit: 'stopped at the longest allowed length',
  threefold: 'repetition', fivefold: 'repetition', fiftyMove: '50-move rule', seventyFiveMove: '75-move rule',
  insufficientMaterial: 'bare kings', kingCaptured: 'king captured', timeout: 'out of time',
};

const pointText = (points) => ({ 0: '0', 0.25: '¼', 0.5: '½', 0.75: '¾', 1: '1' }[points] ?? String(points));
const nameOf = (seat) => (seat && seat.name) || String(seat || '?');

// One position per ply, plus the starting position at index 0.
export function positionsOf(game) {
  let board = core.createInitialBoard();
  let enPassant = null;
  let turn = 'w';
  const positions = [{ board, last: null, capture: null }];
  for (const ply of game.moves || []) {
    const from = ply.from ? core.squareFromName(ply.from) : null;
    const to = ply.to ? core.squareFromName(ply.to) : null;
    if (ply.forfeit || !from || !to) {
      enPassant = null;
      turn = core.otherColor(turn);
      positions.push({ board, last: null, capture: null });
      continue;
    }
    const legal = core.generateLegalMoves(board, turn, enPassant).find((move) => move.from.r === from.r && move.from.c === from.c
      && move.to.r === to.r && move.to.c === to.c && (move.promotion || '') === (ply.promotion || ''));
    if (!legal) break;
    const next = core.applyMove(board, legal, enPassant);
    board = next.board;
    enPassant = next.enPassant;
    turn = core.otherColor(turn);
    positions.push({ board, last: { from, to }, capture: ply.capture ? core.squareFromName(ply.capture) : null });
  }
  return positions;
}

// The board as text. view: 'all', or 'w' / 'b' for what that player saw (its own pieces; every
// other square is fog, because the player cannot tell an empty square from an enemy piece).
export function boardText(position, { view = 'all', index = 0, color = true } = {}) {
  const paint = (text, code) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const mover = index % 2 === 1 ? 'w' : 'b';
  const showLast = position.last && (view === 'all' || view === mover);
  const lines = [];
  for (let r = 0; r < 8; r += 1) {
    let line = `${8 - r} `;
    for (let c = 0; c < 8; c += 1) {
      const piece = position.board[r][c];
      const visible = piece && (view === 'all' || piece.color === view);
      let cell = visible ? GLYPH[piece.color][piece.type] : view === 'all' ? '·' : '░';
      const isLast = showLast && ((position.last.from.r === r && position.last.from.c === c) || (position.last.to.r === r && position.last.to.c === c));
      const took = position.capture && position.capture.r === r && position.capture.c === c;
      if (took) cell = paint(cell, '1;31');
      else if (isLast) cell = paint(cell, '1;33');
      else if (!visible) cell = paint(cell, '2');
      line += ` ${cell}`;
    }
    lines.push(line);
  }
  lines.push('   a b c d e f g h');
  return lines.join('\n');
}

function tryText(attempt) {
  const move = attempt.move || '(nothing)';
  if (attempt.outcome === 'played') return `${move} played${attempt.san ? ` (${attempt.san})` : ''}`;
  if (attempt.outcome === 'illegal') return `${move} illegal`;
  if (attempt.outcome === 'forfeit') return attempt.by === 'umpire' ? 'out of attempts: turn lost' : `${move} illegal: turn lost`;
  if (attempt.outcome === 'invalid' && attempt.late) return 'no answer inside the time limit';
  if (attempt.outcome === 'invalid' && attempt.violation) return `answer thrown away: ${attempt.violation}`;
  if (attempt.outcome === 'invalid' && attempt.declined) return 'request declined by the model\'s service';
  if (attempt.outcome === 'invalid') return `"${move}" is not a possible move`;
  if (attempt.outcome === 'umpire') return `the umpire played ${move} for them`;
  if (attempt.outcome === 'resign') return 'resigned';
  if (attempt.outcome === 'timeout') return 'no answer inside the time limit: the game is lost';
  return `${move} ${attempt.outcome}`;
}

export function headerText(game) {
  if (game.live) {
    const mover = game.toMove === 'w' ? nameOf(game.white) : game.toMove === 'b' ? nameOf(game.black) : '';
    return `LIVE · ${nameOf(game.white)} (White) vs ${nameOf(game.black)} (Black) · ${game.mode} rules · in play, ply ${(game.moves || []).length}${mover ? `, ${mover} to move` : ''}`;
  }
  const outcome = game.outcome || {};
  const points = outcome.points || {};
  const how = `${REASONS[outcome.reason] || outcome.reason || '?'}${outcome.adjudicated ? ' (decided on material)' : ''}`;
  return `${nameOf(game.white)} (White) vs ${nameOf(game.black)} (Black) · ${game.mode} rules · ${pointText(points.w)}-${pointText(points.b)}, ${how}`;
}

// What happened on the ply that led to position `index` (index 0 is the start).
export function turnText(game, index, { width = 100 } = {}) {
  if (index === 0) {
    return `START. ${game.mode === 'hard' ? 'Hard rules: an illegal move costs the turn.' : 'Easy rules: after an illegal move the player chooses again.'}`;
  }
  const turn = (game.turns || [])[index - 1];
  if (!turn) return '';
  const seat = turn.color === 'w' ? game.white : game.black;
  const lines = [`${Math.ceil(turn.ply / 2)}${turn.color === 'w' ? '.' : '...'} ${nameOf(seat)} (${turn.color === 'w' ? 'White' : 'Black'})`];
  for (const attempt of turn.tries || []) lines.push(`   ${tryText(attempt)}`);
  const noted = [...(turn.tries || [])].reverse().find((attempt) => attempt.notes);
  if (noted) {
    const words = `Notes: ${noted.notes}`.split(/\s+/);
    let row = '  ';
    for (const word of words) {
      if (row.length + word.length + 1 > width && row.trim()) {
        lines.push(row);
        row = '  ';
      }
      row += ` ${word}`;
    }
    if (row.trim()) lines.push(row);
  }
  return lines.join('\n');
}

export function frameText(game, positions, index, { view = 'all', color = true, width = 100 } = {}) {
  const viewName = { all: 'whole board', w: `what ${nameOf(game.white)} (White) saw`, b: `what ${nameOf(game.black)} (Black) saw` }[view];
  return [
    headerText(game),
    `ply ${index} of ${positions.length - 1} · ${viewName}`,
    '',
    boardText(positions[index], { view, index, color }),
    '',
    turnText(game, index, { width }),
  ].join('\n');
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// delay > 0: the game runs by itself, one ply every `delay` seconds. Otherwise, on a terminal, the
// keys step through it; with no terminal (a pipe, a file) the whole game is printed.
// reload: for a game that is still being played, a function that reads its file again. The
// replay then follows the game: whoever is at the newest position is taken along.
export async function replayGame(game, { view = 'all', delay = 0, from = null, out = process.stdout, input = process.stdin, reload = null } = {}) {
  let positions = positionsOf(game);
  let last = positions.length - 1;
  const color = Boolean(out.isTTY);
  const width = Math.min(110, (out.columns || 100) - 2);
  // A game in play opens at its newest position, a finished one at the start.
  let index = Math.max(0, Math.min(last, from === null ? (game.live ? last : 0) : Number(from) || 0));
  const draw = () => {
    if (out.isTTY) out.write('\x1b[2J\x1b[H');
    out.write(`${frameText(game, positions, index, { view, color, width })}\n`);
  };

  if (!out.isTTY || !input.isTTY) {
    for (; index <= last; index += 1) {
      draw();
      out.write('\n');
      if (delay > 0 && index < last) await pause(delay * 1000);
    }
    return;
  }

  // Interactive: keys step, "a" lets it run by itself.
  let auto = delay > 0;
  let timer = null;
  let follower = null;
  const seconds = delay > 0 ? delay : 1;
  const help = () => out.write(`\n${auto ? 'running' : 'paused'} · Enter/→ next · ← back · a run/pause · w b f views · g start · e end · q quit\n`);
  const show = () => {
    draw();
    help();
  };
  await new Promise((resolve) => {
    const stopTimer = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const startTimer = () => {
      stopTimer();
      timer = setInterval(() => {
        if (index >= last) {
          auto = false;
          stopTimer();
        } else index += 1;
        show();
      }, seconds * 1000);
    };
    const finish = () => {
      stopTimer();
      if (follower) clearInterval(follower);
      input.setRawMode(false);
      input.pause();
      input.removeListener('keypress', onKey);
      resolve();
    };
    function onKey(text, key = {}) {
      const name = key.name || text;
      if (name === 'q' || name === 'escape' || (key.ctrl && name === 'c')) return finish();
      if (name === 'a' || name === 'space') {
        auto = !auto;
        if (auto && index >= last) index = 0;
        if (auto) startTimer();
        else stopTimer();
      } else {
        // A step by hand takes over from the autoplay.
        auto = false;
        stopTimer();
        if (name === 'return' || name === 'right' || name === 'n' || name === 'down') index = Math.min(last, index + 1);
        else if (name === 'left' || name === 'p' || name === 'up' || name === 'backspace') index = Math.max(0, index - 1);
        else if (name === 'g' || name === 'home') index = 0;
        else if (name === 'e' || name === 'end') index = last;
        else if (name === 'w' || name === 'b') view = name;
        else if (name === 'f') view = 'all';
      }
      return show();
    }
    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume();
    input.on('keypress', onKey);
    if (auto) startTimer();
    if (game.live && reload) {
      follower = setInterval(() => {
        let next = null;
        try {
          next = reload();
        } catch {
          return;
        }
        if (!next) return;
        const atEnd = index >= last;
        const grew = (next.moves || []).length !== (game.moves || []).length || !next.live;
        game = next;
        if (grew) {
          positions = positionsOf(game);
          last = positions.length - 1;
          index = atEnd && !auto ? last : Math.min(index, last);
          show();
        }
        if (!game.live) {
          clearInterval(follower);
          follower = null;
        }
      }, 3000);
    }
    show();
  });
}
