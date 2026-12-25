// Plays one game of Blendchess between two agents and returns a full record of it.
//
// The umpire here is the game's own room logic: each agent is shown only the view its seat would
// get in the browser, and every move goes through rl.applyMove. The benchmark adds four things the
// live game leaves to people: a cap on refused tries per turn, a cap on unusable answers per turn,
// draws claimed by the umpire, and a result on material when a game runs to the move limit.

import { core, rl, bots, protocol, parseMove, moveText, squareName, material } from './engine.mjs';

export const DEFAULT_LIMITS = {
  // A game is stopped after this many plies (a ply is one side's turn). 0: no cap, the game is
  // played until checkmate or until one of the draw rules of chess ends it, which always happens:
  // every ply is a capture or a pawn move, of which there are only so many, or it counts towards
  // the 50-move rule (a lost turn counts too). The models are told about a cap and plan around
  // it, so a low cap changes how they play (LOG.md, section 22).
  maxPlies: 160,
  // Which games without a checkmate are decided on material, with three quarters of a point for
  // the side that is ahead and a quarter for the other:
  //   'stopped'  a game stopped at the cap, by the 50-move rule or by repetition (the rule of the
  //              runs before 2026-12-09, 22:45 UTC)
  //   'cap'      only a game stopped at the cap; a draw by a rule of chess is a draw
  //   'never'    no game: without a checkmate it is a draw, as in chess
  materialDecides: 'stopped',
  // Refused tries a player gets in one turn where a refusal does not end the turn (easy rules, or
  // in check on hard rules). 0: no limit, the player chooses again until a move is legal, as in
  // the game itself. That always ends: a move that was refused cannot be tried again in the same
  // turn, and one of the moves a player may try is always legal.
  maxIllegalPerTurn: 5,
  // Answers that are not a move their own pieces could make (unreadable, no such piece, through
  // their own piece). These never reach the umpire, as in the browser, but they are counted.
  // 0: no limit, the player is told what was wrong and asked again until an answer can be used.
  maxInvalidPerTurn: 3,
  // Material lead (pawn 1, knight/bishop 3, rook 5, queen 9) that decides a game without a mate.
  adjudicationMargin: 3,
  // Seconds a model has for one answer; 0 for no limit. A late answer is an unusable answer.
  answerSeconds: 0,
  // With a clock: true if a late answer loses the game at once (the game ends with the reason
  // 'timeout'). A late answer from before the rule, in a game that is carried on, stays unusable.
  lateLoses: false,
  // What happens when a player has used up its refused tries or its unusable answers for a turn.
  // 'loseTurn': the turn is lost. 'umpire': the umpire plays a random legal move for the player
  // (the rule of the first runs, 2026-12-08). A player in check cannot pass, so there the umpire
  // moves for it under either setting. 'interrupt': nothing happens in the game; it is put aside
  // as a game that failed (not scored) and is carried on at a later start. With no limit on
  // refused tries this is the only thing left that can stop a turn, and it is a matter of the
  // harness (a model that gives no usable answer), not a rule of the game.
  outOfTries: 'loseTurn',
};

const PIECE_NAMES = { P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king' };
const MATERIAL_DECIDED = ['plyLimit', 'threefold', 'fivefold', 'fiftyMove', 'seventyFiveMove'];

function blankStats() {
  return {
    turns: 0, played: 0, illegal: 0, forfeits: 0, invalid: 0, umpireMoves: 0,
    captures: 0, checks: 0, ms: 0, tokensIn: 0, tokensOut: 0, calls: 0,
    // Tokens spent on reasoning (part of tokensOut where the provider reports them), the list
    // price of the calls where the provider reports one, and answers thrown away for tool use.
    tokensThink: 0, costUsd: 0, violations: 0,
    // Answers that did not arrive inside the time limit, in a game that has one.
    late: 0,
  };
}

export function whyNotPlausible(board, color, intent) {
  if (!intent) return 'that is not a move: answer with two squares, like e2e4';
  const piece = board[intent.from.r][intent.from.c];
  if (!piece || piece.color !== color) return `you have no piece on ${squareName(intent.from)}`;
  const target = board[intent.to.r][intent.to.c];
  if (target && target.color === color) return `your own ${PIECE_NAMES[target.type]} is on ${squareName(intent.to)}`;
  return `your ${PIECE_NAMES[piece.type]} on ${squareName(intent.from)} cannot go to ${squareName(intent.to)}: wrong shape of move, or one of your own pieces is in the way`;
}

// Fills in or drops the promotion letter so the intent matches what the pawn is doing.
function settlePromotion(board, intent) {
  const piece = board[intent.from.r][intent.from.c];
  const promotes = piece && piece.type === 'P' && (intent.to.r === 0 || intent.to.r === 7);
  return { from: intent.from, to: intent.to, promotion: promotes ? (intent.promotion || 'Q') : null };
}

export function scoreOutcome({ winner, reason, board, margin = DEFAULT_LIMITS.adjudicationMargin, materialDecides = DEFAULT_LIMITS.materialDecides }) {
  const left = material(board);
  if (winner) return { points: { w: winner === 'w' ? 1 : 0, b: winner === 'b' ? 1 : 0 }, adjudicated: false, material: left };
  const decided = materialDecides === 'never' ? [] : materialDecides === 'cap' ? ['plyLimit'] : MATERIAL_DECIDED;
  if (decided.includes(reason) && Math.abs(left.w - left.b) >= margin) {
    const ahead = left.w > left.b ? 'w' : 'b';
    return { points: { w: ahead === 'w' ? 0.75 : 0.25, b: ahead === 'b' ? 0.75 : 0.25 }, adjudicated: true, material: left };
  }
  return { points: { w: 0.5, b: 0.5 }, adjudicated: false, material: left };
}

// A game that was stopped before its end can be carried on from where it stood: a game that ran
// to a move limit that has since been raised, a game cut off by a failed call or an account
// limit, a game that was on the boards when the run was stopped. Its record holds every answer
// of every turn, so the position and everything each side was told are built again by playing
// those answers through the umpire a second time; no model is asked anything for that part.
//
// A turn counts when it was played to its end. A game that was cut off in the middle of a turn has
// that turn's first answers in its record: they are left out, and the turn is played again.
const TURN_ENDS = ['played', 'forfeit', 'umpire', 'resign', 'timeout'];

export function finishedTurns(record) {
  const turns = (record && record.turns) || [];
  return turns.filter((turn) => turn.tries && turn.tries.length && TURN_ENDS.includes(turn.tries[turn.tries.length - 1].outcome));
}

// True for a finished game that stopped at a move limit lower than the one in force now.
export function cutShort(record, limits) {
  const outcome = record && record.outcome;
  return Boolean(outcome && !record.error && outcome.reason === 'plyLimit' && (!limits.maxPlies || outcome.plies < limits.maxPlies));
}

function lastNotes(turns, color) {
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    if (turns[t].color !== color) continue;
    for (let i = turns[t].tries.length - 1; i >= 0; i -= 1) {
      if (turns[t].tries[i].notes) return turns[t].tries[i].notes;
    }
  }
  return '';
}

// The counts of the record, without the turn that was cut off (the tokens of its calls were
// spent, so those stay).
function statsOf(record, kept) {
  const stats = { w: { ...blankStats(), ...((record.stats || {}).w || {}) }, b: { ...blankStats(), ...((record.stats || {}).b || {}) } };
  for (const turn of record.turns || []) {
    if (kept.includes(turn)) continue;
    const mine = stats[turn.color];
    if (!mine) continue;
    mine.turns -= 1;
    mine.ms -= turn.ms || 0;
    for (const attempt of turn.tries || []) {
      if (attempt.outcome === 'illegal') mine.illegal -= 1;
      if (attempt.outcome === 'invalid') mine.invalid -= 1;
      if (attempt.violation) mine.violations -= 1;
      if (attempt.late) mine.late -= 1;
    }
  }
  return stats;
}

function carryOnError(message) {
  const failure = new Error(`could not carry the game on: ${message}`);
  failure.carryOn = true;
  return failure;
}

export async function playGame({ id = '', mode = 'easy', white, black, seed = 1, limits = {}, keepText = 0, onTurn = null, resume = null }) {
  const hard = mode === 'hard';
  const L = { ...DEFAULT_LIMITS, ...limits };
  const rng = bots.makeRng(`${seed}:umpire`);
  const state = rl.createRoomState('BENCH', { hardMode: hard });
  rl.assignPlayer(state, 'white', white.name, () => '');
  rl.assignPlayer(state, 'black', black.name, () => '');
  const agents = { w: white, b: black };
  const seats = { w: rl.getPlayerByColor(state, 'w'), b: rl.getPlayerByColor(state, 'b') };
  // Everything each side has been told, in order. The room itself only keeps the last 40 events.
  const told = { w: [], b: [] };
  const seen = { w: 0, b: 0 };
  let stats = { w: blankStats(), b: blankStats() };
  const turns = [];
  let startedAt = Date.now();
  // The turns of an earlier start that are played again from the record, and where the game was
  // picked up (once for every time it was carried on).
  const script = resume ? finishedTurns(resume) : [];
  const carriedOn = resume && script.length ? [...(resume.carriedOn || [])] : [];
  let error = null;
  let stoppedForQuota = '';
  let quotaUntil = 0;

  const viewFor = (color) => rl.createView(state, { role: 'player', color });

  const movesSoFar = () => state.log.map((ply) => ({
    color: ply.color,
    san: ply.san,
    from: ply.from ? squareName(ply.from) : '',
    to: ply.to ? squareName(ply.to) : '',
    promotion: ply.promotion || '',
    capture: ply.capture ? ply.capture.square : '',
    forfeit: Boolean(ply.forfeit),
  }));

  // The game as it stands, in the shape of a finished game file without an outcome. The runner
  // saves it after every turn, so a game can be watched while it is played.
  const snapshot = () => ({
    id,
    mode,
    seed,
    startedAt,
    updatedAt: Date.now(),
    live: true,
    toMove: state.gameOver ? '' : state.turn,
    white: white.describe ? white.describe() : { name: white.name },
    black: black.describe ? black.describe() : { name: black.name },
    limits: L,
    stats,
    ...(carriedOn.length ? { carriedOn } : {}),
    moves: movesSoFar(),
    turns,
  });

  // The record has been played through: from here on the players are asked again. The counts,
  // the notes each side left itself and the time played so far are taken over from the record.
  function pickUp() {
    const before = resume.moves || [];
    const now = movesSoFar();
    for (let i = 0; i < now.length; i += 1) {
      if (!before[i] || before[i].san !== now[i].san) throw carryOnError(`ply ${i + 1} came out as ${now[i].san || 'a lost turn'}, the record has ${before[i] ? before[i].san || 'a lost turn' : 'nothing'}`);
    }
    stats = statsOf(resume, script);
    for (const color of ['w', 'b']) {
      const notes = lastNotes(script, color);
      if (notes && agents[color].recall) agents[color].recall(notes);
    }
    const played = Math.max(0, (resume.finishedAt || resume.updatedAt || resume.startedAt || 0) - (resume.startedAt || 0));
    startedAt = Date.now() - played;
    const outcome = resume.outcome || {};
    carriedOn.push({
      ply: state.log.length,
      at: Date.now(),
      // 'limit': the game had run to a move limit that was raised afterwards. 'stopped': it was cut off.
      why: outcome.reason === 'plyLimit' ? 'limit' : 'stopped',
      ...(outcome.reason === 'plyLimit' && resume.limits ? { limitWas: resume.limits.maxPlies } : {}),
    });
    if (onTurn) onTurn(null, state, snapshot);
  }

  function collect() {
    for (const color of ['w', 'b']) {
      const view = viewFor(color);
      for (const event of view.events) {
        if (event.id <= seen[color]) continue;
        told[color].push(event);
        seen[color] = event.id;
      }
      if (agents[color].observe) agents[color].observe(view);
    }
  }

  // The player is out of tries, or could not produce a move at all. The turn is lost. The room
  // only knows lost turns on hard rules, so on easy rules its hard-rules switch is held down for
  // this one step: the same event goes out to both seats and the same empty ply is recorded.
  // A player in check cannot pass (the king would be left to be taken): there the umpire plays a
  // random legal move, as it does everywhere when the run asks for the old rule.
  function umpireSteps(color, turn) {
    const inCheck = core.isInCheck(state.board, color);
    if (!inCheck && (hard || L.outOfTries !== 'umpire')) {
      const king = core.findKing(state.board, color);
      const was = state.hardMode;
      state.hardMode = true;
      rl.applyMove(state, seats[color], { from: king, to: king });
      state.hardMode = was;
      turn.tries.push({ move: '', outcome: 'forfeit', by: 'umpire' });
      stats[color].forfeits += 1;
      collect();
      // Both seats are told that the turn was lost. Mark the event, so the story can say that it
      // was lost for running out of tries and not for one more refused move.
      for (const seat of ['w', 'b']) {
        const last = told[seat][told[seat].length - 1];
        if (last && last.kind === 'forfeit') last.outOfTries = true;
      }
      return;
    } else {
      const legal = core.generateLegalMoves(state.board, color, state.enPassant);
      const move = legal[Math.floor(rng() * legal.length)];
      const result = rl.applyMove(state, seats[color], { from: move.from, to: move.to, promotion: move.promotion });
      turn.tries.push({ move: moveText(move), outcome: 'umpire', san: result.san || '' });
      stats[color].umpireMoves += 1;
      collect();
      // The player is told later that this move was the umpire's and not its own.
      for (let i = told[color].length - 1; i >= 0; i -= 1) {
        if (told[color][i].kind === 'move') {
          if (told[color][i].color === color) told[color][i].byUmpire = true;
          break;
        }
      }
      return;
    }
    collect();
  }

  collect();

  play: while (!state.gameOver && (!L.maxPlies || state.log.length < L.maxPlies)) {
    const color = state.turn;
    const agent = agents[color];
    const turn = { ply: state.log.length + 1, color, tries: [], ms: 0 };
    let illegal = 0;
    let invalid = 0;
    stats[color].turns += 1;
    // While the record is played through, the answers of this turn come from it. What the umpire
    // did in the turn (a lost turn, a move of its own) is not an answer: it happens again by itself.
    const recorded = turns.length < script.length ? script[turns.length] : null;
    const answers = recorded ? recorded.tries.filter((attempt) => attempt.by !== 'umpire' && attempt.outcome !== 'umpire') : null;

    for (;;) {
      const view = viewFor(color);
      const began = Date.now();
      let reply;
      if (answers) {
        const old = answers[turn.tries.length];
        if (!old || recorded.color !== color) throw carryOnError(`turn ${turn.ply} does not go the way the record has it`);
        // An answer that never reached the umpire is not read again: it only counts.
        reply = old.outcome === 'resign' ? { action: 'resign' } : old.outcome === 'timeout' ? { late: true, timedOut: true } : old.outcome === 'invalid' ? { move: '', replayedInvalid: true } : { move: old.move };
      } else try {
        reply = await agent.act({
          view,
          color,
          mode,
          told: told[color],
          tries: turn.tries,
          limits: L,
          illegalLeft: L.maxIllegalPerTurn ? L.maxIllegalPerTurn - illegal : null,
          invalidLeft: L.maxInvalidPerTurn ? L.maxInvalidPerTurn - invalid : null,
        });
      } catch (failure) {
        error = `${agent.name}: ${failure && failure.message ? failure.message : String(failure)}`;
        if (failure && failure.quota) {
          stoppedForQuota = agent.name;
          quotaUntil = Number(failure.resetAt) || 0;
        }
        turns.push(turn);
        break play;
      }
      reply = reply || {};
      const spent = Date.now() - began;
      turn.ms += spent;
      stats[color].ms += spent;
      if (reply.usage) {
        stats[color].tokensIn += reply.usage.in || 0;
        stats[color].tokensOut += reply.usage.out || 0;
        stats[color].tokensThink += reply.usage.think || 0;
        stats[color].costUsd += reply.usage.costUsd || 0;
        stats[color].calls += 1;
      }

      const attempt = { move: '', outcome: '' };
      if (keepText && reply.text) attempt.text = String(reply.text).slice(-keepText);
      if (reply.notes) attempt.notes = String(reply.notes).slice(0, 1000);

      if (reply.action === 'resign') {
        rl.resign(state, seats[color]);
        attempt.outcome = 'resign';
        turn.tries.push(attempt);
        collect();
        break;
      }

      if (reply.late && (L.lateLoses || reply.timedOut)) {
        // Out of time: the game is over. The room knows no such ending, so the player's game is
        // given up for it and the ending gets its own name.
        rl.resign(state, seats[color]);
        state.result = 'timeout';
        stats[color].late += 1;
        attempt.outcome = 'timeout';
        attempt.late = true;
        turn.tries.push(attempt);
        collect();
        break;
      }

      const parsed = reply.violation || reply.replayedInvalid ? null : (reply.intent || parseMove(reply.move));
      attempt.move = parsed ? moveText(parsed) : String(reply.move || '').slice(0, 24);
      // With no limit on refused tries, a move the umpire has refused in this turn is not one of
      // the moves the player may try any more: it is an unusable answer, so no player can go
      // round in a circle.
      const again = !L.maxIllegalPerTurn && parsed && !reply.replayedInvalid
        && turn.tries.some((earlier) => earlier.outcome === 'illegal' && earlier.move.slice(0, 4) === moveText(parsed).slice(0, 4));
      if (!parsed || again || !bots.isPlausible(view.board, color, parsed)) {
        invalid += 1;
        stats[color].invalid += 1;
        attempt.outcome = 'invalid';
        if (reply.violation) {
          // The answer came with tool use. It is not read, and it uses up one of the answers
          // the player has this turn, like any other unusable answer.
          stats[color].violations += 1;
          attempt.violation = String(reply.violation).slice(0, 200);
          attempt.reason = 'your answer used a tool, and there are no tools in this game: answer from the message alone';
        } else if (!parsed && reply.late) {
          stats[color].late += 1;
          attempt.late = true;
          attempt.reason = `no answer arrived within the time limit of ${Math.round(L.answerSeconds / 60)} minutes: decide sooner`;
        } else if (!parsed && reply.declined) {
          attempt.declined = true;
          attempt.reason = 'the service that runs you declined that request, so no answer arrived: answer with your NOTES line and your MOVE line only';
        } else if (!parsed && reply.cutOff) {
          attempt.reason = 'your answer was cut off at the length limit before it reached a MOVE line: reason more briefly and finish with the MOVE line';
        } else if (again) attempt.reason = `${attempt.move} was illegal earlier in this turn and is not one of the listed moves any more`;
        else attempt.reason = whyNotPlausible(view.board, color, parsed);
        turn.tries.push(attempt);
        if (L.maxInvalidPerTurn && invalid >= L.maxInvalidPerTurn) {
          if (L.outOfTries === 'interrupt') {
            error = `${agent.name}: no usable answer in ${invalid} tries in one turn (ply ${turn.ply})`;
            turns.push(turn);
            break play;
          }
          umpireSteps(color, turn);
          break;
        }
        continue;
      }

      const intent = settlePromotion(view.board, parsed);
      attempt.move = moveText(intent);
      const result = rl.applyMove(state, seats[color], intent);
      if (result.ok) {
        attempt.outcome = 'played';
        attempt.san = result.san;
        stats[color].played += 1;
        const ply = state.log[state.log.length - 1];
        if (ply.capture) stats[color].captures += 1;
        if (/[+#]$/.test(result.san)) stats[color].checks += 1;
        turn.tries.push(attempt);
        collect();
        break;
      }
      if (result.forfeited) {
        attempt.outcome = 'forfeit';
        stats[color].illegal += 1;
        stats[color].forfeits += 1;
        turn.tries.push(attempt);
        collect();
        break;
      }
      if (result.reason !== protocol.ERROR_CODES.ILLEGAL_MOVE) {
        // The room refused for another reason (it should not): stop instead of looping.
        error = `umpire refused ${attempt.move}: ${result.reason}`;
        turn.tries.push(attempt);
        turns.push(turn);
        break play;
      }
      attempt.outcome = 'illegal';
      illegal += 1;
      stats[color].illegal += 1;
      turn.tries.push(attempt);
      collect();
      if (L.maxIllegalPerTurn && illegal >= L.maxIllegalPerTurn) {
        umpireSteps(color, turn);
        break;
      }
    }

    if (recorded) {
      // The turn has to come out exactly as it did the first time. If it does not, the record and
      // the rules no longer fit, and the game must not be carried on from a position that is wrong.
      const shape = (one) => one.tries.map((attempt) => `${attempt.outcome}${attempt.outcome === 'invalid' ? '' : ` ${attempt.move}`}`).join(', ');
      if (shape(turn) !== shape(recorded)) throw carryOnError(`turn ${turn.ply} came out as "${shape(turn)}", the record has "${shape(recorded)}"`);
      // The record's own turn is kept: it has the texts, the notes and the time of the answers.
      turns.push(recorded);
      if (turns.length === script.length) pickUp();
    } else {
      turns.push(turn);
      if (onTurn) onTurn(turn, state, snapshot);
    }

    // The 50-move rule has to be claimed in the live game. Here the umpire claims it, since
    // neither player can count the other's moves. Repetition is left to the game's own fivefold
    // rule: on hard rules lost turns repeat a position quickly, and a threefold claim would end
    // games that are still being fought.
    if (!state.gameOver && rl.evaluateDrawEligibility(state, 'fiftyMove')) {
      rl.claimDraw(state, seats[state.turn], { reason: 'fiftyMove' });
      collect();
    }
  }

  // A seat may hold something open for the length of the game (a conversation): let it go.
  for (const agent of [white, black]) {
    try {
      if (agent.close) agent.close();
    } catch {
      // closing must not change the result
    }
  }

  const winner = state.winner === 'White' ? 'w' : state.winner === 'Black' ? 'b' : null;
  const reason = error ? 'error' : (state.gameOver ? state.result : 'plyLimit');
  const scored = error ? { points: null, adjudicated: false, material: material(state.board) }
    : scoreOutcome({ winner, reason, board: state.board, margin: L.adjudicationMargin, materialDecides: L.materialDecides });

  return {
    id,
    mode,
    seed,
    startedAt,
    finishedAt: Date.now(),
    white: white.describe ? white.describe() : { name: white.name },
    black: black.describe ? black.describe() : { name: black.name },
    limits: L,
    outcome: {
      winner,
      reason,
      plies: state.log.length,
      adjudicated: scored.adjudicated,
      material: scored.material,
      points: scored.points,
    },
    error,
    stoppedForQuota,
    ...(quotaUntil ? { quotaUntil } : {}),
    stats,
    ...(carriedOn.length ? { carriedOn } : {}),
    moves: movesSoFar(),
    turns,
  };
}
