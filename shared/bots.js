(function installBots() {
  // Computer players for the fog. A bot is handed exactly what a human player is handed: its own
  // redacted view (createView for its seat). It never sees the real board.
  //
  //   const bot = createBot('tracker', { seed: 7 });
  //   const intent = bot.choose(view);   // { from, to, promotion } for rl.applyMove / MOVE_INTENT
  //
  // Three kinds, weakest first:
  //   random   any move its own pieces could make
  //   hunter   recaptures, tries pawn captures, develops; no memory of where the enemy might be
  //   tracker  keeps a few hundred possible enemy set-ups that fit everything the umpire has said
  //            (its own moves and refusals, captures, checks) and picks the move that does best
  //            across them
  //
  // The same bots are the CPU opponents in the browser and the reference players of Foggy Bench.

  const core = globalThis.ChessCore;
  if (!core) throw new Error('chess-core.js must be loaded before shared/bots.js');

  const VALUE = { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0 };
  const other = core.otherColor;

  // --- Random numbers: seeded, so a benchmark game can be played again move for move -------------

  function hashSeed(value) {
    if (Number.isFinite(value)) return (Number(value) >>> 0) || 0x9e3779b9;
    const text = String(value == null ? '' : value);
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) || 0x9e3779b9;
  }

  function makeRng(seed) {
    let a = hashSeed(seed);
    return function rng() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const pick = (rng, list) => list[Math.floor(rng() * list.length)];

  // --- Moves ---------------------------------------------------------------------------------------

  const tryKey = (from, to) => `${from.r}${from.c}${to.r}${to.c}`;
  const sameSquare = (a, b) => Boolean(a && b && a.r === b.r && a.c === b.c);

  // Every move the given side's pieces could make if the rest of the board were empty or held
  // enemies: what the board shows a human as hint dots.
  function plausibleMoves(board, color) {
    const moves = [];
    for (let r = 0; r < 8; r += 1) {
      for (let c = 0; c < 8; c += 1) {
        const piece = board[r][c];
        if (piece && piece.color === color) moves.push(...core.generatePlausibleMovesForPiece(board, r, c));
      }
    }
    return moves;
  }

  function isPlausible(board, color, intent) {
    if (!intent || !intent.from || !intent.to) return false;
    const { from, to } = intent;
    if (![from.r, from.c, to.r, to.c].every((n) => Number.isInteger(n) && n >= 0 && n < 8)) return false;
    const piece = board[from.r][from.c];
    if (!piece || piece.color !== color) return false;
    return core.generatePlausibleMovesForPiece(board, from.r, from.c).some((move) => sameSquare(move.to, to));
  }

  const toIntent = (move) => ({ from: { ...move.from }, to: { ...move.to }, promotion: move.promotion || null });

  // --- Reading a view --------------------------------------------------------------------------------
  //
  // A view carries the umpire's recent events. digest() turns the new ones into plain observations:
  //   { type: 'ownMove', move: { from, to, promotion }, capture: { r, c } | null }
  //   { type: 'ownIllegal', from, to, forfeit }
  //   { type: 'oppMove', capture: { r, c } | null, check: [directions] }
  //   { type: 'oppIllegal', forfeit }
  // Everything an event group needs (the capture and the check that belong to a move) is added to
  // the log in one go, before any view is built, so looking ahead inside a batch is safe.

  function observationsFromEvents(events, view, color) {
    const out = [];
    for (let i = 0; i < events.length; i += 1) {
      const event = events[i];
      if (event.kind === 'illegal' || event.kind === 'forfeit') {
        const forfeit = event.kind === 'forfeit';
        if (event.color === color) out.push({ type: 'ownIllegal', from: event.from || null, to: event.to || null, forfeit });
        else out.push({ type: 'oppIllegal', forfeit });
      } else if (event.kind === 'move') {
        let capture = null;
        let check = [];
        for (let j = i + 1; j < events.length; j += 1) {
          const next = events[j];
          if (['move', 'illegal', 'forfeit', 'new_game'].includes(next.kind)) break;
          if (next.kind === 'capture' && next.color === event.color) capture = { r: next.r, c: next.c };
          if (next.kind === 'check' && next.color === color) check = next.directions || [];
        }
        if (event.color === color) {
          const ply = view.moves[event.ply - 1];
          out.push({ type: 'ownMove', move: { from: event.from, to: event.to, promotion: (ply && ply.promotion) || null }, capture });
        } else {
          out.push({ type: 'oppMove', capture, check });
        }
      }
    }
    return out;
  }

  // The same observations rebuilt from a full move list, for a bot that joins a game already under
  // way (a saved game opened again). Refused tries are not in the list; the bot just knows less.
  function observationsFromLog(log, color) {
    let board = core.createInitialBoard();
    let enPassant = null;
    let turn = 'w';
    const out = [];
    for (const ply of log || []) {
      if (ply.forfeit || !ply.from || !ply.to) {
        out.push(ply.color === color
          ? { type: 'ownIllegal', from: ply.from || null, to: ply.to || null, forfeit: true }
          : { type: 'oppIllegal', forfeit: true });
        enPassant = null;
        turn = other(turn);
        continue;
      }
      const legal = core.generateLegalMoves(board, turn, enPassant).find((move) => sameSquare(move.from, ply.from)
        && sameSquare(move.to, ply.to) && (move.promotion || null) === (ply.promotion || null));
      if (!legal) break;
      const applied = core.applyMove(board, legal, enPassant);
      const capture = ply.capture ? { r: ply.capture.r, c: ply.capture.c } : null;
      if (ply.color === color) {
        out.push({ type: 'ownMove', move: { from: ply.from, to: ply.to, promotion: ply.promotion || null }, capture });
      } else {
        out.push({ type: 'oppMove', capture, check: core.checkDirections(applied.board, color) });
      }
      board = applied.board;
      enPassant = applied.enPassant;
      turn = other(turn);
    }
    return out;
  }

  // What every bot keeps: its seat, how far it has read, and what was refused this turn.
  function makeBase(kind, options) {
    const base = {
      kind,
      rng: makeRng(options.seed == null ? Math.floor(Math.random() * 2 ** 31) : options.seed),
      // Tries allowed per turn before the bot only cares about a move being accepted.
      maxTries: Math.max(2, Number(options.maxTries) || 6),
      color: null,
      gameId: null,
      seen: 0,
      refused: new Set(),
      tries: 0,
      // Plies read so far. If it ever disagrees with the view, events were missed.
      plies: 0,
      // Tries refused on earlier turns and the ply they were refused at: whatever blocked them is
      // probably still there.
      refusedAt: new Map(),
    };

    base.apply = function apply(observation, hooks) {
      if (observation.type === 'ownIllegal') {
        if (observation.from && observation.to) {
          base.refused.add(tryKey(observation.from, observation.to));
          base.refusedAt.set(tryKey(observation.from, observation.to), base.plies);
        }
        base.tries += 1;
        if (hooks.ownIllegal) hooks.ownIllegal(observation);
        if (observation.forfeit) {
          base.refused.clear();
          base.tries = 0;
          base.plies += 1;
        }
      } else if (observation.type === 'ownMove') {
        if (hooks.ownMove) hooks.ownMove(observation);
        base.refused.clear();
        base.tries = 0;
        base.plies += 1;
      } else if (observation.type === 'oppMove') {
        if (hooks.oppMove) hooks.oppMove(observation);
        base.plies += 1;
      } else if (observation.type === 'oppIllegal') {
        if (hooks.oppIllegal) hooks.oppIllegal(observation);
        if (observation.forfeit) base.plies += 1;
      }
    };

    // Reads what is new in the view. Returns false when the bot is not a player in it.
    base.digest = function digest(view, hooks) {
      const color = view && view.you && view.you.role === 'player' ? view.you.color : null;
      if (!color) return false;
      if (base.color !== color || base.gameId !== view.gameId) {
        base.color = color;
        base.gameId = view.gameId;
        base.refused.clear();
        base.refusedAt.clear();
        base.tries = 0;
        base.plies = 0;
        // A rematch keeps the room's event log: this game starts after its new_game event.
        const start = [...view.events].reverse().find((event) => event.kind === 'new_game');
        base.seen = start ? start.id : 0;
        hooks.reset(view);
      }
      const fresh = view.events.filter((event) => event.id > base.seen);
      for (const observation of observationsFromEvents(fresh, view, color)) base.apply(observation, hooks);
      if (fresh.length) base.seen = fresh[fresh.length - 1].id;
      if (base.plies !== view.moves.length) {
        // Events were missed (a game joined late, or a very long run of refused tries pushed them
        // out of the log): what the bot believed no longer follows from what happened.
        base.plies = view.moves.length;
        base.refused.clear();
        base.tries = 0;
        if (hooks.lost) hooks.lost(view);
      }
      if (fresh.length && hooks.sync) hooks.sync(view);
      return true;
    };

    // How many plies ago this try was last refused, or Infinity.
    base.refusedAge = function refusedAge(move) {
      const at = base.refusedAt.get(tryKey(move.from, move.to));
      return at === undefined ? Infinity : base.plies - at;
    };

    base.candidates = function candidates(view) {
      return plausibleMoves(view.board, base.color)
        .filter((move) => !base.refused.has(tryKey(move.from, move.to)));
    };

    return base;
  }

  // --- random ------------------------------------------------------------------------------------------

  function createRandomBot(options = {}) {
    const base = makeBase('random', options);
    const hooks = { reset() {} };
    return {
      kind: 'random',
      observe(view) {
        base.digest(view, hooks);
      },
      replay() {},
      choose(view) {
        if (!base.digest(view, hooks)) return null;
        const moves = base.candidates(view);
        return moves.length ? toIntent(pick(base.rng, moves)) : null;
      },
    };
  }

  // --- hunter ------------------------------------------------------------------------------------------

  function forwardRanks(color, move) {
    return color === 'w' ? move.from.r - move.to.r : move.to.r - move.from.r;
  }

  function createHunterBot(options = {}) {
    const base = makeBase('hunter', options);
    let recapture = null;
    const hooks = {
      reset() {
        recapture = null;
      },
      ownMove() {
        recapture = null;
      },
      oppMove(observation) {
        recapture = observation.capture;
      },
    };

    function score(view, move) {
      const piece = view.board[move.from.r][move.from.c];
      const hard = view.hardMode && !(view.check && view.check.color === base.color);
      const inCheck = Boolean(view.check && view.check.color === base.color);
      const forward = forwardRanks(base.color, move);
      const distance = Math.max(Math.abs(move.to.r - move.from.r), Math.abs(move.to.c - move.from.c));
      let total = base.rng();
      if (move.promotion && move.promotion !== 'Q') total -= 5;
      // Refused a moment ago: the same blocker is most likely still in the way.
      const age = base.refusedAge(move);
      if (age < 8) total -= 3 - 0.35 * age;
      if (recapture && sameSquare(move.to, recapture)) total += 6 - 0.3 * VALUE[piece.type];
      if (piece.type === 'P') {
        if (move.from.c !== move.to.c) {
          // A capture try: free information on easy rules, a lost turn on hard ones.
          if (!(recapture && sameSquare(move.to, recapture))) total += hard ? -2.5 : (base.tries < 2 ? 0.9 : -1.5);
        } else {
          total += 0.5 + 0.12 * forward + (Math.abs(move.to.c - 3.5) < 1 ? 0.3 : 0);
        }
      } else if (piece.type === 'K') {
        total += move.castling ? 1.2 : (inCheck ? 2 : -1.2);
      } else {
        const homeRow = base.color === 'w' ? 7 : 0;
        if ((piece.type === 'N' || piece.type === 'B') && move.from.r === homeRow) total += 0.6;
        total += 0.1 * forward;
        // On hard rules a long slide is more likely to bump into something and cost the turn.
        if (piece.type !== 'N') total += hard ? -0.15 * (distance - 1) : 0.04 * distance;
      }
      return total;
    }

    return {
      kind: 'hunter',
      observe(view) {
        base.digest(view, hooks);
      },
      replay() {},
      choose(view) {
        if (!base.digest(view, hooks)) return null;
        const moves = base.candidates(view);
        if (!moves.length) return null;
        let best = null;
        let bestScore = -Infinity;
        for (const move of moves) {
          const value = score(view, move);
          if (value > bestScore) {
            bestScore = value;
            best = move;
          }
        }
        return toIntent(best);
      },
    };
  }

  // --- tracker -----------------------------------------------------------------------------------------

  function attackerTypes(board, r, c, color) {
    const types = [];
    for (let sr = 0; sr < 8; sr += 1) {
      for (let sc = 0; sc < 8; sc += 1) {
        const piece = board[sr][sc];
        if (piece && piece.color === color && core.pieceAttacksSquare(board, sr, sc, r, c)) types.push(piece.type);
      }
    }
    return types;
  }

  const KNIGHT_STEPS = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  const ROOK_STEPS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const BISHOP_STEPS = [[-1, -1], [-1, 1], [1, -1], [1, 1]];

  // For every square: the cheapest piece of `color` attacking it (0: none, 99: only the king),
  // whether a pawn attacks it, and how many pieces do.
  function attackMap(board, color) {
    const cheapest = new Array(64).fill(0);
    const pawn = new Array(64).fill(false);
    const count = new Array(64).fill(0);
    const mark = (r, c, type) => {
      if (r < 0 || r > 7 || c < 0 || c > 7) return;
      const index = r * 8 + c;
      const value = type === 'K' ? 99 : VALUE[type];
      if (!cheapest[index] || value < cheapest[index]) cheapest[index] = value;
      if (type === 'P') pawn[index] = true;
      count[index] += 1;
    };
    for (let r = 0; r < 8; r += 1) {
      for (let c = 0; c < 8; c += 1) {
        const piece = board[r][c];
        if (!piece || piece.color !== color) continue;
        if (piece.type === 'P') {
          const dir = color === 'w' ? -1 : 1;
          mark(r + dir, c - 1, 'P');
          mark(r + dir, c + 1, 'P');
        } else if (piece.type === 'N') {
          for (const [dr, dc] of KNIGHT_STEPS) mark(r + dr, c + dc, 'N');
        } else if (piece.type === 'K') {
          for (const [dr, dc] of [...ROOK_STEPS, ...BISHOP_STEPS]) mark(r + dr, c + dc, 'K');
        } else {
          const steps = piece.type === 'R' ? ROOK_STEPS : piece.type === 'B' ? BISHOP_STEPS : [...ROOK_STEPS, ...BISHOP_STEPS];
          for (const [dr, dc] of steps) {
            let tr = r + dr;
            let tc = c + dc;
            while (tr >= 0 && tr < 8 && tc >= 0 && tc < 8) {
              mark(tr, tc, piece.type);
              if (board[tr][tc]) break;
              tr += dr;
              tc += dc;
            }
          }
        }
      }
    }
    return { cheapest, pawn, count };
  }

  function sameDirections(a, b) {
    if (a.length !== b.length) return false;
    return a.every((item) => b.includes(item));
  }

  // The legal move from -> to in this world, already applied, or null. promotion undefined: any.
  function legalIn(world, color, from, to, promotion) {
    const piece = world.board[from.r][from.c];
    if (!piece || piece.color !== color) return null;
    for (const move of core.generatePseudoMovesForPiece(world.board, from.r, from.c, world.ep)) {
      if (!sameSquare(move.to, to)) continue;
      if (promotion !== undefined && (move.promotion || null) !== (promotion || null)) continue;
      const applied = core.applyMove(world.board, move, world.ep);
      return core.isInCheck(applied.board, color) ? null : { move, applied };
    }
    return null;
  }

  function createTrackerBot(options = {}) {
    const base = makeBase('tracker', options);
    const size = Math.max(20, Number(options.particles) || 160);
    const evalSize = Math.max(10, Number(options.evalParticles) || 48);
    const rng = base.rng;
    // Each world is one guess at the whole board: the bot's real pieces plus a possible enemy set-up.
    let worlds = [];
    // How often no world fitted the umpire and the worlds had to be patched (for tuning and tests).
    const patches = { ownMove: 0, ownIllegal: 0, oppMove: 0, updates: 0 };

    function startWorlds() {
      worlds = [];
      for (let i = 0; i < size; i += 1) worlds.push({ board: core.createInitialBoard(), ep: null });
    }

    function refill(survivors) {
      if (!survivors.length) return false;
      const next = survivors.slice(0, size);
      while (next.length < size) {
        const source = pick(rng, survivors);
        next.push({ board: core.cloneBoard(source.board), ep: source.ep ? { ...source.ep } : null });
      }
      worlds = next;
      return true;
    }

    // Moves a random enemy piece (the king only as a last resort) to `target`, or to a random empty
    // square. Used to patch a world up when no world fits what the umpire said.
    function relocateEnemy(board, enemy, target) {
      const pieces = [];
      const empties = [];
      for (let r = 0; r < 8; r += 1) {
        for (let c = 0; c < 8; c += 1) {
          const piece = board[r][c];
          if (!piece) empties.push({ r, c });
          else if (piece.color === enemy && piece.type !== 'K') pieces.push({ r, c });
        }
      }
      if (!pieces.length) return false;
      const from = pick(rng, pieces);
      const piece = board[from.r][from.c];
      let to = target;
      if (!to) {
        const allowed = empties.filter((square) => piece.type !== 'P' || (square.r !== 0 && square.r !== 7));
        if (!allowed.length) return false;
        to = pick(rng, allowed);
      } else if (piece.type === 'P' && (to.r === 0 || to.r === 7)) {
        return false;
      }
      board[to.r][to.c] = { ...piece, hasMoved: true };
      board[from.r][from.c] = null;
      return true;
    }

    // Tries a few random patches of `world` until `accept` holds for the patched copy.
    function repair(world, enemy, accept, target = null, attempts = 24) {
      for (let i = 0; i < attempts; i += 1) {
        const copy = { board: core.cloneBoard(world.board), ep: null };
        let ok = relocateEnemy(copy.board, enemy, target && i % 3 !== 2 ? target : null);
        if (ok && i >= attempts / 2) ok = relocateEnemy(copy.board, enemy, null);
        if (!ok) continue;
        const result = accept(copy);
        if (result) return result === true ? copy : result;
      }
      return null;
    }

    function onOwnMove({ move, capture }) {
      const me = base.color;
      const fits = (world) => {
        const hit = legalIn(world, me, move.from, move.to, move.promotion);
        if (!hit) return null;
        const taken = Boolean(hit.applied.captured);
        if (taken !== Boolean(capture)) return null;
        return { board: hit.applied.board, ep: hit.applied.enPassant };
      };
      const survivors = [];
      for (const world of worlds) {
        const next = fits(world);
        if (next) survivors.push(next);
      }
      patches.updates += 1;
      if (refill(survivors)) return;
      patches.ownMove += 1;
      // No world allowed the move. Patch: clear or fill the squares that mattered, else force it.
      const patched = [];
      for (const world of worlds) {
        const fixed = repair(world, other(me), fits, capture ? move.to : null);
        if (fixed) {
          patched.push(fixed);
          continue;
        }
        const board = core.cloneBoard(world.board);
        const piece = board[move.from.r][move.from.c];
        if (!piece) continue;
        if (board[move.to.r][move.to.c] && board[move.to.r][move.to.c].type === 'K') continue;
        board[move.to.r][move.to.c] = { ...piece, hasMoved: true, type: move.promotion || piece.type };
        board[move.from.r][move.from.c] = null;
        patched.push({ board, ep: null });
      }
      if (!refill(patched)) startFromOwn(null);
    }

    function onOwnIllegal({ from, to, forfeit }) {
      const me = base.color;
      if (from && to) {
        const survivors = worlds.filter((world) => !legalIn(world, me, from, to, undefined));
        patches.updates += 1;
        if (!refill(survivors)) {
          patches.ownIllegal += 1;
          const patched = [];
          for (const world of worlds) {
            const fixed = repair(world, other(me), (copy) => !legalIn(copy, me, from, to, undefined), to, 12);
            patched.push(fixed || world);
          }
          worlds = patched;
        }
      }
      if (forfeit) for (const world of worlds) world.ep = null;
    }

    function onOppMove({ capture, check }) {
      const me = base.color;
      const enemy = other(me);
      const sample = (world) => {
        const fits = [];
        let total = 0;
        for (const move of core.generatePseudoMoves(world.board, enemy, world.ep)) {
          const target = world.board[move.to.r][move.to.c];
          const takes = Boolean(target) || move.enPassant;
          if (capture) {
            if (!takes) continue;
            const square = move.enPassant ? { r: move.from.r, c: move.to.c } : move.to;
            if (!sameSquare(square, capture)) continue;
          } else if (takes) {
            continue;
          }
          const applied = core.applyMove(world.board, move, world.ep);
          if (core.isInCheck(applied.board, enemy)) continue;
          if (!sameDirections(core.checkDirections(applied.board, me), check)) continue;
          const piece = world.board[move.from.r][move.from.c];
          let weight = 1;
          if (piece.type === 'K' && !move.castling) weight = 0.35;
          if (move.promotion && move.promotion !== 'Q') weight = 0.1;
          total += weight;
          fits.push({ applied, weight });
        }
        if (!fits.length) return null;
        let at = rng() * total;
        for (const item of fits) {
          at -= item.weight;
          if (at <= 0) return { board: item.applied.board, ep: item.applied.enPassant };
        }
        const last = fits[fits.length - 1];
        return { board: last.applied.board, ep: last.applied.enPassant };
      };
      const survivors = [];
      for (const world of worlds) {
        const next = sample(world);
        if (next) survivors.push(next);
      }
      patches.updates += 1;
      if (refill(survivors)) return;
      patches.oppMove += 1;
      // Nothing fits: the real enemy is somewhere no world has it. Patch each world so the position
      // at least agrees with the capture and the check that were announced.
      const fitsNow = (copy) => {
        if (capture) {
          const piece = copy.board[capture.r][capture.c];
          if (!piece || piece.color !== enemy) return false;
        }
        if (core.isInCheck(copy.board, enemy)) return false;
        return sameDirections(core.checkDirections(copy.board, me), check);
      };
      const patched = [];
      for (const world of worlds) {
        const start = { board: core.cloneBoard(world.board), ep: null };
        if (capture) start.board[capture.r][capture.c] = null;
        const fixed = repair(start, enemy, fitsNow, capture);
        if (fixed) patched.push(fixed);
        else if (!capture) patched.push({ board: world.board, ep: null });
        else if (relocateEnemy(start.board, enemy, capture)) patched.push(start);
      }
      if (!refill(patched)) startFromOwn(null);
    }

    // Last resort, and what a bot that joins late without a move list starts from: the bot's real
    // pieces, and the enemy on its starting squares where those are free.
    function startFromOwn(view) {
      const me = base.color;
      const enemy = other(me);
      const own = view ? view.board : (worlds[0] ? worlds[0].board : core.createInitialBoard());
      const board = core.createInitialBoard();
      for (let r = 0; r < 8; r += 1) {
        for (let c = 0; c < 8; c += 1) {
          const mine = own[r][c] && own[r][c].color === me ? { ...own[r][c] } : null;
          const theirs = board[r][c] && board[r][c].color === enemy ? board[r][c] : null;
          board[r][c] = mine || theirs;
        }
      }
      worlds = [];
      for (let i = 0; i < size; i += 1) worlds.push({ board: core.cloneBoard(board), ep: null });
    }

    // The bot's own pieces are facts: make every world agree with the view.
    function syncOwn(view) {
      const me = base.color;
      const enemy = other(me);
      for (const world of worlds) {
        for (let r = 0; r < 8; r += 1) {
          for (let c = 0; c < 8; c += 1) {
            const real = view.board[r][c];
            const guess = world.board[r][c];
            if (real && real.color === me) {
              if (guess && guess.color === enemy && guess.type === 'K') {
                // The enemy king cannot be here: put it on any free square.
                world.board[r][c] = null;
                const free = [];
                for (let fr = 0; fr < 8; fr += 1) for (let fc = 0; fc < 8; fc += 1) if (!world.board[fr][fc] && !view.board[fr][fc]) free.push({ r: fr, c: fc });
                if (free.length) {
                  const spot = pick(rng, free);
                  world.board[spot.r][spot.c] = guess;
                }
              }
              if (!guess || guess.color !== me || guess.type !== real.type) world.board[r][c] = { ...real };
            } else if (guess && guess.color === me) {
              world.board[r][c] = null;
            }
          }
        }
      }
    }

    const hooks = {
      reset: startWorlds,
      lost: (view) => startFromOwn(view),
      ownMove: onOwnMove,
      ownIllegal: onOwnIllegal,
      oppMove: onOppMove,
      oppIllegal(observation) {
        if (observation.forfeit) for (const world of worlds) world.ep = null;
      },
      sync: syncOwn,
    };

    // A plain, solid start (e3/e6, d4/d5, knight, bishop, castle). It shuts the diagonal to f2/f7,
    // which is where the quick mates come from when you cannot see the queen and bishop line up.
    const OPENING = {
      w: [[6, 4, 5, 4], [6, 3, 4, 3], [7, 6, 5, 5], [7, 5, 6, 4], [7, 4, 7, 6]],
      b: [[1, 4, 2, 4], [1, 3, 3, 3], [0, 6, 2, 5], [0, 5, 1, 4], [0, 4, 0, 6]],
    };

    // The next opening move that is still there to be played, if the game is young enough.
    function openingMove(view, moves) {
      if (base.plies >= 20 || (view.check && view.check.color === base.color)) return null;
      for (const [fr, fc, tr, tc] of OPENING[base.color]) {
        const move = moves.find((item) => item.from.r === fr && item.from.c === fc && item.to.r === tr && item.to.c === tc);
        if (move && base.refusedAge(move) > 6) return move;
      }
      return null;
    }

    function positional(view, move) {
      const me = base.color;
      const piece = view.board[move.from.r][move.from.c];
      const forward = forwardRanks(me, move);
      const rank = me === 'w' ? 7 - move.to.r : move.to.r;
      const centre = 3.5 - Math.max(Math.abs(move.to.r - 3.5), Math.abs(move.to.c - 3.5));
      const homeRow = me === 'w' ? 7 : 0;
      if (piece.type === 'P') {
        return 0.07 * forward + (rank >= 5 ? 0.18 * (rank - 4) : 0) + 0.02 * (3.5 - Math.abs(move.to.c - 3.5));
      }
      if (piece.type === 'K') {
        if (move.castling) return 0.5;
        return view.check && view.check.color === me ? 0 : -0.3;
      }
      let total = 0.04 * centre + 0.02 * forward;
      if ((piece.type === 'N' || piece.type === 'B') && move.from.r === homeRow) total += 0.25;
      return total;
    }

    // What a move is worth in one world: what it takes, what it risks, and whether it checks.
    // `maps` are that world's attack maps from before the move (see attackMap).
    function worth(view, world, hit, move, maps, pieces) {
      const me = base.color;
      const enemy = other(me);
      const after = hit.applied.board;
      const hard = view.hardMode;
      let total = 0;
      const taken = hit.applied.captured;
      if (taken) total += VALUE[taken.type];
      if (move.promotion) total += VALUE[move.promotion] - 1;

      // The enemy takes at most one piece next turn: count the worst loss. After a capture the
      // enemy knows the square; otherwise they would have to stumble on the piece, which pawn
      // capture tries make likelier on easy rules.
      const threats = taken ? attackMap(after, enemy) : maps.enemy;
      const mover = view.board[move.from.r][move.from.c];
      const pawnPush = mover.type === 'P' && move.from.c === move.to.c;
      let worst = 0;
      for (const piece of pieces) {
        const moved = piece.r === move.from.r && piece.c === move.from.c;
        const index = moved ? move.to.r * 8 + move.to.c : piece.r * 8 + piece.c;
        const type = moved && move.promotion ? move.promotion : piece.type;
        const cheapest = threats.cheapest[index];
        if (!cheapest || type === 'K') continue;
        const defenders = maps.own.count[index] - (moved && !pawnPush && !move.castling ? 1 : 0);
        const loss = defenders > 0 ? Math.max(0, VALUE[type] - cheapest) : VALUE[type];
        const found = moved && taken ? 0.85 : (threats.pawn[index] && !hard ? 0.5 : 0.15);
        if (found * loss > worst) worst = found * loss;
      }
      total -= worst;

      if (!move.castling) {
        const king = core.findKing(after, enemy);
        if (king) {
          for (let dr = -1; dr <= 1; dr += 1) {
            for (let dc = -1; dc <= 1; dc += 1) {
              const r = king.r + dr;
              const c = king.c + dc;
              if ((dr || dc) && core.inBounds(r, c) && core.pieceAttacksSquare(after, move.to.r, move.to.c, r, c)) total += 0.05;
            }
          }
        }
      }

      if (core.isInCheck(after, enemy)) {
        total += core.hasLegalMoves(after, enemy, hit.applied.enPassant) ? 0.4 : 100;
      }
      return total;
    }

    return {
      kind: 'tracker',
      observe(view) {
        base.digest(view, hooks);
      },
      // Catches up on a game already under way from its move list (see observationsFromLog).
      replay(view, observations) {
        const color = view && view.you && view.you.role === 'player' ? view.you.color : null;
        if (!color) return;
        base.color = color;
        base.gameId = view.gameId;
        base.refused.clear();
        base.tries = 0;
        startWorlds();
        base.plies = 0;
        for (const observation of observations || []) base.apply(observation, hooks);
        base.seen = view.events.reduce((max, event) => Math.max(max, event.id), 0);
        if (base.plies !== view.moves.length) {
          base.plies = view.moves.length;
          startFromOwn(view);
        }
        syncOwn(view);
      },
      choose(view) {
        if (!base.digest(view, hooks)) return null;
        const me = base.color;
        const moves = base.candidates(view).filter((move) => !move.promotion || move.promotion === 'Q' || move.promotion === 'N');
        if (!moves.length) return null;
        const inCheck = Boolean(view.check && view.check.color === me);
        const refusalCost = view.hardMode && !inCheck ? 0.9 : 0.03;
        const sample = [];
        const count = Math.min(evalSize, worlds.length);
        const offset = Math.floor(rng() * worlds.length);
        const stride = Math.max(1, Math.floor(worlds.length / count));
        for (let i = 0; i < count; i += 1) sample.push(worlds[(offset + i * stride) % worlds.length]);

        const enemy = other(me);
        const maps = sample.map((world) => ({ enemy: attackMap(world.board, enemy), own: attackMap(world.board, me) }));
        const pieces = [];
        for (let r = 0; r < 8; r += 1) {
          for (let c = 0; c < 8; c += 1) {
            const piece = view.board[r][c];
            if (piece && piece.color === me) pieces.push({ r, c, type: piece.type });
          }
        }

        const lastChance = base.tries >= base.maxTries - 1;
        const freeTries = refusalCost < 0.5 && base.tries < base.maxTries - 2;
        const book = openingMove(view, moves);
        let best = null;
        let bestScore = -Infinity;
        for (const move of moves) {
          let total = 0;
          let accepted = 0;
          for (let i = 0; i < sample.length; i += 1) {
            const hit = legalIn(sample[i], me, move.from, move.to, move.promotion);
            if (!hit) {
              total -= refusalCost;
              continue;
            }
            accepted += 1;
            total += worth(view, sample[i], hit, move, maps[i], pieces);
          }
          const share = accepted / sample.length;
          let value = total / sample.length + positional(view, move) * share + rng() * 0.04;
          // A pawn capture that might be there is worth a try while tries are free: a refusal
          // still says the square is empty.
          const piece = view.board[move.from.r][move.from.c];
          if (freeTries && piece.type === 'P' && move.from.c !== move.to.c && share >= 0.04) value += 0.3;
          // The opening move wins unless something clearly better is on (a capture, a recapture).
          if (move === book) value += 0.7 * share;
          // Nearly out of tries: a move that is accepted matters more than a clever one.
          if (lastChance) value = share * 10 + Math.max(-1, Math.min(1, value)) * 0.1;
          if (value > bestScore) {
            bestScore = value;
            best = move;
          }
        }
        return toIntent(best);
      },
      // For tests and tuning: how many of the worlds agree with the real board on enemy squares.
      debugWorlds() {
        return worlds;
      },
      debugPatches() {
        return { ...patches };
      },
    };
  }

  // --- Registry ----------------------------------------------------------------------------------------

  const KINDS = {
    random: { label: 'RANDOM', level: 1, create: createRandomBot },
    hunter: { label: 'HUNTER', level: 2, create: createHunterBot },
    tracker: { label: 'TRACKER', level: 3, create: createTrackerBot },
  };

  function createBot(kind, options = {}) {
    const entry = KINDS[kind];
    if (!entry) throw new Error(`Unknown bot kind: ${kind}`);
    return entry.create(options);
  }

  const botExports = {
    KINDS,
    VALUE,
    createBot,
    makeRng,
    hashSeed,
    plausibleMoves,
    isPlausible,
    observationsFromLog,
    observationsFromEvents,
  };

  globalThis.BlendChessBots = botExports;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = botExports;
  }
})();
