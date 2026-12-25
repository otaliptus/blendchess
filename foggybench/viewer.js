// The Foggy Bench results page. It reads results/index.json and one run's summary.json; the chess
// engine and a game's own file are fetched only when a game is opened. Everything that comes from
// a file is put on the page as text, never as markup.
(() => {
  const $ = (id) => document.getElementById(id);
  const state = { run: '', summary: null, mode: '', sort: '', player: '', versus: '', shown: 20, game: null, positions: [], at: 0, fog: '' };

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    }
    node.append(...children.flat().filter((child) => child != null && child !== false).map((child) => (child instanceof Node ? child : String(child))));
    return node;
  }

  // "no-cache" asks the server whether the file has changed and reuses the copy if it has not.
  const json = (path) => fetch(path, { cache: 'no-cache' }).then((answer) => {
    if (!answer.ok) throw new Error(`${path}: ${answer.status}`);
    return answer.json();
  });

  // gpt-6.2-sol -> GPT-6.2 Sol, opus-5.6 -> Opus 5.6
  const nice = (name) => String(name).split('-').map((part) => (/^(gpt|glm)$/.test(part) || /^\d+b$/.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ').replace(/^GPT /, 'GPT-');
  const points = (value) => {
    const whole = Math.floor(value);
    const rest = { 0.25: '¼', 0.5: '½', 0.75: '¾' }[value - whole] || '';
    return rest && !whole ? rest : `${whole}${rest}`;
  };
  const result = (score) => `${points(score.w)}–${points(score.b)}`;
  const time = (seconds) => (seconds < 90 ? `${Math.round(seconds)} s` : seconds < 5400 ? `${Math.round(seconds / 60)} min` : `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min`);
  const REASONS = {
    checkmate: 'checkmate', resign: 'resignation', timeout: 'out of time', stalemate: 'stalemate', plyLimit: 'stopped at the move limit',
    threefold: 'repetition', fivefold: 'repetition', fiftyMove: '50-move rule', seventyFiveMove: '75-move rule',
    insufficientMaterial: 'not enough pieces to mate', kingCaptured: 'king captured',
  };
  const how = (game) => `${REASONS[game.reason] || game.reason}${game.adjudicated ? ', decided on material' : ''}`;

  const arena = () => Boolean(state.summary.arena || state.summary.schedule === 'arena');
  const finished = () => state.summary.games.filter((game) => game.points);
  const live = () => {
    const { progress, snapshot, updatedAt } = state.summary;
    return Boolean(progress && !snapshot && Date.now() - updatedAt < 15 * 60000 && ((progress.running || []).length || progress.left));
  };
  const link = (game) => `?run=${encodeURIComponent(state.run)}${game ? `&game=${encodeURIComponent(game)}` : ''}`;

  // --- Overview ---------------------------------------------------------------------------------

  const COLUMNS = [
    { key: 'points', label: 'Points', cls: 'pts', value: (p) => p.points, text: points },
    { key: 'share', label: 'Score', title: 'Points taken, as a share of the points that could be won', value: (p) => (arena() ? p.percent : p.foggy ?? p.percent), text: (v) => [el('span', { class: 'bar' }, el('i', { style: `width:${Math.round(v)}%` })), el('span', { class: 'pct' }, `${Math.round(v)}%`)] },
    { key: 'games', label: 'Games', value: (p) => p.games },
    { key: 'won', label: 'Won', cls: 'mid', value: (p) => p.wins + (p.onMaterialWon || 0) },
    { key: 'drawn', label: 'Drawn', cls: 'mid', value: (p) => p.draws },
    { key: 'lost', label: 'Lost', cls: 'mid', value: (p) => p.losses + (p.onMaterialLost || 0) },
    { key: 'illegal', label: 'Illegal / turn', cls: 'extra', title: 'Moves the umpire refused, per turn', value: (p) => p.illegalPerTurn, text: (v) => v.toFixed(2) },
    { key: 'seconds', label: 'Time / turn', cls: 'extra', title: 'Average time a turn took, all its attempts together', value: (p) => (p.calls ? p.secondsPerTurn : null), text: time },
    { key: 'think', label: 'Thinking / turn', cls: 'extra', title: 'Reasoning tokens per turn, where the provider reports them', value: (p) => (p.tokensThink ? p.tokensThink / Math.max(1, p.turns) : null), text: (v) => Math.round(v).toLocaleString('en') },
  ];

  // The players in the order of the table: by the chosen column, those without a game last.
  function ranked(sort) {
    const { summary, mode } = state;
    const rows = summary.leaderboard.map((row) => ({ name: row.name, part: mode ? (row.byMode || {})[mode] : row })).filter((row) => row.part);
    for (const player of summary.players || []) if (!rows.some((row) => row.name === player.name)) rows.push({ name: player.name, part: null });
    const by = (key) => COLUMNS.find((column) => column.key === key).value;
    const first = by(sort || (arena() ? 'points' : 'share'));
    const then = by('share');
    const rank = (row, value) => (row.part ? value(row.part) ?? -1 : -2);
    return rows.sort((a, b) => rank(b, first) - rank(a, first) || rank(b, then) - rank(a, then));
  }

  function renderTop() {
    const { summary } = state;
    const { progress } = summary;
    const played = finished().length;
    $('title').textContent = summary.title || 'Foggy Bench';
    document.title = summary.title ? `${summary.title} · Foggy Bench` : 'Foggy Bench';
    const when = new Date(summary.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    const boards = live() ? progress.running.length : 0;
    $('status').replaceChildren(...[
      `${(summary.players || []).length} players · `,
      progress && played < progress.scheduled ? `${played} of ${progress.scheduled} games played` : `${played} games played`,
      boards ? el('span', { class: 'live' }, ` · ${boards} live now`) : '',
      ` · updated ${when}`,
    ].filter(Boolean));
    const limits = summary.limits || {};
    $('illegal').textContent = `A player may try any move its own pieces could make. If a hidden piece makes it illegal, the player is told so and ${limits.maxIllegalPerTurn ? `chooses again, up to ${limits.maxIllegalPerTurn} times a turn` : 'chooses again until a move is legal'}.${limits.answerSeconds ? ` Each answer has to arrive within ${Math.round(limits.answerSeconds / 60)} minutes${limits.lateLoses ? ', or the game is lost' : ''}.` : ''}`;
    const rule = limits.materialDecides || 'stopped';
    $('scoring').textContent = `A win is 1 point, a draw ½, a loss 0.${rule === 'never' || (rule === 'cap' && !limits.maxPlies) ? '' : ' A game stopped without a checkmate is decided on material: ¾ for the side clearly ahead, ¼ for the other.'}${limits.maxPlies ? ` A game stops after ${Math.floor(limits.maxPlies / 2)} moves by each side.` : ''}`;
    $('rules').hidden = !summary.rules;
    $('rulesText').textContent = summary.rules || '';
    const modes = summary.modes || [];
    $('mode').hidden = modes.length < 2;
  }

  function renderStandings() {
    const sort = state.sort || (arena() ? 'points' : 'share');
    const table = $('standings');
    table.tHead.replaceChildren(el('tr', {}, el('th', { class: 'rank', scope: 'col' }, '#'), el('th', { class: 'name', scope: 'col' }, 'Model'),
      COLUMNS.map((column) => el('th', { class: column.cls, scope: 'col', title: column.title, 'aria-sort': column.key === sort ? 'descending' : null },
        el('button', { type: 'button', onclick: () => { state.sort = column.key; renderStandings(); } }, column.label)))));
    table.tBodies[0].replaceChildren(...ranked(sort).map(({ name, part }, index) => el('tr', {},
      el('td', { class: 'rank' }, part ? index + 1 : '–'),
      el('td', { class: 'name' }, el('button', { type: 'button', onclick: () => pick(name, '') }, nice(name))),
      COLUMNS.map((column) => {
        const value = part ? column.value(part) : null;
        return el('td', { class: column.cls }, value == null ? '–' : column.text ? column.text(value) : value);
      }))));
  }

  function renderMatrix() {
    const show = arena() || state.summary.schedule === 'round-robin';
    $('pairs').hidden = !show;
    if (!show) return;
    const rows = ranked();
    const table = $('matrix');
    table.tHead.replaceChildren(el('tr', {}, el('th', { class: 'name', scope: 'col' }), rows.map((row, index) => el('th', { scope: 'col', title: nice(row.name) }, index + 1))));
    table.tBodies[0].replaceChildren(...rows.map(({ name, part }, index) => el('tr', {},
      el('th', { class: 'name', scope: 'row' }, el('span', {}, index + 1), nice(name)),
      rows.map((other) => {
        if (other.name === name) return el('td', { class: 'self' });
        const cell = part && part.versus && part.versus[other.name];
        if (!cell) return el('td');
        const text = `${nice(name)} took ${points(cell.points)} of ${cell.games} from ${nice(other.name)}`;
        return el('td', { class: cell.percent > 50 ? 'win' : cell.percent < 50 ? 'loss' : 'even' },
          el('button', { type: 'button', title: text, 'aria-label': text, onclick: () => pick(name, other.name) }, points(cell.points)));
      }))));
  }

  function renderGames() {
    const { summary, player, versus, mode } = state;
    const { progress } = summary;
    const has = (game, name) => !name || game.white === name || game.black === name;
    const wanted = (game) => has(game, player) && has(game, versus) && (!mode || game.mode === mode);
    const both = (summary.modes || []).length > 1;
    const names = (game, score) => el('span', {}, el(score && score.w > score.b ? 'b' : 'span', {}, nice(game.white)), ' – ', el(score && score.b > score.w ? 'b' : 'span', {}, nice(game.black)));
    const extra = (parts) => el('small', {}, parts.filter(Boolean).join(' · '));
    const rows = [
      ...(live() ? progress.running : []).filter(wanted).map((game) => () => el('li', {}, el(game.live ? 'a' : 'div', { class: game.live ? null : 'row', href: game.live ? link(game.id) : null, 'data-game': game.live ? game.id : null },
        el('span', { class: 'live' }, 'Live'), names(game), extra([game.waiting ? 'waiting for a usage limit' : '', `move ${Math.ceil(game.plies / 2)}`, both && game.mode])))),
      ...finished().filter(wanted).sort((a, b) => (b.round || 0) - (a.round || 0) || a.id.localeCompare(b.id)).map((game) => () => el('li', {}, el('a', { href: link(game.id), 'data-game': game.id },
        el('span', {}, result(game.points)), names(game, game.points), extra([how(game), `${Math.ceil(game.plies / 2)} moves`, both && game.mode])))),
      ...((progress && progress.upcoming) || []).filter(wanted).map((game) => () => el('li', {}, el('div', { class: 'row' }, el('span', {}, '–'), names(game), extra([game.pliesSoFar ? `paused at move ${Math.ceil(game.pliesSoFar / 2)}` : 'to play', both && game.mode])))),
    ];
    // One model has few enough games to list them all.
    const most = player || versus ? rows.length : state.shown;
    $('list').replaceChildren(...(rows.length ? rows.slice(0, most).map((make) => make()) : [el('li', {}, el('div', { class: 'row' }, 'No games.'))]));
    $('more').hidden = rows.length <= most;
    $('more').textContent = `Show all ${rows.length} games`;
  }

  function renderFilters() {
    const names = (state.summary.players || state.summary.leaderboard).map((row) => row.name);
    for (const [id, all] of [['player', 'All models'], ['versus', 'Any opponent']]) {
      if (!names.includes(state[id])) state[id] = '';
      $(id).replaceChildren(el('option', { value: '' }, all), ...names.map((name) => el('option', { value: name }, nice(name))));
      $(id).value = state[id];
    }
  }

  function pick(player, versus) {
    Object.assign(state, { player, versus, shown: 20 });
    $('player').value = player;
    $('versus').value = versus;
    renderGames();
    $('games').scrollIntoView();
  }

  function renderOverview() {
    renderTop();
    renderStandings();
    renderMatrix();
    renderFilters();
    renderGames();
  }

  // --- One game ---------------------------------------------------------------------------------

  const PIECES = {
    P: 'M22.5 8a5.5 5.5 0 0 1 3.5 9.800h3v3.200h-3.500c.5 5 3 8 6.5 12v5h-19v-5c3.5-4 6-7 6.5-12H16v-3.200h3A5.5 5.5 0 0 1 22.5 8z',
    R: 'M12 8h5v3.500h3V8h5v3.500h3V8h5v8.500l-4 3V30l3.5 3.500V38h-20v-4.500L16 30V19.500l-4-3z',
    N: 'M13 38c0-9 9-11 9-18-3 1.5-4.5 4.5-8 4.5-2.5 0-4-2-3-4.5 1.5-4 5-6 6-10l1.5-4 3.5 3.500C31 9.5 35 17 35 26v12z',
    B: 'M22.5 5a2.5 2.5 0 0 1 1.7 4.400C29 13 31 18 31 22c0 3.5-2 6-4.5 7.500l1.5 4h5V38H12v-4.500h5l1.5-4C16 28 14 25.5 14 22c0-4 2-9 6.8-12.600A2.5 2.5 0 0 1 22.5 5z',
    Q: 'M8 12l6.5 9L16 8.500l6.5 11.500L29 8.5 30.5 21 37 12l-3.5 18 1 3.500V38h-24v-4.500l1-3.500z',
    K: 'M21 4h3v3h3v3h-3v4.500c4-2.5 12-1.5 12 5 0 5-4 7-4.5 11l1 3V38h-20v-4.500l1-3c-.5-4-4.5-6-4.5-11 0-6.5 8-7.5 12-5V10h-3V7h3z',
  };
  const WORDS = { P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king' };
  const SVG = 'http://www.w3.org/2000/svg';
  const squares = [];
  let engine = null;
  let playing = null;
  let watching = null;

  // The game's own chess rules, loaded with the first game that is opened.
  const loadEngine = () => {
    engine ||= new Promise((resolve, reject) => {
      document.head.append(el('script', { src: '../chess-core.js', onload: () => resolve(window.ChessCore), onerror: () => { engine = null; reject(new Error('engine')); } }));
    });
    return engine;
  };

  function replay(core, moves) {
    let board = core.createInitialBoard();
    let enPassant = null;
    let turn = 'w';
    const list = [{ board }];
    for (const ply of moves) {
      const from = ply.from && core.squareFromName(ply.from);
      const to = ply.to && core.squareFromName(ply.to);
      if (ply.forfeit || !from || !to) {
        enPassant = null;
        list.push({ board });
      } else {
        const move = core.generateLegalMoves(board, turn, enPassant).find((one) => one.from.r === from.r && one.from.c === from.c && one.to.r === to.r && one.to.c === to.c && (one.promotion || '') === (ply.promotion || ''));
        if (!move) break;
        ({ board, enPassant } = core.applyMove(board, move, enPassant));
        list.push({ board, from, to, took: ply.capture ? core.squareFromName(ply.capture) : null });
      }
      turn = core.otherColor(turn);
    }
    return list;
  }

  function drawBoard() {
    if (!squares.length) {
      for (let i = 0; i < 64; i += 1) squares.push(el('div'));
      $('board').append(...squares);
    }
    const { board, from, to, took } = state.positions[state.at];
    const mover = state.at % 2 ? 'w' : 'b';
    const is = (square, r, c) => square && square.r === r && square.c === c;
    squares.forEach((square, i) => {
      const r = i >> 3;
      const c = i & 7;
      const piece = board[r][c];
      const seen = piece && (!state.fog || piece.color === state.fog);
      const last = (!state.fog || state.fog === mover) && (is(from, r, c) || is(to, r, c));
      const look = [(r + c) % 2 && 'dark', state.fog && !seen && 'fog', last && 'last', is(took, r, c) && 'took'].filter(Boolean).join(' ');
      const key = `${look}|${seen ? piece.color + piece.type : ''}`;
      if (square.key === key) return;
      square.key = key;
      square.className = look;
      square.replaceChildren();
      if (seen) {
        const svg = document.createElementNS(SVG, 'svg');
        const path = document.createElementNS(SVG, 'path');
        const title = document.createElementNS(SVG, 'title');
        title.textContent = `${piece.color === 'w' ? 'White' : 'Black'} ${WORDS[piece.type]}`;
        svg.setAttribute('viewBox', '0 0 45 45');
        svg.setAttribute('class', piece.color);
        path.setAttribute('d', PIECES[piece.type]);
        svg.append(title, path);
        square.append(svg);
      }
      if (c === 0) square.append(el('small', { class: 'rank' }, 8 - r));
      if (r === 7) square.append(el('small', { class: 'file' }, 'abcdefgh'[c]));
    });
  }

  function attempt(one) {
    if (one.outcome === 'played') return `${one.san || one.move} played`;
    if (one.outcome === 'illegal') return `${one.move} was illegal`;
    if (one.outcome === 'forfeit') return one.by === 'umpire' ? 'Out of attempts: turn lost' : `${one.move} was illegal: turn lost`;
    if (one.outcome === 'umpire') return `Out of attempts: the umpire played ${one.move}`;
    if (one.outcome === 'resign') return 'Resigned';
    if (one.outcome === 'timeout') return 'No answer in time: game lost';
    if (one.late) return 'No answer in time';
    if (one.violation) return 'Answer thrown away: it used a tool';
    if (one.declined) return 'The provider declined the request';
    return one.move ? `“${one.move}” is not a possible move` : 'No move in the answer';
  }

  function drawTurn() {
    const { game, at, positions } = state;
    const turn = game.turns[at - 1];
    const parts = [];
    if (!turn) parts.push(el('p', { class: 'muted' }, at ? '' : 'Start position. Step through with the buttons or the arrow keys.'));
    else {
      const seat = turn.color === 'w' ? game.white : game.black;
      const note = [...turn.tries].reverse().find((one) => one.notes);
      parts.push(el('p', {}, el('b', {}, `${Math.ceil(turn.ply / 2)}${turn.color === 'w' ? '.' : '…'} ${nice(seat.name)}`), turn.ms && seat.kind !== 'bot' ? el('span', { class: 'muted' }, ` · ${time(turn.ms / 1000)}`) : null),
        el('ul', {}, turn.tries.map((one) => el('li', {}, attempt(one)))));
      if (note) parts.push(el('p', { class: 'note' }, el('b', {}, 'Note to itself: '), note.notes));
    }
    if (!game.live && at === positions.length - 1) {
      // A game that ends on a turn without a move (given up, out of time) has one more turn than moves.
      const end = game.turns[at];
      if (end) parts.push(el('ul', {}, end.tries.map((one) => el('li', {}, `${nice((end.color === 'w' ? game.white : game.black).name)}: ${attempt(one)}`))));
      if (game.outcome.points) parts.push(el('p', {}, el('b', {}, `${result(game.outcome.points)}, ${how(game.outcome)}`)));
    }
    $('turn').replaceChildren(...parts);
  }

  function drawMoves() {
    const rows = [];
    state.game.moves.forEach((ply, i) => {
      if (i % 2 === 0) rows.push(el('li', {}, el('span', {}, `${i / 2 + 1}.`)));
      rows[rows.length - 1].append(el('button', { type: 'button', 'data-at': i + 1 }, ply.forfeit ? '–' : ply.san));
    });
    $('moves').replaceChildren(...rows);
  }

  function show(at) {
    const last = state.positions.length - 1;
    state.at = Math.max(0, Math.min(last, at));
    drawBoard();
    drawTurn();
    const list = $('moves');
    const old = list.querySelector('[aria-current]');
    if (old) old.removeAttribute('aria-current');
    const now = list.querySelector(`[data-at="${state.at}"]`);
    if (now) {
      now.setAttribute('aria-current', 'true');
      if (now.offsetTop < list.scrollTop || now.offsetTop + now.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = now.offsetTop - list.clientHeight / 2;
    } else list.scrollTop = 0;
    for (const button of document.querySelectorAll('[data-step]')) button.disabled = /first|prev/.test(button.dataset.step) ? !state.at : state.at === last;
  }

  function stop() {
    clearInterval(playing);
    playing = null;
    $('play').textContent = 'Play';
  }

  function step(where) {
    stop();
    show({ first: 0, prev: state.at - 1, next: state.at + 1, last: state.positions.length - 1 }[where]);
  }

  function togglePlay() {
    if (playing) return stop();
    if (state.at === state.positions.length - 1) show(0);
    $('play').textContent = 'Pause';
    playing = setInterval(() => {
      show(state.at + 1);
      if (state.at === state.positions.length - 1) stop();
    }, 900);
    return undefined;
  }

  function drawTitle() {
    const { game } = state;
    $('gameTitle').textContent = `${nice(game.white.name)} – ${nice(game.black.name)}`;
    document.title = `${$('gameTitle').textContent} · Foggy Bench`;
    const mover = game.toMove === 'w' ? game.white : game.toMove === 'b' ? game.black : null;
    $('gameMeta').textContent = game.live ? `Live · move ${Math.ceil(game.moves.length / 2)}${mover ? ` · ${nice(mover.name)} to move` : ''}`
      : `${game.outcome.points ? result(game.outcome.points) : 'Not finished'} · ${how(game.outcome)} · ${Math.ceil(game.outcome.plies / 2)} moves${game.mode === 'hard' ? ' · hard rules' : ''}`;
  }

  // A finished game is under games/, a game in play under live/.
  const loadGame = (id, isLive) => {
    const paths = ['games', 'live'].map((folder) => `results/${state.run}/${folder}/${encodeURIComponent(id)}.json`);
    if (isLive) paths.reverse();
    return json(paths[0]).catch(() => json(paths[1]));
  };

  async function follow(id) {
    if (document.hidden) return;
    const next = await loadGame(id, true).catch(() => null);
    if (!next || !state.game || state.game.id !== id || !state.game.live) return;
    const atEnd = state.at === state.positions.length - 1;
    const changed = next.moves.length !== state.game.moves.length || !next.live;
    state.game = next;
    drawTitle();
    if (!next.live) clearInterval(watching);
    if (!changed) return;
    state.positions = replay(await loadEngine(), next.moves);
    drawMoves();
    show(atEnd && !playing ? state.positions.length - 1 : state.at);
  }

  let asked = '';
  async function openGame(id) {
    asked = id;
    $('overview').hidden = true;
    $('game').hidden = false;
    $('back').href = link();
    $('gameTitle').textContent = 'Loading…';
    $('gameMeta').textContent = '';
    document.querySelector('.replay').hidden = true;
    window.scrollTo(0, 0);
    try {
      const running = live() && state.summary.progress.running.some((game) => game.id === id);
      const [core, game] = await Promise.all([loadEngine(), loadGame(id, running)]);
      if (asked !== id) return;
      state.game = game;
      state.positions = replay(core, game.moves);
      drawTitle();
      drawMoves();
      document.querySelector('.replay').hidden = false;
      show(game.live ? state.positions.length - 1 : 0);
      if (game.live) watching = setInterval(() => follow(id), 5000);
    } catch {
      if (asked === id) $('gameTitle').textContent = 'This game could not be loaded';
    }
  }

  function closeGame() {
    asked = '';
    state.game = null;
    $('game').hidden = true;
    $('overview').hidden = false;
    if (state.summary) renderTop();
  }

  // --- Runs and addresses -----------------------------------------------------------------------

  async function route() {
    stop();
    clearInterval(watching);
    const wanted = new URLSearchParams(window.location.search);
    const run = wanted.get('run') || $('run').dataset.first || 'cup';
    if (run !== state.run || !state.summary) {
      state.run = run;
      state.summary = null;
      const summary = await json(`results/${encodeURIComponent(run)}/summary.json`).catch(() => null);
      if (state.run !== run) return;
      if (!summary) {
        closeGame();
        $('status').textContent = 'No results could be loaded for this run.';
        return;
      }
      Object.assign(state, { summary, mode: '', sort: '', player: '', versus: '', shown: 20 });
      $('mode').value = '';
      $('run').value = run;
      renderOverview();
    }
    if (wanted.get('game')) await openGame(wanted.get('game'));
    else closeGame();
  }

  function go(address) {
    window.history.pushState(null, '', address);
    return route();
  }

  // While a run is being played its summary changes: read it again, if someone is looking.
  async function refresh() {
    if (document.hidden || !state.summary || !live()) return;
    const { run } = state;
    const fresh = await json(`results/${encodeURIComponent(run)}/summary.json`).catch(() => null);
    if (!fresh || run !== state.run || fresh.updatedAt === state.summary.updatedAt) return;
    state.summary = fresh;
    if (!state.game && !asked) renderOverview();
    else { renderStandings(); renderMatrix(); renderGames(); }
  }

  $('list').addEventListener('click', (event) => {
    const row = event.target.closest('[data-game]');
    if (!row || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    state.scroll = window.scrollY;
    go(row.getAttribute('href'));
  });
  $('back').addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    go(link()).then(() => window.scrollTo(0, state.scroll || 0));
  });
  $('moves').addEventListener('click', (event) => {
    if (!event.target.dataset.at) return;
    stop();
    show(Number(event.target.dataset.at));
  });
  document.querySelectorAll('[data-step]').forEach((button) => button.addEventListener('click', () => step(button.dataset.step)));
  $('play').addEventListener('click', togglePlay);
  $('fog').addEventListener('change', (event) => { state.fog = event.target.value; if (state.game) drawBoard(); });
  $('more').addEventListener('click', () => { state.shown = Infinity; renderGames(); });
  $('player').addEventListener('change', (event) => { state.player = event.target.value; state.shown = 20; renderGames(); });
  $('versus').addEventListener('change', (event) => { state.versus = event.target.value; state.shown = 20; renderGames(); });
  $('mode').addEventListener('change', (event) => { state.mode = event.target.value; renderStandings(); renderMatrix(); renderGames(); });
  $('run').addEventListener('change', (event) => go(`?run=${encodeURIComponent(event.target.value)}`));
  document.addEventListener('keydown', (event) => {
    if (!state.game || /SELECT|INPUT/.test(event.target.tagName) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowLeft') step('prev');
    if (event.key === 'ArrowRight') step('next');
  });
  window.addEventListener('popstate', route);
  setInterval(refresh, 20000);

  // The list of runs and the first summary are fetched side by side.
  const first = route();
  json('results/index.json').then(async ({ runs }) => {
    $('run').replaceChildren(...runs.map((run) => el('option', { value: run.name }, run.title || nice(run.name))));
    $('run').hidden = runs.length < 2;
    if (runs[0]) $('run').dataset.first = runs[0].name;
    await first;
    if (!state.summary && runs[0] && !window.location.search) await route();
    $('run').value = state.run;
  }).catch(() => {});
})();
