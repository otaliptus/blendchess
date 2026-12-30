// The Foggy Bench results page. It reads results/summary.json; the chess engine and a game's own file are fetched only
// when a game is opened. Everything that comes from a file is put on the page as text, never as markup.
(() => {
  const $ = (id) => document.getElementById(id);
  const state = { summary: null, sort: 'points', player: '', versus: '', shown: 20, scroll: 0, game: null, positions: [], at: 0, fog: '' };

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
  const nice = (name) => String(name).split('-').map((part) => (part === 'gpt' ? 'GPT' : part.charAt(0).toUpperCase() + part.slice(1))).join(' ').replace(/^GPT /, 'GPT-');
  const points = (value) => `${Math.floor(value) || (value % 1 ? '' : 0)}${value % 1 ? '½' : ''}`;
  const result = (score) => `${points(score.w)}–${points(score.b)}`;
  const time = (seconds) => (seconds < 90 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`);
  const REASONS = {
    checkmate: 'checkmate', resign: 'resignation', timeout: 'out of time', stalemate: 'stalemate', fivefold: 'repetition',
    fiftyMove: '50-move rule', insufficientMaterial: 'not enough pieces to mate', awarded: 'awarded',
  };
  const how = (game) => REASONS[game.how] || game.how;
  const link = (id) => (id ? `?game=${encodeURIComponent(id)}` : './');

  // --- Overview ---------------------------------------------------------------------------------

  const COLUMNS = [
    { key: 'points', label: 'Points', cls: 'pts', text: (v, p) => [el('span', { class: 'bar' }, el('i', { style: `width:${(100 * v) / (p.won + p.drawn + p.lost)}%` })), el('span', { class: 'num' }, points(v))] },
    { key: 'won', label: 'Won' },
    { key: 'drawn', label: 'Drawn' },
    { key: 'lost', label: 'Lost' },
    { key: 'illegal', label: 'Illegal / turn', cls: 'extra', title: 'Illegal moves tried, per turn', text: (v) => v.toFixed(2) },
    { key: 'seconds', label: 'Time / turn', cls: 'extra', title: 'Average time a turn took, all its attempts together', text: time },
  ];

  // Models with the same points share a place.
  const place = (player) => 1 + state.summary.players.filter((other) => other.points > player.points).length;

  function renderStandings() {
    const { summary, sort } = state;
    const table = $('standings');
    table.tHead.replaceChildren(el('tr', {}, el('th', { class: 'rank', scope: 'col' }, '#'), el('th', { class: 'name', scope: 'col' }, 'Model'),
      COLUMNS.map((column) => el('th', { class: column.cls, scope: 'col', title: column.title, 'aria-sort': column.key === sort ? 'descending' : null },
        el('button', { type: 'button', onclick: () => { state.sort = column.key; renderStandings(); } }, column.label)))));
    table.tBodies[0].replaceChildren(...[...summary.players].sort((a, b) => b[sort] - a[sort]).map((player) => el('tr', {},
      el('td', { class: 'rank' }, place(player)),
      el('td', { class: 'name' }, el('button', { type: 'button', onclick: () => pick(player.name, '') }, nice(player.name))),
      COLUMNS.map(({ key, cls, text }) => el('td', { class: cls }, text ? text(player[key], player) : player[key])))));
  }

  function renderMatrix() {
    const { players, games } = state.summary;
    const took = new Map();
    for (const game of games) {
      for (const [one, other, score] of [[game.white, game.black, game.points.w], [game.black, game.white, game.points.b]]) {
        const key = `${one} ${other}`;
        took.set(key, (took.get(key) || 0) + score);
      }
    }
    const table = $('matrix');
    table.tHead.replaceChildren(el('tr', {}, el('th', { class: 'name', scope: 'col' }), players.map((player, i) => el('th', { scope: 'col', title: nice(player.name) }, i + 1))));
    table.tBodies[0].replaceChildren(...players.map(({ name }, i) => el('tr', {},
      el('th', { class: 'name', scope: 'row' }, el('span', {}, i + 1), nice(name)),
      players.map((other) => {
        if (other.name === name) return el('td', { class: 'self' });
        const score = took.get(`${name} ${other.name}`);
        const text = `${nice(name)} took ${points(score)} of 2 from ${nice(other.name)}`;
        return el('td', { class: score > 1 ? 'win' : score < 1 ? 'loss' : 'even' },
          el('button', { type: 'button', title: text, 'aria-label': text, onclick: () => pick(name, other.name) }, points(score)));
      }))));
  }

  function renderGames() {
    const { summary, player, versus } = state;
    const has = (game, name) => !name || game.white === name || game.black === name;
    const games = summary.games.filter((game) => has(game, player) && has(game, versus));
    // One model has few enough games to list them all.
    const most = player || versus ? games.length : state.shown;
    $('list').replaceChildren(...(games.length ? games.slice(0, most).map((game) => el('li', {}, el('a', { href: link(game.id), 'data-game': game.id },
      el('span', {}, result(game.points)),
      el('span', {}, el(game.points.w > game.points.b ? 'b' : 'span', {}, nice(game.white)), ' – ', el(game.points.b > game.points.w ? 'b' : 'span', {}, nice(game.black))),
      el('small', {}, `${how(game)} · ${game.moves} moves`)))) : [el('li', {}, 'No games.')]));
    $('more').hidden = games.length <= most;
    $('more').textContent = `Show all ${games.length} games`;
  }

  function pick(player, versus) {
    Object.assign(state, { player, versus, shown: 20 });
    $('player').value = player;
    $('versus').value = versus;
    renderGames();
    $('games').scrollIntoView();
  }

  function renderOverview() {
    const { players, games, rules, updatedAt } = state.summary;
    $('status').textContent = `${players.length} models · ${games.length} games · finished ${new Date(updatedAt).toLocaleDateString('en-GB', { dateStyle: 'long' })}`;
    $('rulesText').textContent = rules;
    const given = games.find((game) => game.how === 'awarded');
    if (given) {
      const [winner, loser] = given.points.w ? [given.white, given.black] : [given.black, given.white];
      $('awarded').replaceChildren('One game was not played to the end: ', el('a', { href: link(given.id), 'data-game': given.id }, `${nice(given.white)} – ${nice(given.black)}`),
        `. ${nice(loser)}'s service kept refusing to let it answer, and the game was awarded to ${nice(winner)}.`);
      $('awarded').hidden = false;
    }
    for (const [id, all] of [['player', 'All models'], ['versus', 'Any opponent']]) {
      $(id).replaceChildren(el('option', { value: '' }, all), ...players.map(({ name }) => el('option', { value: name }, nice(name))));
    }
    renderStandings();
    renderMatrix();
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
      const from = core.squareFromName(ply.from);
      const to = core.squareFromName(ply.to);
      const move = core.generateLegalMoves(board, turn, enPassant).find((one) => one.from.r === from.r && one.from.c === from.c && one.to.r === to.r && one.to.c === to.c && (one.promotion || '') === (ply.promotion || ''));
      if (!move) break;
      ({ board, enPassant } = core.applyMove(board, move, enPassant));
      list.push({ board, from, to, took: ply.capture ? core.squareFromName(ply.capture) : null });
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
    if (one.outcome === 'illegal') return `${one.move} was illegal`;
    if (one.outcome === 'impossible') return `${one.move} is not a possible move`;
    if (one.outcome === 'no move') return 'No move in the answer';
    if (one.outcome === 'resigned') return 'Resigned';
    if (one.outcome === 'no answer in time') return 'No answer in time';
    return `${one.outcome} played`;
  }

  const drawTries = (turn, number) => [
    el('p', {}, el('b', {}, `${number}${turn.color === 'w' ? '.' : '…'} ${nice(turn.color === 'w' ? state.game.white : state.game.black)}`), el('span', { class: 'muted' }, ` · ${time(turn.ms / 1000)}`)),
    el('ul', {}, turn.tries.map((one) => el('li', {}, attempt(one), one.said && el('div', { class: 'said' }, one.said)))),
  ];

  function drawTurn() {
    const { game, at, positions } = state;
    const parts = [];
    if (at) parts.push(...drawTries(game.turns[at - 1], Math.ceil(at / 2)));
    else parts.push(el('p', { class: 'muted' }, 'Start position. Step through with the buttons or the arrow keys.'));
    if (at === positions.length - 1) {
      // A game that ends without a move (given up, awarded) has one more turn than moves.
      if (game.turns[at]) parts.push(...drawTries(game.turns[at], Math.floor(at / 2) + 1));
      parts.push(el('p', {}, el('b', {}, `${result(game.points)}, ${how(game)}`)));
    }
    $('turn').replaceChildren(...parts);
    $('turn').scrollTop = 0;
  }

  function drawMoves() {
    const rows = [];
    state.game.moves.forEach((ply, i) => {
      if (i % 2 === 0) rows.push(el('li', {}, el('span', {}, `${i / 2 + 1}.`)));
      rows[rows.length - 1].append(el('button', { type: 'button', 'data-at': i + 1 }, ply.san));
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

  let asked = '';
  async function openGame(id) {
    asked = id;
    $('overview').hidden = true;
    $('game').hidden = false;
    $('gameTitle').textContent = 'Loading…';
    $('gameMeta').textContent = '';
    document.querySelector('.replay').hidden = true;
    window.scrollTo(0, 0);
    try {
      const [core, game] = await Promise.all([loadEngine(), json(`results/games/${encodeURIComponent(id)}.json`)]);
      if (asked !== id) return;
      state.game = game;
      state.positions = replay(core, game.moves);
      $('gameTitle').textContent = `${nice(game.white)} – ${nice(game.black)}`;
      document.title = `${$('gameTitle').textContent} · Foggy Bench`;
      $('gameMeta').textContent = `${result(game.points)} · ${how(game)} · ${Math.ceil(game.moves.length / 2)} moves`;
      drawMoves();
      document.querySelector('.replay').hidden = false;
      show(0);
    } catch {
      if (asked === id) $('gameTitle').textContent = 'This game could not be loaded';
    }
  }

  function closeGame() {
    asked = '';
    state.game = null;
    $('game').hidden = true;
    $('overview').hidden = false;
    document.title = 'Foggy Bench';
  }

  // --- Addresses --------------------------------------------------------------------------------

  async function route() {
    stop();
    const id = new URLSearchParams(window.location.search).get('game');
    if (id) await openGame(id);
    else closeGame();
  }

  function go(address) {
    window.history.pushState(null, '', address);
    return route();
  }

  $('overview').addEventListener('click', (event) => {
    const row = event.target.closest('[data-game]');
    if (!row || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    state.scroll = window.scrollY;
    go(row.getAttribute('href'));
  });
  $('back').addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    go(link()).then(() => window.scrollTo(0, state.scroll));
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
  document.addEventListener('keydown', (event) => {
    if (!state.game || /SELECT|INPUT/.test(event.target.tagName) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'ArrowLeft') step('prev');
    if (event.key === 'ArrowRight') step('next');
  });
  window.addEventListener('popstate', route);

  route();
  json('results/summary.json').then((summary) => {
    state.summary = summary;
    renderOverview();
  }).catch(() => { $('status').textContent = 'The results could not be loaded.'; });
})();
