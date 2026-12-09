(() => {
  // The Foggy Bench results page: reads results/index.json, a run's summary.json and, for a replay,
  // one game file. Boards are rebuilt from the move list with the game's own chess engine.
  const core = window.ChessCore;
  const sprites = window.BlendChessSprites;
  const $ = (id) => document.getElementById(id);
  const REFERENCE = ['random', 'hunter', 'tracker'];
  const PIECE_NAMES = { P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king' };

  const page = {
    run: '',
    summary: null,
    scope: 'all',
    player: '',
    versus: '',
    game: null,
    positions: [],
    index: 0,
    fog: 'all',
  };

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  async function getJson(path) {
    const response = await fetch(path, { cache: 'no-store' });
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return response.json();
  }

  const fixed = (value, digits = 1) => (value === null || value === undefined ? '-' : Number(value).toFixed(digits));
  const pointText = (value) => ({ 1: '1', 0: '0', 0.5: '½', 0.75: '¾', 0.25: '¼' }[value] ?? String(value));

  function setUrl() {
    const url = new URL(window.location.href);
    url.search = '';
    if (page.run) url.searchParams.set('run', page.run);
    if (page.game) url.searchParams.set('game', page.game.id);
    window.history.replaceState(null, '', url);
  }

  // --- Leaderboard -------------------------------------------------------------------------------

  const isArena = () => Boolean(page.summary && (page.summary.arena || page.summary.schedule === 'arena'));
  const scopeRows = () => (page.summary ? page.summary.leaderboard
    .map((row) => ({ row, part: page.scope === 'all' ? row : row.byMode[page.scope] }))
    .filter((item) => item.part) : []);
  const rank = (rows) => rows.sort((a, b) => (isArena()
    ? (b.part.percent ?? -1) - (a.part.percent ?? -1) || (b.row.rating - a.row.rating)
    : (b.part.foggy ?? -1) - (a.part.foggy ?? -1)));

  const COLUMNS = {
    score: ['SCORE', 'Share of all points the player took in this run, times 100'],
    foggy: ['FOGGY', 'Share of points taken from the three reference bots, averaged, times 100'],
    random: ['VS RANDOM', 'Points share against the random bot'],
    hunter: ['VS HUNTER', 'Points share against the hunter bot'],
    tracker: ['VS TRACKER', 'Points share against the tracker bot'],
    rating: ['RATING', 'Elo-style rating fitted to all games, random bot fixed at 500'],
    games: ['GAMES', ''],
    wdl: ['W / D / L', 'Wins, draws, losses; then games won and lost on material'],
    refused: ['REFUSED / TURN', 'Tries the umpire refused, per turn'],
    unusable: ['UNUSABLE / TURN', 'Answers that were not a possible move, per turn'],
    umpire: ['UMPIRE / 100', 'Turns the umpire had to play for the player (out of tries while in check), per 100 turns'],
    lost: ['LOST TURNS / 100', 'Turns lost, per 100 turns: a refused move on hard rules, or out of tries'],
    seconds: ['SEC / TURN', 'Seconds the player took per turn, all its tries together'],
    think: ['THINK / TURN', 'Reasoning tokens per turn, where the provider reports them'],
    tools: ['DISCARDED', 'Answers thrown away by the audit: the model reached for a tool, or the answer took more than one round with its program'],
  };

  function renderLeaderboard() {
    const summary = page.summary;
    const table = $('leaderboard');
    const body = table.querySelector('tbody');
    const rows = rank(scopeRows());
    const keys = isArena()
      ? ['score', 'foggy', 'rating', 'games', 'wdl', 'refused', 'unusable', 'lost', 'seconds', 'think', 'tools']
      : ['foggy', 'random', 'hunter', 'tracker', 'rating', 'games', 'wdl', 'refused', 'unusable', 'lost', 'umpire'];
    table.querySelector('thead tr').replaceChildren(
      el('th', { text: '#' }),
      el('th', { class: 'left', text: 'PLAYER' }),
      ...keys.map((key) => el('th', { title: COLUMNS[key][1] || null, text: COLUMNS[key][0] })));
    $('boardEmpty').classList.toggle('hidden', rows.length > 0);
    body.replaceChildren(...rows.map(({ row, part }, index) => {
      const versus = (name) => {
        const cell = part.versus && part.versus[name];
        if (name === row.name) return el('td', { text: '·' });
        if (!cell) return el('td', { text: '-' });
        return el('td', {}, fixed(cell.percent, 0), ' ', el('small', { text: `${cell.points}/${cell.games}` }));
      };
      const cells = {
        score: () => el('td', { class: 'score', text: fixed(part.percent, 1) }),
        foggy: () => el('td', { class: isArena() ? '' : 'score', text: fixed(part.foggy, 1) }),
        random: () => versus('random'),
        hunter: () => versus('hunter'),
        tracker: () => versus('tracker'),
        rating: () => el('td', { text: page.scope === 'all' ? String(row.rating) : '' }),
        games: () => el('td', { text: String(part.games) }),
        wdl: () => el('td', {}, `${part.wins} / ${part.draws} / ${part.losses} `, el('small', { text: `+${part.onMaterialWon} -${part.onMaterialLost}` })),
        refused: () => el('td', { text: fixed(part.illegalPerTurn, 2) }),
        unusable: () => el('td', { text: fixed(part.invalidPerTurn, 3) }),
        umpire: () => el('td', { text: fixed(part.umpirePer100, 1) }),
        lost: () => el('td', { text: fixed(part.forfeitsPer100, 1) }),
        seconds: () => el('td', { text: row.kind === 'bot' ? '' : fixed(part.secondsPerTurn, 0) }),
        think: () => el('td', { text: row.kind === 'bot' || !part.tokensThink ? '' : String(Math.round(part.tokensThink / Math.max(1, part.turns))) }),
        tools: () => el('td', { class: part.violations ? 'bad' : '', text: row.kind === 'bot' ? '' : String(part.violations || 0) }),
      };
      return el('tr', { class: row.reference ? 'reference' : '' },
        el('td', { text: String(index + 1) }),
        el('td', { class: 'left' }, row.name,
          row.reference ? el('span', { class: 'bench-tag', text: 'BOT' }) : null,
          row.effort ? el('small', { text: ` ${row.effort}` }) : null),
        ...keys.map((key) => cells[key]()));
    }));
    if (summary) {
      const limits = summary.limits || {};
      $('runMeta').textContent = `${summary.games.filter((game) => game.points).length} games · ${summary.modes.join(' and ')} rules · up to ${limits.maxPlies} plies a game · ${limits.maxIllegalPerTurn} refused tries a turn · updated ${new Date(summary.updatedAt).toLocaleString()}`;
    }
  }

  // --- Arena matrix ------------------------------------------------------------------------------

  const halves = (value) => {
    const whole = Math.floor(value);
    const rest = value - whole;
    const fraction = { 0.25: '¼', 0.5: '½', 0.75: '¾' }[rest] || '';
    if (!fraction) return String(Math.round(value * 100) / 100);
    return `${whole || ''}${fraction}`;
  };

  function renderMatrix() {
    const panel = $('matrixPanel');
    const summary = page.summary;
    const show = Boolean(summary) && (isArena() || summary.schedule === 'round-robin');
    panel.classList.toggle('hidden', !show);
    if (!show) return;
    const rows = rank(scopeRows());
    // Players that have not finished a game yet still get their row and column.
    for (const player of summary.players || []) {
      if (!rows.some(({ row }) => row.name === player.name)) {
        rows.push({ row: { name: player.name, reference: REFERENCE.includes(player.name), waiting: true }, part: { versus: {}, points: 0, games: 0 } });
      }
    }
    const table = $('matrix');
    table.querySelector('thead tr').replaceChildren(
      el('th', { text: '#' }),
      el('th', { class: 'left', text: 'PLAYER' }),
      ...rows.map(({ row }, index) => el('th', { title: row.name, text: String(index + 1) })),
      el('th', { title: 'Points taken out of games played', text: 'POINTS' }));
    table.querySelector('tbody').replaceChildren(...rows.map(({ row, part }, index) => el('tr', { class: `${row.reference ? 'reference' : ''}${row.waiting ? ' waiting' : ''}` },
      el('td', { text: String(index + 1) }),
      el('td', { class: 'left' }, row.name, row.reference ? el('span', { class: 'bench-tag', text: 'BOT' }) : null),
      ...rows.map(({ row: other }) => {
        if (other.name === row.name) return el('td', { class: 'cell self', text: '■' });
        const cell = part.versus && part.versus[other.name];
        if (!cell) return el('td', { class: 'cell none', text: '' });
        const tone = cell.percent > 50 ? 'win' : cell.percent < 50 ? 'loss' : 'even';
        return el('td', { class: `cell ${tone}` }, el('button', {
          type: 'button',
          title: `${row.name} against ${other.name}: ${cell.points} of ${cell.games}`,
          onclick: () => showPairing(row.name, other.name),
        }, halves(cell.points), el('small', { text: `/${cell.games}` })));
      }),
      part.games ? el('td', {}, halves(part.points), el('small', { text: `/${part.games}` })) : el('td', { text: '' }))));

    const progress = summary.progress;
    // A published copy of a run that is still going is marked as a snapshot: it is not live.
    const live = progress && !summary.snapshot && Date.now() - summary.updatedAt < 15 * 60 * 1000 && (progress.running.length || progress.left);
    if (live) {
      $('progressLine').textContent = `LIVE · ${progress.played} of ${progress.scheduled} games played · ${progress.running.length} on the boards now`;
      $('liveList').replaceChildren(...progress.running.map((game) => {
        const text = [`${game.white} v ${game.black} `, el('small', { text: `${game.mode} · ply ${game.plies}${game.waiting ? ' · waiting' : ''}` })];
        // A game that the run saves after every turn can be watched as it is played.
        if (!game.live) return el('li', { title: game.waiting || null }, ...text);
        return el('li', { class: 'watch' }, el('button', {
          type: 'button',
          title: game.waiting || 'Watch this game',
          'aria-current': page.game && page.game.id === game.id ? 'true' : null,
          onclick: () => openGame(game.id, { show: true }),
        }, ...text));
      }));
    } else {
      const unfinished = progress && progress.played < progress.scheduled;
      $('progressLine').textContent = !progress ? ''
        : unfinished ? `Snapshot of ${new Date(summary.updatedAt).toLocaleString()}: ${progress.played} of ${progress.scheduled} scheduled games played. The run was not finished at that time.`
          : `${progress.played} of ${progress.scheduled} scheduled games played`;
      $('liveList').replaceChildren();
    }
    const parked = progress ? Object.entries(progress.parked || {}) : [];
    $('parkedLine').textContent = parked.length
      ? `Not being given new games: ${parked.map(([name, held]) => `${name} (${held.why})`).join('; ')}.`
      : '';
  }

  function showPairing(one, two) {
    page.player = one;
    page.versus = two;
    renderPlayerFilter();
    renderGames();
    // One finished game between the two: open it at once. More than one: show the list to pick from.
    const between = (page.summary ? page.summary.games : []).filter((game) => game.points
      && ((game.white === one && game.black === two) || (game.white === two && game.black === one)));
    if (between.length === 1) openGame(between[0].id, { show: true });
    else $('gamesTitle').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // --- Games list --------------------------------------------------------------------------------

  function renderGames() {
    const summary = page.summary;
    const list = $('gameList');
    if (!summary) {
      list.replaceChildren();
      return;
    }
    const games = summary.games.filter((game) => game.points
      && (page.scope === 'all' || game.mode === page.scope)
      && (!page.player || game.white === page.player || game.black === page.player)
      && (!page.versus || game.white === page.versus || game.black === page.versus));
    // Games with a model in them first: those are the ones people come to watch.
    const weight = (game) => (REFERENCE.includes(game.white) ? 1 : 0) + (REFERENCE.includes(game.black) ? 1 : 0);
    games.sort((a, b) => weight(a) - weight(b) || a.id.localeCompare(b.id));
    if (!games.length) {
      list.replaceChildren(el('li', { class: 'empty-note', text: 'No games.' }));
      return;
    }
    list.replaceChildren(...games.map((game) => el('li', {}, el('button', {
      class: 'bench-game',
      type: 'button',
      'aria-current': page.game && page.game.id === game.id ? 'true' : null,
      onclick: () => openGame(game.id),
    },
    el('span', { class: 'result', text: `${pointText(game.points.w)}-${pointText(game.points.b)}` }),
    `${game.white} vs ${game.black}`,
    el('small', { text: `${game.mode} · ${reasonText(game)} · ${game.plies} plies` })))));
  }

  const REASONS = {
    checkmate: 'checkmate',
    resign: 'resignation',
    stalemate: 'stalemate',
    plyLimit: 'move limit',
    threefold: 'repetition',
    fivefold: 'repetition',
    fiftyMove: '50-move rule',
    seventyFiveMove: '75-move rule',
    insufficientMaterial: 'bare kings',
    kingCaptured: 'king captured',
  };

  function reasonText(game) {
    const reason = REASONS[game.reason] || game.reason;
    return game.adjudicated ? `${reason}, decided on material` : reason;
  }

  function renderPlayerFilter() {
    const select = $('playerFilter');
    const names = page.summary ? page.summary.leaderboard.map((row) => row.name) : [];
    select.replaceChildren(el('option', { value: '', text: 'All players' }), ...names.map((name) => el('option', { value: name, text: name })));
    select.value = names.includes(page.player) ? page.player : '';
    page.player = select.value;
    const versus = $('versusFilter');
    versus.replaceChildren(el('option', { value: '', text: 'against anyone' }), ...names.map((name) => el('option', { value: name, text: `against ${name}` })));
    versus.value = names.includes(page.versus) ? page.versus : '';
    page.versus = versus.value;
  }

  // --- Replay ------------------------------------------------------------------------------------

  const squares = [];

  function initBoard() {
    const board = $('board');
    for (let i = 0; i < 64; i += 1) {
      const square = el('div', { class: `sq ${(Math.floor(i / 8) + (i % 8)) % 2 ? 'dark' : 'light'}` });
      square.style.setProperty('--fog-delay', `${-Math.random() * 9}s`);
      squares.push(square);
      board.append(square);
    }
    document.documentElement.style.setProperty('--fog-url', `url("${sprites.fogTexture('#ffffff')}")`);
  }

  function buildPositions(moves) {
    let board = core.createInitialBoard();
    let enPassant = null;
    let turn = 'w';
    const positions = [{ board, last: null, capture: null }];
    for (const ply of moves) {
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

  function renderBoard() {
    const position = page.positions[page.index] || { board: core.createInitialBoard(), last: null, capture: null };
    for (let i = 0; i < 64; i += 1) {
      const r = Math.floor(i / 8);
      const c = i % 8;
      const piece = position.board[r][c];
      const visible = piece && (page.fog === 'all' || piece.color === page.fog);
      const square = squares[i];
      square.className = `sq ${(r + c) % 2 ? 'dark' : 'light'}`;
      if (page.fog !== 'all' && !visible) square.classList.add('fog');
      // In a player's view the opponent's move is not shown, only where something was taken.
      const mover = page.index % 2 === 1 ? 'w' : 'b';
      const showLast = position.last && (page.fog === 'all' || page.fog === mover);
      if (showLast && ((position.last.from.r === r && position.last.from.c === c) || (position.last.to.r === r && position.last.to.c === c))) square.classList.add('last');
      if (position.capture && position.capture.r === r && position.capture.c === c) square.classList.add('took');
      const children = [];
      if (visible) children.push(el('img', { class: 'piece', src: sprites.piece(piece.color, piece.type), alt: `${piece.color === 'w' ? 'White' : 'Black'} ${PIECE_NAMES[piece.type]}` }));
      if (r === 7) children.push(el('span', { class: 'coord file', text: 'abcdefgh'[c] }));
      if (c === 0) children.push(el('span', { class: 'coord rank', text: String(8 - r) }));
      square.replaceChildren(...children);
    }
  }

  function tryLine(attempt) {
    const move = attempt.move || '(nothing)';
    if (attempt.outcome === 'played') return el('p', { text: `${move} played${attempt.san ? ` (${attempt.san})` : ''}` });
    if (attempt.outcome === 'illegal') return el('p', { class: 'refused', text: `${move} refused` });
    if (attempt.outcome === 'forfeit') return el('p', { class: 'refused', text: attempt.by === 'umpire' ? 'out of tries: turn lost' : `${move} refused: turn lost` });
    if (attempt.outcome === 'invalid' && attempt.late) return el('p', { class: 'refused', text: 'no answer inside the time limit' });
    if (attempt.outcome === 'invalid' && attempt.violation) return el('p', { class: 'refused', text: `answer thrown away: ${attempt.violation}` });
    if (attempt.outcome === 'invalid') return el('p', { class: 'refused', text: `"${move}" is not a possible move` });
    if (attempt.outcome === 'umpire') return el('p', { text: `the umpire played ${move} for them` });
    if (attempt.outcome === 'resign') return el('p', { text: 'resigned' });
    return el('p', { text: `${move} ${attempt.outcome}` });
  }

  function renderTurn() {
    const game = page.game;
    const box = $('turnInfo');
    if (!game) {
      box.replaceChildren();
      return;
    }
    if (page.index === 0) {
      box.replaceChildren(el('p', { class: 'who', text: 'START' }), el('p', { text: `${game.white.name} has White, ${game.black.name} has Black. ${game.mode === 'hard' ? 'Hard rules: a refused move costs the turn.' : 'Easy rules: a refused move can be tried again.'}` }));
      return;
    }
    const turn = game.turns[page.index - 1];
    if (!turn) {
      box.replaceChildren();
      return;
    }
    const seat = turn.color === 'w' ? game.white : game.black;
    const notes = [...turn.tries].reverse().find((attempt) => attempt.notes);
    const lines = [
      el('p', { class: 'who', text: `${Math.ceil(turn.ply / 2)}. ${seat.name} (${turn.color === 'w' ? 'White' : 'Black'})` }),
      ...turn.tries.map(tryLine),
    ];
    if (notes) lines.push(el('p', { class: 'notes', text: `Notes: ${notes.notes}` }));
    box.replaceChildren(...lines);
  }

  function renderPlies() {
    const game = page.game;
    const list = $('plyList');
    if (!game) {
      list.replaceChildren(el('li', { class: 'empty-note', text: 'No game open.' }));
      return;
    }
    const rows = [];
    game.moves.forEach((ply, index) => {
      if (index % 2 === 0) rows.push(el('li', {}, el('span', { class: 'move-num', text: `${index / 2 + 1}.` })));
      rows[rows.length - 1].append(el('button', {
        class: `ply ply-button${ply.forfeit ? ' forfeit' : ''}${page.index === index + 1 ? ' current' : ''}`,
        type: 'button',
        text: ply.forfeit ? '--' : ply.san,
        onclick: () => step(index + 1),
      }));
    });
    list.replaceChildren(...rows);
    const current = list.querySelector('.current');
    if (current) current.scrollIntoView({ block: 'nearest' });
  }

  function renderReplay() {
    const game = page.game;
    if (game && game.live) {
      const mover = game.toMove === 'w' ? game.white.name : game.toMove === 'b' ? game.black.name : '';
      const minutes = Math.floor((Date.now() - (game.updatedAt || Date.now())) / 60000);
      const thinking = mover ? ` · ${mover} to move${minutes >= 1 ? `, thinking for ${minutes} min` : ''}` : '';
      $('replayHeader').replaceChildren(el('span', { class: 'live-badge', text: 'LIVE' }),
        ` ${game.white.name} (White) vs ${game.black.name} (Black) · ${game.mode} rules · ply ${game.moves.length}${thinking}`);
    } else if (!game) {
      $('replayHeader').textContent = 'Pick a game on the left.';
    } else {
      const outcome = game.outcome;
      const score = `${pointText(outcome.points.w)}-${pointText(outcome.points.b)}`;
      $('replayHeader').textContent = `${game.white.name} (White) vs ${game.black.name} (Black) · ${game.mode} rules · ${score}, ${reasonText({ reason: outcome.reason, adjudicated: outcome.adjudicated })}`;
    }
    $('replayLabel').textContent = `${page.index} / ${Math.max(0, page.positions.length - 1)}`;
    renderBoard();
    renderTurn();
    renderPlies();
  }

  function step(where, fromAutoplay = false) {
    // A step by hand takes over from the autoplay.
    if (!fromAutoplay) stopAutoplay();
    const last = page.positions.length - 1;
    const target = { first: 0, prev: page.index - 1, next: page.index + 1, last }[where];
    page.index = Math.max(0, Math.min(last, typeof where === 'number' ? where : target));
    renderReplay();
  }

  // --- Autoplay: the open game runs by itself, one move per tick -------------------------------

  let autoplayTimer = null;

  function showAutoplay() {
    const button = $('replayPlay');
    button.textContent = autoplayTimer ? 'PAUSE' : 'PLAY';
    button.setAttribute('aria-pressed', autoplayTimer ? 'true' : 'false');
  }

  function stopAutoplay() {
    if (autoplayTimer) clearInterval(autoplayTimer);
    autoplayTimer = null;
    showAutoplay();
  }

  function startAutoplay() {
    if (!page.game || page.positions.length < 2) return;
    stopAutoplay();
    // From the final position, PLAY starts the game over.
    if (page.index >= page.positions.length - 1) {
      page.index = 0;
      renderReplay();
    }
    autoplayTimer = setInterval(() => {
      if (page.index >= page.positions.length - 1) {
        stopAutoplay();
        return;
      }
      step('next', true);
      if (page.index >= page.positions.length - 1) stopAutoplay();
    }, Number($('replaySpeed').value) || 1000);
    showAutoplay();
  }

  function toggleAutoplay() {
    if (autoplayTimer) stopAutoplay();
    else startAutoplay();
  }

  // A finished game has a file under games/. A game in play has one under live/, rewritten
  // after every turn, until it ends.
  async function loadGame(id, liveFirst = false) {
    const paths = [`results/${page.run}/games/${id}.json`, `results/${page.run}/live/${id}.json`];
    if (liveFirst) paths.reverse();
    for (const file of paths) {
      try {
        return await getJson(file);
      } catch {
        // try the other place
      }
    }
    return null;
  }

  let liveTimer = null;

  function stopWatching() {
    if (liveTimer) clearInterval(liveTimer);
    liveTimer = null;
  }

  // Fetches a game in play again. Whoever is looking at the newest position is taken along to
  // the next one; whoever went back to look at an earlier move is left there.
  async function followLive() {
    const watched = page.game;
    if (!watched || !watched.live) {
      stopWatching();
      return;
    }
    if (document.hidden) return;
    const next = await loadGame(watched.id, true);
    if (!next || page.game !== watched) return;
    const atEnd = page.index >= page.positions.length - 1;
    page.game = next;
    if (next.moves.length !== watched.moves.length || !next.live) {
      page.positions = buildPositions(next.moves);
      if (atEnd && !autoplayTimer) page.index = page.positions.length - 1;
      else page.index = Math.min(page.index, page.positions.length - 1);
    }
    if (!next.live) {
      stopWatching();
      renderGames();
    }
    renderReplay();
  }

  async function openGame(id, { show = false } = {}) {
    stopAutoplay();
    stopWatching();
    const game = await loadGame(id);
    if (!game) {
      $('replayHeader').textContent = 'That game file could not be loaded.';
      return;
    }
    page.game = game;
    page.positions = buildPositions(game.moves);
    // A game in play opens at its newest position, a finished one at the start.
    page.index = game.live ? page.positions.length - 1 : 0;
    if (game.live) liveTimer = setInterval(followLive, 4000);
    setUrl();
    renderGames();
    renderMatrix();
    renderReplay();
    if (show) $('replayTitle').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // --- Runs --------------------------------------------------------------------------------------

  async function openRun(name, gameId = '') {
    page.run = name;
    stopAutoplay();
    stopWatching();
    page.game = null;
    page.positions = [{ board: core.createInitialBoard(), last: null, capture: null }];
    page.index = 0;
    try {
      page.summary = await getJson(`results/${name}/summary.json`);
    } catch {
      page.summary = null;
    }
    renderPlayerFilter();
    renderLeaderboard();
    renderMatrix();
    renderGames();
    renderReplay();
    if (gameId) await openGame(gameId);
    else setUrl();
  }

  // While a run is being played its summary keeps changing: fetch it again now and then, without
  // disturbing a replay that is open.
  async function refresh() {
    if (!page.run || document.hidden) return;
    let fresh = null;
    try {
      fresh = await getJson(`results/${page.run}/summary.json`);
    } catch {
      return;
    }
    if (!fresh || (page.summary && fresh.updatedAt === page.summary.updatedAt)) return;
    page.summary = fresh;
    renderPlayerFilter();
    renderLeaderboard();
    renderMatrix();
    renderGames();
  }

  async function boot() {
    initBoard();
    renderBoard();
    document.querySelectorAll('[data-scope]').forEach((button) => button.addEventListener('click', () => {
      page.scope = button.dataset.scope;
      document.querySelectorAll('[data-scope]').forEach((other) => other.classList.toggle('active', other === button));
      renderLeaderboard();
      renderMatrix();
      renderGames();
    }));
    document.querySelectorAll('[data-fog]').forEach((button) => button.addEventListener('click', () => {
      page.fog = button.dataset.fog;
      document.querySelectorAll('[data-fog]').forEach((other) => other.classList.toggle('active', other === button));
      renderBoard();
    }));
    document.querySelectorAll('[data-step]').forEach((button) => button.addEventListener('click', () => step(button.dataset.step)));
    document.addEventListener('keydown', (event) => {
      if (event.target.tagName === 'SELECT') return;
      if (event.key === 'ArrowLeft') step('prev');
      else if (event.key === 'ArrowRight') step('next');
      else if (event.key === ' ' && page.game && event.target.tagName !== 'BUTTON') {
        event.preventDefault();
        toggleAutoplay();
      }
    });
    $('replayPlay').addEventListener('click', toggleAutoplay);
    $('replaySpeed').addEventListener('change', () => {
      if (autoplayTimer) startAutoplay();
    });
    $('playerFilter').addEventListener('change', (event) => {
      page.player = event.target.value;
      renderGames();
    });
    $('versusFilter').addEventListener('change', (event) => {
      page.versus = event.target.value;
      renderGames();
    });
    $('runSelect').addEventListener('change', (event) => openRun(event.target.value));
    setInterval(refresh, 30000);

    let runs = [];
    try {
      runs = (await getJson('results/index.json')).runs || [];
    } catch {
      runs = [];
    }
    $('runSelect').replaceChildren(...runs.map((run) => el('option', { value: run.name, text: `${run.name} (${run.games} games)` })));
    if (!runs.length) {
      $('boardEmpty').classList.remove('hidden');
      renderPlies();
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const wanted = runs.some((run) => run.name === params.get('run')) ? params.get('run') : runs[0].name;
    $('runSelect').value = wanted;
    await openRun(wanted, params.get('game') || '');
  }

  boot();
})();
