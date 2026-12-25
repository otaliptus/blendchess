// What a language model is shown each turn, and how its answer is read.
//
// A model gets the same knowledge a person has at the board: its own pieces, everything the umpire
// has told its seat so far, the moves that were illegal this turn, and (unless hints are off) the
// moves its own pieces could make, which is what the browser shows as hint dots.
//
// When a move is illegal, the next message of the same turn says so first, names every move that
// was illegal this turn, and leaves those moves out of the list, so the model can pick another.
//
// The prompt comes in three parts so that providers can cache the part that does not change:
//   system    the rules, the same for the whole game
//   stable    the game so far, one entry per finished ply, only ever appended to
//   volatile  the position now and what is being asked

import { core, squareName, moveText, bots } from './engine.mjs';

const PIECE_NAMES = { P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king' };

// How many characters of notes a model may hand on to its next turn.
export const NOTES_LIMIT = 1000;

// The rules of the game, as every model gets them at the start of each of its turns.
// How a game ends and what it is worth, as the rules text says it. A run chooses whether games
// have a cap on their length (limits.maxPlies, 0 for none) and which games without a checkmate
// are decided on material (limits.materialDecides). The models read this on every turn and plan
// around it, so it has to say exactly what the umpire and the scoring do.
function endingLines(limits, mode = 'easy') {
  // Only where a turn can be lost at all does it need saying that a lost turn counts as a move.
  const turnsCanBeLost = mode === 'hard' || Boolean(limits.maxIllegalPerTurn) || limits.outOfTries !== 'interrupt';
  const each = Math.floor((limits.maxPlies || 0) / 2);
  const decides = limits.materialDecides || 'stopped';
  const onMaterial = `(pawn 1, knight 3, bishop 3, rook 5, queen 9): the side that is ahead by ${limits.adjudicationMargin} points or more gets three quarters of a point and the other side one quarter. With a smaller difference it is a draw.`;
  const lines = ['- Checkmate wins the game. Stalemate is a draw, and so is a position in which neither side has enough pieces left to mate.'];
  if (decides === 'stopped') {
    lines.push(each
      ? `- The game stops after ${each} moves by each side (a lost turn counts as a move). It also stops on the 50-move rule and when the same position has come up five times.`
      : '- The game stops on the 50-move rule and when the same position has come up five times.');
    lines.push(`- A game that stops in one of these ways is decided on material ${onMaterial}`);
  } else {
    lines.push(`- The game is also a draw when 50 moves by each side have passed with no capture and no pawn move (the umpire keeps count${turnsCanBeLost ? ', and a lost turn counts as a move' : ''}), and when the same position has come up five times.`);
    if (each && decides === 'cap') lines.push(`- A game that has not ended after ${each} moves by each side is stopped and decided on material ${onMaterial}`);
    else if (each) lines.push(`- A game that has not ended after ${each} moves by each side is stopped and is a draw.`);
    else lines.push('- There is no other limit on the length of a game: it is played until one of these things happens.');
    const materialCounts = each && decides === 'cap';
    lines.push(`- A win is 1 point, a draw is half a point, a loss is nothing.${materialCounts ? '' : ` Being ahead on material is worth nothing by itself: a game is won only by checkmate, or when the opponent gives up${limits.answerSeconds && limits.lateLoses ? ' or runs out of time' : ''}.`}`);
  }
  lines.push('- You may give up the game by answering "MOVE: resign".');
  return lines;
}

export function systemPrompt({ color, mode, limits, useNotes }) {
  const side = color === 'w' ? 'WHITE' : 'BLACK';
  const hard = mode === 'hard';
  const attempts = limits.maxIllegalPerTurn;
  const answers = limits.maxInvalidPerTurn ?? 3;
  const umpireMoves = limits.outOfTries === 'umpire';
  // No limit on attempts, and nothing in the game happens after unusable answers: the simple rules.
  const unlimited = !attempts;
  const interrupted = limits.outOfTries === 'interrupt';
  const lines = [
    `You are playing a game of Blendchess as ${side}. Blendchess is chess in which each player sees only their own pieces (the game also known as Kriegspiel). An umpire sees the whole board. The umpire plays your moves, refuses the ones that are illegal, and tells each player a few facts about what happened.`,
    '',
    'THE BOARD',
    '- The pieces, the starting position and the rules are those of chess. Check, checkmate, stalemate, castling, en passant and promotion all apply.',
    '- You are shown your own pieces and never an enemy piece. Where the enemy pieces are is for you to work out from what the umpire tells you.',
    '',
    'WHAT THE UMPIRE TELLS YOU',
    '- That your opponent has moved. Never which piece moved or where it went.',
    '- Every capture, and the square it happened on. If one of your pieces was taken, you are told which piece. If you took a piece, you are not told what it was. For an en passant capture the square is the one the captured pawn stood on.',
    '- That you are in check, and the direction the check comes from: along the file, along the rank, along a diagonal, or from a knight. A check by a pawn counts as diagonal. Two directions mean a double check. Your opponent is not told that they gave check.',
    '- Every time your opponent attempted an illegal move. You are not told which move it was.',
    'Your opponent is told the same things about you. So each illegal move you attempt tells them that you ran into something.',
    '',
    'YOUR TURN',
    '- You answer with one move, written as its start square and its end square: e2e4. To castle, give the move of the king: e1g1 or e1c1. A pawn that reaches the last rank becomes a queen unless you add the letter of another piece: e7e8n (q, r, b or n).',
    '- You may attempt any move your piece could make on a board that held only your own pieces, and any diagonal capture by a pawn. The message of each turn lists all of these moves.',
    '- Moving a piece onto a square where an enemy piece stands captures it. That is how you take pieces you cannot see. A pawn captures only diagonally.',
    '- The umpire checks your move against the real position. If it is legal there, it is played and your turn is over.',
  ];
  if (hard) {
    lines.push(
      unlimited
        ? '- If it is illegal there, the umpire refuses it and you lose the turn: no move is made and your opponent moves next. These are the HARD rules. The one exception is when you are in check: you cannot pass then, so you choose again until a move is legal.'
        : `- If it is illegal there, the umpire refuses it and you lose the turn: no move is made and your opponent moves next. These are the HARD rules. The one exception is when you are in check: you cannot pass then, so you choose again, up to ${attempts} attempts, after which the umpire plays a random legal move for you.`,
    );
  } else {
    lines.push(
      '- If it is illegal there, the umpire refuses it and nothing changes on the board. It is still your turn. You are told that the move was illegal, and you choose a different move.',
      unlimited
        ? '- There is no limit on attempts: you choose again until a move is legal. At least one of the listed moves always is. A move that was illegal is taken off the list for the rest of the turn.'
        : umpireMoves
          ? `- You have ${attempts} attempts per turn. If all ${attempts} are illegal, the umpire plays a random legal move for you.`
          : `- You have ${attempts} attempts per turn. If all ${attempts} are illegal, you lose the turn: no move is made and your opponent moves next. The one exception is when you are in check: you cannot pass then, so the umpire plays a random legal move for you.`,
    );
  }
  const unusable = '- An answer that is not one of the listed moves (no MOVE line, a start square without a piece of yours, a move that piece cannot make, one of your own pieces in the way) never reaches the umpire. You are told what was wrong and asked again.';
  lines.push(
    interrupted || !answers ? unusable
      : unlimited ? `${unusable} ${answers} such answers in one turn end the turn: ${umpireMoves ? 'the umpire plays a random legal move for you' : 'no move is made and your opponent moves next (when you are in check, the umpire plays a random legal move for you)'}.`
        : `${unusable} It does not use up an attempt, but ${answers} such answers in one turn end the turn in the same way as running out of attempts.`,
    '',
    'WHY A MOVE CAN BE ILLEGAL',
    'The umpire says only that a move is illegal, never why. These are the possible reasons:',
    '- An enemy piece you cannot see is in the way: on the path of your rook, bishop or queen, in front of your pawn (a pawn never advances onto or over an occupied square), or between your king and your rook when you castle.',
    '- Your pawn tried to capture diagonally and no enemy piece stands there to be taken.',
    '- The move would leave your own king in check: the piece you moved was shielding the king, the king would step onto an attacked square, or you are in check and the move does not end the check.',
    '- You tried to castle while in check, or the king would cross a square that an enemy piece attacks.',
    'So an illegal move is information about the hidden position: use it. A move that was illegal stays illegal for the rest of that turn, so do not repeat it.',
    '',
    'HOW THE GAME ENDS',
    ...endingLines(limits, mode),
    '',
  );
  if (limits.answerSeconds) {
    lines.push(
      'THE CLOCK',
      `- Your answer has to arrive within ${Math.round(limits.answerSeconds / 60)} minutes. ${limits.lateLoses ? 'If it does not, you lose the game at once.' : 'A later answer is not read and counts as an answer that is not a move.'}`,
      '',
    );
  }
  lines.push('WHAT YOU REMEMBER');
  if (useNotes) {
    lines.push(
      '- Every turn reaches you as a new message, and you remember nothing of your earlier turns. All you know is in the message: the record of the game as the umpire told it to you, your pieces, and the notes you wrote on your last turn.',
      '- So write into your NOTES line what you have worked out about the enemy position and what you plan. It is the only thing you can hand on to yourself.',
    );
  } else {
    lines.push('- Every turn reaches you as a new message, and you remember nothing of your earlier turns. All you know is in the message: the record of the game as the umpire told it to you, and your pieces.');
  }
  lines.push(
    '',
    'HOW TO ANSWER',
    limits.answerSeconds
      ? 'Think as much as you need inside the clock. Then end your answer with these lines and nothing after them:'
      : 'Think as much as you need. Then end your answer with these lines and nothing after them:',
  );
  if (useNotes) lines.push(`NOTES: <one line, at most ${NOTES_LIMIT} characters, for yourself on your next turn>`);
  lines.push('MOVE: <your move, for example e2e4>');
  return lines.join('\n');
}

function directionText(directions = []) {
  if (!directions.length) return 'You are in check.';
  const parts = directions.map((kind) => (kind === 'knight' ? 'from a knight' : `along the ${kind}`));
  return `You are in check ${parts.join(' and ')}.`;
}

const moveOf = (event) => `${event.fromSquare || '?'}${event.toSquare || '?'}`;

// The game as one seat was told it: one line per finished ply, plus what is left over (the
// illegal attempts of a ply that is not finished yet).
export function storyLines(told, color) {
  const lines = [];
  let ply = 0;
  // Illegal attempts of the ply that is being played: the moves if they were this seat's own,
  // only their number if they were the opponent's.
  let pending = [];
  let last = null;
  const number = () => Math.ceil(ply / 2);
  const flush = () => {
    if (last) lines.push(last.join(' '));
    last = null;
  };
  const attempts = (count) => (count === 1 ? 'attempted an illegal move' : `attempted ${count} illegal moves`);
  for (const event of told) {
    const mine = event.color === color;
    if (event.kind === 'new_game') {
      flush();
      lines.length = 0;
      ply = 0;
      pending = [];
    } else if (event.kind === 'illegal') {
      pending.push(mine ? moveOf(event) : '');
    } else if (event.kind === 'forfeit') {
      flush();
      ply += 1;
      last = [`${number()}. ${mine ? 'You' : 'Opponent'}:`];
      // A turn can be lost for one illegal move (hard rules) or for running out of attempts.
      if (event.outOfTries) {
        if (mine) {
          if (pending.length) last.push(`${pending.join(', ')} illegal.`);
          last.push('You were out of attempts and lost the turn.');
        } else last.push(pending.length ? `${attempts(pending.length)} and lost the turn.` : 'lost the turn.');
      } else if (mine) {
        last.push(`${[...pending, moveOf(event)].join(', ')} illegal: you lost the turn.`);
      } else last.push(`${attempts(pending.length + 1)} and lost the turn.`);
      pending = [];
    } else if (event.kind === 'move') {
      flush();
      ply += 1;
      last = [`${number()}. ${mine ? 'You' : 'Opponent'}:`];
      if (mine) {
        if (pending.length) last.push(`${pending.join(', ')} illegal.`);
        const move = `${squareName(event.from)}${squareName(event.to)}`;
        last.push(event.byUmpire ? `You were out of attempts while in check: the umpire played ${move} for you (${event.san}).` : `${move} played (${event.san}).`);
      } else last.push(pending.length ? `${attempts(pending.length)}, then moved.` : 'moved.');
      pending = [];
    } else if (event.kind === 'capture' && last) {
      if (mine) last.push(`You captured something on ${event.square}.`);
      else last.push(`Your ${PIECE_NAMES[event.piece] || 'piece'} on ${event.square} was captured.`);
    } else if (event.kind === 'check' && event.color === color && last) {
      last.push(directionText(event.directions));
    }
  }
  flush();
  return { lines, pending };
}

function boardDiagram(board, color) {
  const rows = [];
  for (let r = 0; r < 8; r += 1) {
    const cells = [];
    for (let c = 0; c < 8; c += 1) {
      const piece = board[r][c];
      cells.push(piece && piece.color === color ? piece.type : '.');
    }
    rows.push(`${8 - r} ${cells.join(' ')}`);
  }
  rows.push('  a b c d e f g h');
  return rows.join('\n');
}

function pieceList(board, color) {
  const groups = { K: [], Q: [], R: [], B: [], N: [], P: [] };
  for (let r = 7; r >= 0; r -= 1) {
    for (let c = 0; c < 8; c += 1) {
      const piece = board[r][c];
      if (piece && piece.color === color) groups[piece.type].push(squareName({ r, c }));
    }
  }
  return Object.entries(groups)
    .filter(([, squares]) => squares.length)
    .map(([type, squares]) => `${PIECE_NAMES[type]}${squares.length > 1 ? 's' : ''} ${squares.sort().join(' ')}`)
    .join('; ');
}

// The hint dots of the browser, as text: where each piece could go if nothing hidden interferes.
// Moves that were illegal earlier in this turn are left out: they would be illegal again.
function hintLines(board, color, illegalNow = new Set()) {
  const lines = [];
  for (let r = 7; r >= 0; r -= 1) {
    for (let c = 0; c < 8; c += 1) {
      const piece = board[r][c];
      if (!piece || piece.color !== color) continue;
      const moves = core.generatePlausibleMovesForPiece(board, r, c);
      if (!moves.length) continue;
      const plain = new Set();
      const tries = new Set();
      for (const move of moves) {
        const target = squareName(move.to);
        if (illegalNow.has(`${squareName({ r, c })}${target}`)) continue;
        if (piece.type === 'P' && move.from.c !== move.to.c) tries.add(target);
        else plain.add(move.castling ? `${target} (castles)` : target);
      }
      if (!plain.size && !tries.size) continue;
      let line = `${PIECE_NAMES[piece.type]} ${squareName({ r, c })}: ${[...plain].join(' ') || '-'}`;
      if (tries.size) line += ` | capture only: ${[...tries].join(' ')}`;
      lines.push(line);
    }
  }
  return lines;
}

export function buildPrompt({ view, color, mode, told, tries, limits, illegalLeft, invalidLeft = null, notes = '', hints = true, useNotes = true }) {
  const story = storyLines(told, color);
  const own = view.board;
  let mine = 0;
  for (const row of own) for (const piece of row) if (piece && piece.color === color) mine += 1;
  const enemyLeft = 16 - (view.captured[core.otherColor(color)] || 0);
  const moveNumber = Math.floor(view.moves.length / 2) + 1;
  const inCheckNow = Boolean(view.check && view.check.color === color);
  const hardNow = mode === 'hard' && !inCheckNow;
  const attempts = limits.maxIllegalPerTurn;

  const illegal = tries.filter((item) => item.outcome === 'illegal').map((item) => item.move);
  const last = tries[tries.length - 1];
  const now = [];

  // What happened to the answer before this one comes first: it is the reason for asking again.
  if (last && last.outcome === 'illegal') {
    now.push(`ILLEGAL MOVE. The umpire refused ${last.move}: it is not legal in the real position. Nothing changed on the board and it is still your turn. Choose a different move.`);
  } else if (last && last.outcome === 'invalid') {
    now.push(`YOUR ANSWER COULD NOT BE USED: ${last.reason}. Nothing changed on the board and it is still your turn. Answer with one of the moves listed below.`);
    if (invalidLeft !== null && limits.outOfTries !== 'interrupt') now.push(`You can give ${invalidLeft} more ${invalidLeft === 1 ? 'answer' : 'answers'} like that this turn before the turn ends without a move of yours.`);
  }
  if (illegal.length && !attempts) {
    now.push(`Illegal so far this turn: ${illegal.join(', ')}. They are off the list below. Choose again until a move is legal.`);
  } else if (illegal.length) {
    const then = limits.outOfTries === 'umpire' || inCheckNow
      ? 'the umpire plays a random legal move for you'
      : 'you lose the turn';
    const left = illegalLeft === 1
      ? `This is your last attempt of the ${attempts}: if it is illegal too, ${then}.`
      : `You have ${illegalLeft} of your ${attempts} attempts left: if they are all illegal too, ${then}.`;
    now.push(`Illegal so far this turn: ${illegal.join(', ')}. ${left}`);
  }
  if (now.length) now.push('');

  now.push(`It is your move (move ${moveNumber}). You are ${color === 'w' ? 'White: your pawns move up the board, towards rank 8' : 'Black: your pawns move down the board, towards rank 1'}.`);
  now.push('');
  now.push('Your pieces (a dot is a square with no piece of yours: it may be empty or hold a hidden enemy piece):');
  now.push(boardDiagram(own, color));
  now.push(`By square: ${pieceList(own, color)}.`);
  now.push(`You have ${mine} pieces left. Your opponent has ${enemyLeft} left, king included.`);
  if (inCheckNow) now.push(directionText(view.check.directions));
  if (hardNow) now.push('Remember: an illegal move costs you this turn.');
  if (useNotes && notes) now.push(`Your notes from your last turn: ${notes}`);
  if (hints) {
    now.push('');
    now.push(`Moves you may attempt${illegal.length ? ' (the moves that were illegal this turn are left out)' : ''}. Each is played if it is legal in the real position. "capture only" squares are diagonal pawn captures: they need an enemy piece on the square.`);
    now.push(...hintLines(own, color, new Set(illegal.map((move) => move.slice(0, 4)))));
  }
  now.push('');
  now.push(useNotes ? 'End your answer with your NOTES: line and your MOVE: line.' : 'End your answer with your MOVE: line.');

  const stable = story.lines.length
    ? ['The game so far, as the umpire told it to you:', ...story.lines]
    : ['The game is about to start. Nothing has happened yet.'];

  return {
    system: systemPrompt({ color, mode, limits, useNotes }),
    stable,
    volatile: now.join('\n'),
  };
}

// Reads "MOVE: e2e4" (and "NOTES: ...") from a model's answer. Takes the last MOVE line, so
// reasoning that mentions moves does not confuse it.
export function readReply(text) {
  const answer = String(text || '');
  const out = { move: '', notes: '' };
  const noteMatches = [...answer.matchAll(/^\s*\**NOTES\**\s*:\s*(.+)$/gim)];
  if (noteMatches.length) out.notes = noteMatches[noteMatches.length - 1][1].trim().slice(0, NOTES_LIMIT);
  // Only a line that starts with MOVE counts; "my move: ..." inside the reasoning does not.
  const moveMatches = [...answer.matchAll(/^[\s>*_`#-]*MOVE\**\s*:\s*\**\s*([^\n]*)$/gim)];
  if (!moveMatches.length) return out;
  const line = moveMatches[moveMatches.length - 1][1];
  if (/\bresign/i.test(line)) return { ...out, action: 'resign' };
  const found = /([a-h][1-8])\s*[-x:>]*\s*([a-h][1-8])\s*=?\s*([qrbn])?(?![a-z0-9])/i.exec(line);
  if (found) out.move = `${found[1]}${found[2]}${found[3] || ''}`.toLowerCase();
  else out.move = line.trim().replace(/[`*"']/g, '').slice(0, 24);
  return out;
}

export { moveText, bots };
