(() => {
  // The Foggy Bench results page: reads results/index.json, a run's summary.json and, for a replay,
  // one game file. Boards are rebuilt from the move list with the game's own chess engine.
  const core = window.ChessCore;
  const sprites = window.BlendChessSprites;
  const $ = (id) => document.getElementById(id);
  const REFERENCE = ['random', 'hunter', 'tracker'];
  const PIECE_NAMES = { P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king' };
  const PIECE_VALUES = { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0 };
  const MAKERS = { 'claude-cli': 'Anthropic', anthropic: 'Anthropic', codex: 'OpenAI', agy: 'Google' };
  // A model reached through a program that serves many makers is known by its name.
  const MAKER_BY_NAME = [[/gemini/i, 'Google'], [/muse|ember|llama/i, 'Meta'], [/claude/i, 'Anthropic'], [/gpt/i, 'OpenAI']];
  const makerOf = (spec) => MAKERS[spec.provider]
    || (MAKER_BY_NAME.find(([pattern]) => pattern.test(`${spec.model || ''} ${spec.name || ''}`)) || [])[1] || '';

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

  // replaceChildren that leaves out what is not there (it would print "null" otherwise).
  function fill(node, ...children) {
    node.replaceChildren(...children.flat().filter((child) => child != null && child !== false));
  }

  async function getJson(path) {
    const response = await fetch(path, { cache: 'no-store' });
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return response.json();
  }

  const fixed = (value, digits = 1) => (value === null || value === undefined ? '-' : Number(value).toFixed(digits));
  const pointText = (value) => ({ 1: '1', 0: '0', 0.5: '½', 0.75: '¾', 0.25: '¼' }[value] ?? String(value));
  // 2.75 -> "2¾": points are sums of quarters.
  const quarters = (value) => {
    const whole = Math.floor(value);
    const fraction = { 0.25: '¼', 0.5: '½', 0.75: '¾' }[Math.round((value - whole) * 100) / 100] || '';
    if (!fraction && value !== whole) return String(Math.round(value * 100) / 100);
    return `${whole || (fraction ? '' : '0')}${fraction}`;
  };
  const scoreText = (points) => `${pointText(points.w)}–${pointText(points.b)}`;
  const count = (number, one, many) => `${number} ${number === 1 ? one : many}`;
  const duration = (seconds) => {
    if (seconds == null) return '';
    if (seconds < 90) return `${Math.round(seconds)} s`;
    const minutes = Math.round(seconds / 60);
    return minutes < 90 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  };

  function setUrl() {
    const url = new URL(window.location.href);
    url.search = '';
    if (page.run) url.searchParams.set('run', page.run);
    if (page.game) url.searchParams.set('game', page.game.id);
    window.history.replaceState(null, '', url);
  }

  // --- What kind of run this is -----------------------------------------------------------------

  const isArena = () => Boolean(page.summary && (page.summary.arena || page.summary.schedule === 'arena'));
  const finished = () => (page.summary ? page.summary.games.filter((game) => game.points) : []);
  // Whether a game of this run can be decided on material (three quarters of a point for the side
  // that is ahead). The runs before 2026-12-09 did that for every game stopped without a mate;
  // a run can also do it only at its cap on a game's length, or never.
  const materialDecides = () => {
    const limits = (page.summary && page.summary.limits) || {};
    const rule = limits.materialDecides || 'stopped';
    if (rule === 'never') return false;
    if (rule === 'cap') return Boolean(limits.maxPlies);
    return true;
  };
  // How a run scores its games, in a few plain sentences: under the table and in the rules box.
  const scoringText = () => {
    const limits = (page.summary && page.summary.limits) || {};
    const rule = limits.materialDecides || 'stopped';
    const each = Math.floor((limits.maxPlies || 0) / 2);
    const onMaterial = 'decided on material: ¾ for the side that is ahead by three points or more, ¼ for the other';
    if (rule === 'stopped') {
      return `Points: 1 for a win by checkmate, ½ for a draw. A game can end without a checkmate: nothing was taken and no pawn moved for 50 moves, the same position came up five times${each ? `, or the game was stopped after ${each} moves by each side` : ''}. Such a game is ${onMaterial}. Those games are counted with the wins and losses here.`;
    }
    const cap = !each ? 'There is no cap on the length of a game.'
      : rule === 'cap' ? `A game that has not ended after ${each} moves by each side is stopped and ${onMaterial}.`
        : `A game that has not ended after ${each} moves by each side is stopped as a draw.`;
    return `Points: 1 for a win, ½ for a draw, 0 for a loss, as in chess. A game is won by checkmate. It is a draw by stalemate, when neither side has enough pieces left to mate, when nothing was taken and no pawn moved for 50 moves, or when the same position came up five times. ${cap}${materialDecides() ? '' : ' Being ahead on material is worth nothing by itself.'}`;
  };
  const progress = () => (page.summary && page.summary.progress) || null;
  // A published copy of a run that was still going is marked as a snapshot: it is not live.
  const isLive = () => {
    const state = progress();
    return Boolean(state && !page.summary.snapshot && Date.now() - page.summary.updatedAt < 15 * 60 * 1000
      && ((state.running && state.running.length) || state.left));
  };
  const playerSpec = (name) => (page.summary && (page.summary.players || []).find((player) => player.name === name)) || {};

  function playerLabel(row) {
    const spec = { ...playerSpec(row.name), ...row };
    const parts = [];
    if (spec.kind === 'bot' || spec.bot) parts.push('reference bot');
    else {
      if (makerOf(spec)) parts.push(makerOf(spec));
      if (spec.effort) parts.push(`${spec.effort} effort`);
    }
    return parts.join(' · ');
  }

  // --- The top of the page ----------------------------------------------------------------------

  function renderHero() {
    const summary = page.summary;
    // The big title is the run's own name if it has one ("Foggy Cup 1"), else the benchmark's.
    const setTitle = (text, tagline) => {
      $('runTitle').textContent = text;
      $('runTitle').dataset.text = text;
      $('runTagline').textContent = tagline;
    };
    if (!summary) {
      setTitle('Foggy Bench', 'AI models play chess in the fog');
      $('runFacts').replaceChildren();
      $('progressLine').textContent = '';
      $('updatedLine').textContent = '';
      return;
    }
    const models = (summary.players || []).filter((player) => !player.bot);
    const bots = (summary.players || []).filter((player) => player.bot);
    const limits = summary.limits || {};
    const modes = summary.modes || [];
    if (summary.title) setTitle(summary.title, 'Foggy Bench · AI models play chess in the fog');
    else setTitle('Foggy Bench', 'AI models play chess in the fog');
    document.title = `${summary.title || summary.name} · Foggy Bench`;

    const everyPair = isArena() || summary.schedule === 'round-robin';
    const meetings = summary.gamesPerPairing === 2 && modes.length === 1 ? 'twice, once with each colour'
      : summary.gamesPerPairing === 1 ? 'once' : `${summary.gamesPerPairing} times`;
    const who = [models.length ? count(models.length, 'model', 'models') : '', bots.length ? count(bots.length, 'reference bot', 'reference bots') : '']
      .filter(Boolean).join(' and ') || 'The players';
    const pairing = everyPair ? `Every pair meets ${meetings}.`
      : models.length ? 'Every model plays the reference bots.' : 'The bots play each other.';
    $('runLead').textContent = `${who} play Blendchess, chess where each side sees only its own pieces. ${pairing} An umpire plays the moves and tells a player when a move is illegal, so the player can choose another.`;

    const facts = [];
    if (!summary.title) facts.push(['Run', summary.name]);
    const efforts = [...new Set(models.map((player) => player.effort).filter(Boolean))];
    if (modes.length) facts.push(['Rules', modes.join(' and ')]);
    if (efforts.length === 1) facts.push(['Effort', efforts[0]]);
    if (limits.maxIllegalPerTurn) facts.push(['Attempts per turn', String(limits.maxIllegalPerTurn)]);
    else if (limits.maxIllegalPerTurn === 0) facts.push(['Attempts per turn', 'no limit']);
    facts.push(limits.maxPlies ? ['Longest game', `${Math.floor(limits.maxPlies / 2)} moves each`] : ['Length of a game', 'no limit']);
    if (limits.answerSeconds) facts.push(['Clock', `${Math.round(limits.answerSeconds / 60)} min per answer`]);
    $('runFacts').replaceChildren(...facts.map(([label, value]) => el('li', {}, `${label}: `, el('b', { text: value }))));

    const state = progress();
    const played = finished().length;
    const scheduled = state ? state.scheduled : played;
    const bar = $('progressBar');
    bar.setAttribute('aria-valuemax', String(scheduled));
    bar.setAttribute('aria-valuenow', String(played));
    bar.firstElementChild.style.width = scheduled ? `${Math.round((100 * played) / scheduled)}%` : '0%';
    bar.classList.toggle('hidden', !scheduled);
    const line = $('progressLine');
    if (isLive()) {
      line.replaceChildren(el('span', { class: 'badge live', text: 'Live' }), ` ${played} of ${scheduled} games played · ${count(state.running.length, 'game', 'games')} on the boards now`);
    } else if (state && played < scheduled) {
      line.replaceChildren(el('span', { class: 'badge done', text: summary.snapshot ? 'Snapshot' : 'Paused' }), ` ${played} of ${scheduled} games played. The run was not finished at this time.`);
    } else {
      line.replaceChildren(el('span', { class: 'badge done', text: 'Finished' }), ` ${count(played, 'game', 'games')} played`);
    }
    $('updatedLine').textContent = `Results updated ${new Date(summary.updatedAt).toLocaleString()}.`;

    const both = modes.includes('easy') && modes.includes('hard');
    $('scopeTabs').classList.toggle('hidden', !both);
    if (!both) page.scope = 'all';
    const rules = summary.rules || '';
    $('rulesDetails').classList.toggle('hidden', !rules);
    $('rulesText').textContent = rules;
    $('attemptsText').textContent = limits.maxIllegalPerTurn
      ? `A player has ${limits.maxIllegalPerTurn} attempts per turn; if all of them are illegal, the turn is lost.`
      : limits.maxIllegalPerTurn === 0
        ? 'There is no limit on attempts: the player chooses again until a move is legal, and no turn is ever lost. The opponent is told about every illegal attempt.'
        : 'A player has a set number of attempts per turn; if all of them are illegal, the turn is lost.';
  }

  // --- Standings and statistics -----------------------------------------------------------------

  // The rows of the table for the chosen rule set, best first, followed by the players that have
  // not finished a game yet.
  function rankedRows() {
    const summary = page.summary;
    if (!summary) return [];
    const rows = summary.leaderboard
      .map((row) => ({ row, part: page.scope === 'all' ? row : row.byMode[page.scope] }))
      .filter((item) => item.part);
    // A cup or arena is ranked by total points; level on points, the better share is ahead.
    rows.sort((a, b) => (isArena()
      ? (b.part.points - a.part.points) || (b.part.percent ?? -1) - (a.part.percent ?? -1) || (b.row.rating - a.row.rating)
      : (b.part.foggy ?? -1) - (a.part.foggy ?? -1)));
    for (const player of summary.players || []) {
      if (rows.some(({ row }) => row.name === player.name)) continue;
      rows.push({ row: { ...player, kind: player.bot ? 'bot' : 'model', reference: REFERENCE.includes(player.name), idle: true }, part: null });
    }
    return rows;
  }

  function playerCell(row) {
    const label = playerLabel(row);
    return el('td', { class: 'left' }, el('span', { class: 'player' },
      el('span', { class: 'player-name', text: row.name }),
      label ? el('span', { class: 'player-sub', text: label }) : null));
  }

  function renderStandings() {
    const table = $('leaderboard');
    const rows = rankedRows();
    const arena = isArena();
    const heads = [
      ['#', 'rank', ''],
      ['Player', 'left', ''],
      ...(arena ? [] : [['Foggy', '', 'Share of points taken from the three reference bots, averaged, times 100']]),
      ['P', '', 'Games played'],
      ['W', '', materialDecides() ? 'Games won: by checkmate, or on material when a game ended without a checkmate' : 'Games won: by checkmate, or because the opponent gave up'],
      ['D', '', 'Games drawn'],
      ['L', '', materialDecides() ? 'Games lost: by checkmate, or on material when a game ended without a checkmate' : 'Games lost: by checkmate, or by giving up'],
      ['Pts', '', materialDecides() ? 'Points: 1 for a win by checkmate, ¾ for a win on material, ½ for a draw, ¼ for a loss on material' : 'Points: 1 for a win, ½ for a draw, 0 for a loss'],
      ['Share', 'col-share', 'Points taken, as a share of the points that were to be had'],
    ];
    table.querySelector('thead tr').replaceChildren(...heads.map(([text, cls, title]) => el('th', { class: cls || null, title: title || null, scope: 'col', text })));
    $('boardEmpty').classList.toggle('hidden', rows.length > 0);
    let position = 0;
    table.querySelector('tbody').replaceChildren(...rows.map(({ row, part }) => {
      if (!part) {
        return el('tr', { class: 'idle' }, el('td', { class: 'rank', text: '–' }), playerCell(row),
          ...(arena ? [] : [el('td', { text: '–' })]),
          el('td', { text: '0' }), el('td', { text: '0' }), el('td', { text: '0' }), el('td', { text: '0' }),
          el('td', { class: 'pts', text: '0' }), el('td', { class: 'col-share', text: '–' }));
      }
      position += 1;
      const won = part.wins + part.onMaterialWon;
      const lost = part.losses + part.onMaterialLost;
      return el('tr', { class: position === 1 && part.games ? 'first' : null },
        el('td', { class: 'rank', text: String(position) }),
        playerCell(row),
        ...(arena ? [] : [el('td', { text: fixed(part.foggy, 1) })]),
        el('td', { text: String(part.games) }),
        el('td', { title: part.onMaterialWon ? `${part.wins} by checkmate, ${part.onMaterialWon} on material` : null }, String(won), part.onMaterialWon ? el('small', { text: ` (${part.onMaterialWon} mat.)` }) : null),
        el('td', { text: String(part.draws) }),
        el('td', { title: part.onMaterialLost ? `${part.losses} by checkmate, ${part.onMaterialLost} on material` : null }, String(lost), part.onMaterialLost ? el('small', { text: ` (${part.onMaterialLost} mat.)` }) : null),
        el('td', { class: 'pts', text: quarters(part.points) }),
        el('td', { class: 'col-share' }, el('span', { class: 'share' },
          el('span', { class: 'share-bar', 'aria-hidden': 'true' }, el('span', { style: `width:${Math.round(part.percent || 0)}%` })),
          `${fixed(part.percent, 0)}%`)));
    }));
    $('standingsNote').textContent = rows.length ? scoringText() : '';
    // The rules box further down says the same for the run that is shown.
    if ($('scoringText')) $('scoringText').textContent = `${scoringText()} Players are ranked by the points they took.`;
  }

  function renderStats() {
    const table = $('statsTable');
    const rows = rankedRows().filter(({ part }) => part);
    $('stats').classList.toggle('hidden', rows.length === 0);
    // A run with no limit on attempts has no lost turns, so the column is left out there.
    const runLimits = (page.summary && page.summary.limits) || {};
    const noLostTurns = runLimits.maxIllegalPerTurn === 0 && runLimits.outOfTries === 'interrupt' && !((page.summary.modes || []).includes('hard'));
    const allHeads = [
      ['Player', 'left', ''],
      ['Illegal moves per turn', '', 'Moves the umpire refused, per turn'],
      ['Turns lost', '', 'Turns in which every attempt was illegal or no usable answer came. The player loses its move; when it is in check the umpire plays a random legal move for it'],
      ['Unusable answers', '', 'Answers that were not a possible move: no move in them, late, or discarded'],
      ['Seconds per turn', '', 'Time a turn took, all its attempts together'],
      ['Thinking tokens per turn', '', 'Reasoning tokens per turn, where the model\'s program reports them'],
      ['Moves per game', '', 'Average length of the player\'s games, in moves by each side'],
      materialDecides()
        ? ['Wins by mate / on material', '', 'Games the player won by checkmate, and games it won on material after a game ended without a checkmate']
        : ['Wins by mate', '', 'Games the player won by checkmate'],
      ['Answers discarded', '', 'Answers thrown away because the model reached for a tool'],
    ];
    const heads = noLostTurns ? allHeads.filter(([text]) => text !== 'Turns lost') : allHeads;
    table.querySelector('thead tr').replaceChildren(...heads.map(([text, cls, title]) => el('th', { class: cls || null, title: title || null, scope: 'col', text })));
    table.querySelector('tbody').replaceChildren(...rows.map(({ row, part }) => {
      const bot = row.kind === 'bot';
      const turns = Math.max(1, part.turns || 0);
      // A turn with no attempts left is a lost turn (forfeit), or, when the player is in check,
      // a move played by the umpire. Both count here.
      const lost = Math.round((((part.forfeitsPer100 || 0) + (part.umpirePer100 || 0)) * (part.turns || 0)) / 100);
      const unusable = Math.round((part.invalidPerTurn || 0) * (part.turns || 0));
      const cells = [
        fixed(part.illegalPerTurn, 2),
        ...(noLostTurns ? [] : [el('span', {}, String(lost), el('small', { text: ` of ${part.turns || 0}` }))]),
        bot ? '–' : String(unusable),
        bot ? '–' : fixed(part.secondsPerTurn, 0),
        bot || !part.tokensThink ? '–' : Math.round(part.tokensThink / turns).toLocaleString('en'),
        fixed((part.avgPlies || 0) / 2, 0),
        materialDecides() ? `${part.mates || 0} / ${part.onMaterialWon || 0}` : String(part.mates || 0),
        bot ? '–' : String(part.violations || 0),
      ];
      return el('tr', {}, playerCell(row),
        ...cells.map((value, index) => el('td', { 'data-label': heads[index + 1][0], class: index === cells.length - 1 && part.violations ? 'bad' : null }, value)));
    }));
  }

  // --- Head to head -----------------------------------------------------------------------------

  function renderMatrix() {
    const panel = $('matrix');
    const summary = page.summary;
    const show = Boolean(summary) && (isArena() || summary.schedule === 'round-robin');
    panel.classList.toggle('hidden', !show);
    if (!show) return;
    const rows = rankedRows();
    // With a handful of players the columns carry names; with many, and on a small screen, the
    // numbers of the rows (the stylesheet picks which of the two is shown).
    const table = $('matrixTable');
    table.classList.toggle('named', rows.length <= 6);
    table.querySelector('thead tr').replaceChildren(
      el('th', { class: 'rank', scope: 'col', text: '#' }),
      el('th', { class: 'left', scope: 'col', text: 'Player' }),
      ...rows.map(({ row }, index) => el('th', { class: 'col', scope: 'col', title: row.name },
        el('span', { class: 'col-name', text: row.name }), el('span', { class: 'col-num', 'aria-hidden': 'true', text: String(index + 1) }))),
      el('th', { class: 'col-points', scope: 'col', title: 'Points taken out of games played', text: 'Points' }));
    table.querySelector('tbody').replaceChildren(...rows.map(({ row, part }, index) => el('tr', {},
      el('td', { class: 'rank', text: String(index + 1) }),
      el('td', { class: 'left' }, el('span', { class: 'player-name', text: row.name }), row.reference ? el('span', { class: 'tag', text: 'BOT' }) : null),
      ...rows.map(({ row: other }) => {
        if (other.name === row.name) return el('td', { class: 'cell self' });
        const cell = part && part.versus && part.versus[other.name];
        if (!cell) return el('td', { class: 'cell none', text: '·' });
        const tone = cell.percent > 50 ? 'win' : cell.percent < 50 ? 'loss' : 'even';
        return el('td', { class: `cell ${tone}` }, el('button', {
          type: 'button',
          title: `${row.name} against ${other.name}: ${quarters(cell.points)} of ${cell.games}. Show these games.`,
          onclick: () => showPairing(row.name, other.name),
        }, quarters(cell.points), el('small', { text: ` / ${cell.games}` })));
      }),
      el('td', { class: 'col-points' }, part && part.games ? [quarters(part.points), el('small', { text: ` / ${part.games}` })] : '–'))));

    const state = progress();
    const parked = state ? Object.entries(state.parked || {}) : [];
    $('parkedLine').textContent = parked.length
      ? `Not being given new games: ${parked.map(([name, held]) => `${name} (${held.why})`).join('; ')}.`
      : '';
  }

  function showPairing(one, two) {
    page.player = one;
    page.versus = two;
    renderFilters();
    renderGames();
    // One finished game between the two: open it at once. More than one: show the list to pick from.
    const between = finished().filter((game) => (game.white === one && game.black === two) || (game.white === two && game.black === one));
    if (between.length === 1) openGame(between[0].id, { show: true });
    else $('games').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // --- Games list -------------------------------------------------------------------------------

  const REASONS = {
    checkmate: 'checkmate',
    resign: 'resignation',
    stalemate: 'stalemate',
    plyLimit: 'stopped at the longest length a game may have',
    threefold: 'same position three times',
    fivefold: 'same position five times',
    fiftyMove: 'no capture or pawn move for 50 moves',
    seventyFiveMove: 'no capture or pawn move for 75 moves',
    insufficientMaterial: 'not enough pieces to mate',
    kingCaptured: 'king captured',
  };

  // In words, how a game ended. A run caps the length of a game, as a guard against games that
  // never end: a game that reached the cap says how long it was.
  function reasonText(game) {
    const reason = game.reason === 'plyLimit' && game.plies
      ? `stopped after ${Math.floor(game.plies / 2)} moves by each side`
      : REASONS[game.reason] || game.reason;
    return game.adjudicated ? `${reason}, decided on material` : reason;
  }

  function gameButton(game, kind) {
    const names = (winner) => el('span', { class: 'names' },
      el('span', { class: 'dot white', 'aria-hidden': 'true' }), el('span', { class: winner === 'w' ? 'won' : null, text: game.white }),
      el('span', { class: 'vs', text: 'vs' }),
      el('span', { class: 'dot black', 'aria-hidden': 'true' }), el('span', { class: winner === 'b' ? 'won' : null, text: game.black }));
    const current = page.game && page.game.id === game.id ? 'true' : null;
    if (kind === 'upcoming') {
      // "pliesSoFar": the game was cut off (an account limit, a stopped run) and goes on from there.
      return el('div', { class: 'game upcoming' }, el('span', { class: 'score muted', text: game.pliesSoFar ? 'to go on' : 'to play' }), names(null),
        el('span', { class: 'meta', text: `${game.mode} rules${game.pliesSoFar ? ` · cut off at move ${Math.ceil(game.pliesSoFar / 2)}, goes on from there` : ''}` }));
    }
    if (kind === 'live') {
      const watchable = Boolean(game.live);
      return el(watchable ? 'button' : 'div', {
        class: `game${watchable ? '' : ' upcoming'}`,
        type: watchable ? 'button' : null,
        'aria-current': current,
        title: game.waiting || (watchable ? 'Watch this game' : null),
        onclick: watchable ? () => openGame(game.id, { show: true }) : null,
      }, el('span', { class: 'score' }, el('span', { class: 'badge live', text: 'Live' })), names(null),
      el('span', { class: 'meta', text: `ply ${game.plies}${game.waiting ? ' · waiting for a limit to lift' : ''}` }));
    }
    const ahead = game.points.w > game.points.b ? 'w' : game.points.b > game.points.w ? 'b' : null;
    const meta = [reasonText(game), `${Math.ceil(game.plies / 2)} moves`, duration(game.seconds)].filter(Boolean).join(' · ');
    return el('button', { class: 'game', type: 'button', 'aria-current': current, onclick: () => openGame(game.id, { show: true }) },
      el('span', { class: 'score', text: scoreText(game.points) }), names(ahead), el('span', { class: 'meta', text: meta }));
  }

  function renderGames() {
    const list = $('gameList');
    const summary = page.summary;
    if (!summary) {
      list.replaceChildren();
      return;
    }
    const wanted = (game) => (page.scope === 'all' || game.mode === page.scope)
      && (!page.player || game.white === page.player || game.black === page.player)
      && (!page.versus || game.white === page.versus || game.black === page.versus);
    const state = progress();
    const live = isLive();
    const entries = [
      ...(live ? state.running : []).filter(wanted).map((game) => ({ game, kind: 'live' })),
      ...finished().filter(wanted).map((game) => ({ game, kind: 'done' })),
      ...(state && !summary.snapshot ? state.upcoming || [] : []).filter(wanted).map((game) => ({ game, kind: 'upcoming' })),
    ];
    if (!entries.length) {
      list.replaceChildren(el('p', { class: 'empty', text: 'No games.' }));
      return;
    }
    const rounds = entries.some(({ game }) => game.round);
    if (rounds) {
      // Rounds with a game on the boards come first, so a table that is being widened shows
      // what is played now above the rounds that were finished earlier.
      const liveRounds = new Set(entries.filter((entry) => entry.kind === 'live').map((entry) => entry.game.round));
      const first = (entry) => (liveRounds.has(entry.game.round) ? 0 : 1);
      entries.sort((a, b) => first(a) - first(b) || (a.game.round || 999) - (b.game.round || 999) || a.game.id.localeCompare(b.game.id));
      const nodes = [];
      let round = null;
      for (const entry of entries) {
        if (entry.game.round !== round) {
          round = entry.game.round;
          // A round of a player who joined the table later carries a note ("haiku-5.5 joins").
          const note = round && summary.roundNotes && summary.roundNotes[round];
          nodes.push(el('p', { class: 'round-title', text: round ? `Round ${round}${note ? ` · ${note}` : ''}` : 'Other games' }));
        }
        nodes.push(gameButton(entry.game, entry.kind));
      }
      list.replaceChildren(...nodes);
      return;
    }
    // Without rounds: games on the boards first, then games between models, then the rest.
    const order = { live: 0, done: 1, upcoming: 2 };
    const weight = (game) => (REFERENCE.includes(game.white) ? 1 : 0) + (REFERENCE.includes(game.black) ? 1 : 0);
    entries.sort((a, b) => order[a.kind] - order[b.kind] || weight(a.game) - weight(b.game) || a.game.id.localeCompare(b.game.id));
    list.replaceChildren(...entries.map(({ game, kind }) => gameButton(game, kind)));
  }

  function renderFilters() {
    const names = page.summary ? (page.summary.players || page.summary.leaderboard).map((row) => row.name) : [];
    const select = $('playerFilter');
    select.replaceChildren(el('option', { value: '', text: 'All players' }), ...names.map((name) => el('option', { value: name, text: name })));
    select.value = names.includes(page.player) ? page.player : '';
    page.player = select.value;
    const versus = $('versusFilter');
    versus.replaceChildren(el('option', { value: '', text: 'against anyone' }), ...names.map((name) => el('option', { value: name, text: `against ${name}` })));
    versus.value = names.includes(page.versus) ? page.versus : '';
    page.versus = versus.value;
  }

  // --- Replay -----------------------------------------------------------------------------------

  const squares = [];

  function initBoard() {
    const board = $('board');
    for (let i = 0; i < 64; i += 1) {
      const square = el('div', { class: `sq ${(Math.floor(i / 8) + (i % 8)) % 2 ? 'dark' : 'light'}` });
      // Each square's fog starts at its own point of the drift, so the fog does not move as one sheet.
      square.style.setProperty('--fog-delay', `${-Math.random() * 9}s`);
      squares.push(square);
      board.append(square);
    }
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
    const material = { w: 0, b: 0 };
    for (let i = 0; i < 64; i += 1) {
      const r = Math.floor(i / 8);
      const c = i % 8;
      const piece = position.board[r][c];
      if (piece) material[piece.color] += PIECE_VALUES[piece.type];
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
    const lead = material.w - material.b;
    $('matWhite').textContent = page.game ? `material ${material.w}${lead > 0 ? ` (+${lead})` : ''}` : '';
    $('matBlack').textContent = page.game ? `material ${material.b}${lead < 0 ? ` (+${-lead})` : ''}` : '';
  }

  function tryItem(attempt) {
    const move = attempt.move ? el('span', { class: 'mv', text: attempt.move }) : null;
    if (attempt.outcome === 'played') return el('li', { class: 'played' }, el('span', {}, move, ` played${attempt.san ? ` (${attempt.san})` : ''}`));
    if (attempt.outcome === 'illegal') return el('li', { class: 'illegal' }, el('span', {}, move, ' illegal: told so, chooses again'));
    if (attempt.outcome === 'forfeit') {
      return el('li', { class: 'lost' }, el('span', {}, attempt.by === 'umpire' ? 'out of attempts: the turn is lost' : [move, ' illegal: the turn is lost']));
    }
    if (attempt.outcome === 'invalid' && attempt.late) return el('li', { class: 'unusable' }, 'no answer inside the time limit');
    if (attempt.outcome === 'invalid' && attempt.violation) return el('li', { class: 'unusable' }, `answer thrown away: ${attempt.violation}`);
    if (attempt.outcome === 'invalid' && attempt.declined) return el('li', { class: 'unusable' }, 'the model\'s service declined the request');
    if (attempt.outcome === 'invalid') return el('li', { class: 'unusable' }, el('span', {}, attempt.move ? ['“', move, '” is not a possible move'] : 'no move in the answer'));
    if (attempt.outcome === 'umpire') return el('li', { class: 'played' }, el('span', {}, 'out of attempts while in check: the umpire played ', move));
    if (attempt.outcome === 'resign') return el('li', { class: 'lost' }, 'resigned');
    return el('li', {}, `${attempt.move} ${attempt.outcome}`);
  }

  function renderTurn() {
    const game = page.game;
    const box = $('turnInfo');
    if (!game) {
      box.replaceChildren(el('p', { class: 'note', text: 'The attempts of each turn and the note the model left for itself show up here.' }));
      return;
    }
    const atEnd = page.index === page.positions.length - 1;
    const outcome = !game.live && atEnd && game.outcome && game.outcome.points
      ? el('p', { class: 'outcome', text: `Game over: ${scoreText(game.outcome.points)}, ${reasonText({ reason: game.outcome.reason, adjudicated: game.outcome.adjudicated, plies: game.outcome.plies })}.` })
      : null;
    if (page.index === 0) {
      fill(box, el('p', { class: 'who', text: 'Start position' }),
        el('p', { text: `${game.white.name} has White, ${game.black.name} has Black. ${game.mode === 'hard' ? 'Hard rules: an illegal move costs the turn.' : 'After an illegal move the player is told and chooses again.'}` }),
        outcome);
      return;
    }
    const turn = game.turns[page.index - 1];
    if (!turn) {
      fill(box, outcome);
      return;
    }
    const seat = turn.color === 'w' ? game.white : game.black;
    const noted = [...turn.tries].reverse().find((attempt) => attempt.notes);
    fill(box,
      el('p', { class: 'who' }, `Move ${Math.ceil(turn.ply / 2)} · ${seat.name} (${turn.color === 'w' ? 'White' : 'Black'})`,
        turn.ms && seat.kind !== 'bot' ? el('span', { class: 'took-time', text: ` · ${duration(turn.ms / 1000)}` }) : null),
      el('ol', { class: 'tries' }, ...turn.tries.map(tryItem)),
      noted ? el('p', { class: 'notes' }, el('b', { text: 'Note to itself' }), noted.notes) : null,
      outcome);
  }

  function renderPlies() {
    const game = page.game;
    const list = $('plyList');
    if (!game) {
      list.replaceChildren(el('li', {}, el('span', { class: 'empty', text: 'No game open.' })));
      return;
    }
    if (!game.moves.length) {
      list.replaceChildren(el('li', {}, el('span', { class: 'empty', text: 'No move has been played yet.' })));
      return;
    }
    const rows = [];
    game.moves.forEach((ply, index) => {
      if (index % 2 === 0) rows.push(el('li', {}, el('span', { class: 'num', text: `${index / 2 + 1}.` })));
      rows[rows.length - 1].append(el('button', {
        class: `${ply.forfeit ? 'lost' : ''}${page.index === index + 1 ? ' current' : ''}`.trim() || null,
        type: 'button',
        title: ply.forfeit ? 'Turn lost' : null,
        text: ply.forfeit ? '–' : ply.san,
        onclick: () => step(index + 1),
      }));
    });
    list.replaceChildren(...rows);
    const current = list.querySelector('.current');
    if (current) {
      // Keep the current move in sight without moving the page itself.
      const top = current.offsetTop - list.offsetTop;
      if (top < list.scrollTop || top + current.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = Math.max(0, top - list.clientHeight / 2);
    }
  }

  function renderViewer() {
    const game = page.game;
    const last = Math.max(0, page.positions.length - 1);
    $('seatWhite').textContent = game ? game.white.name : 'White';
    $('seatBlack').textContent = game ? game.black.name : 'Black';
    const toMove = game && game.live && page.index === last ? game.toMove : '';
    $('seatWhite').parentElement.classList.toggle('to-move', toMove === 'w');
    $('seatBlack').parentElement.classList.toggle('to-move', toMove === 'b');
    if (!game) {
      $('viewerTitle').textContent = 'Replay';
      $('viewerMeta').textContent = 'Pick a game from the list.';
    } else if (game.live) {
      const minutes = Math.floor((Date.now() - (game.updatedAt || Date.now())) / 60000);
      const mover = game.toMove === 'w' ? game.white.name : game.toMove === 'b' ? game.black.name : '';
      $('viewerTitle').replaceChildren(`${game.white.name} vs ${game.black.name} `, el('span', { class: 'badge live', text: 'Live' }));
      $('viewerMeta').textContent = `${game.mode} rules · ply ${game.moves.length}${mover ? ` · ${mover} to move${minutes >= 1 ? `, thinking for ${minutes} min` : ''}` : ''}`;
    } else {
      const outcome = game.outcome;
      $('viewerTitle').textContent = `${game.white.name} vs ${game.black.name}`;
      // A game that stopped again at the same place (its player still limited) says it once.
      const cuts = [...new Set((game.carriedOn || []).map((entry) => Math.ceil(entry.ply / 2)))];
      $('viewerMeta').textContent = `${scoreText(outcome.points)} · ${reasonText({ reason: outcome.reason, adjudicated: outcome.adjudicated, plies: outcome.plies })} · ${Math.ceil(outcome.plies / 2)} moves · ${game.mode} rules${cuts.length ? ` · cut off at move ${cuts.join(' and ')} and carried on from there` : ''}`;
    }
    $('replayLabel').textContent = `${page.index} / ${last}`;
    for (const button of document.querySelectorAll('[data-step]')) {
      const back = button.dataset.step === 'first' || button.dataset.step === 'prev';
      button.disabled = !game || (back ? page.index <= 0 : page.index >= last);
    }
    $('replayPlay').disabled = !game || last < 1;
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
    renderViewer();
  }

  // --- Autoplay: the open game runs by itself, one move per tick --------------------------------

  let autoplayTimer = null;

  function showAutoplay() {
    const button = $('replayPlay');
    button.textContent = autoplayTimer ? 'Pause' : 'Play';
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
    // From the final position, Play starts the game over.
    if (page.index >= page.positions.length - 1) {
      page.index = 0;
      renderViewer();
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
      refresh();
    }
    renderViewer();
  }

  async function openGame(id, { show = false } = {}) {
    stopAutoplay();
    stopWatching();
    const game = await loadGame(id);
    if (!game) {
      $('viewerMeta').textContent = 'That game file could not be loaded.';
      return;
    }
    page.game = game;
    page.positions = buildPositions(game.moves);
    // A game in play opens at its newest position, a finished one at the start.
    page.index = game.live ? page.positions.length - 1 : 0;
    if (game.live) liveTimer = setInterval(followLive, 4000);
    setUrl();
    renderGames();
    renderViewer();
    if (show) $('viewer').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // --- Runs -------------------------------------------------------------------------------------

  function renderAll() {
    renderHero();
    renderFilters();
    renderStandings();
    renderStats();
    renderMatrix();
    renderGames();
  }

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
    renderAll();
    renderViewer();
    if (gameId) {
      await openGame(gameId);
      return;
    }
    setUrl();
    // Nothing was asked for: put a game on the board, so the page shows what the benchmark is.
    // A game in play if there is one, else the newest finished game.
    const state = progress();
    const onBoards = isLive() ? state.running.filter((game) => game.live) : [];
    const done = finished();
    const first = onBoards[0] || done[done.length - 1];
    if (first) {
      await openGame(first.id);
      setUrl();
    }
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
    renderAll();
  }

  // The game's four colour themes. The page starts in the one chosen in the game on this device
  // (index.html reads it before the first paint); the button here steps through them.
  const THEMES = ['arcade', 'handheld', 'amber', 'paper'];

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    // The fog texture is drawn in a colour that shows on the theme's board.
    document.documentElement.style.setProperty('--fog-url', `url("${sprites.fogTexture(theme === 'paper' ? '#241a12' : '#ffffff')}")`);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#140b2b');
    $('themeToggle').title = `Colours: ${theme}. Press for the next set.`;
  }

  function nextTheme() {
    const now = THEMES.indexOf(document.documentElement.dataset.theme);
    const theme = THEMES[(now + 1) % THEMES.length];
    try {
      localStorage.setItem('foggy-theme', theme);
    } catch {
      // private browsing: the choice lasts for this visit only
    }
    applyTheme(theme);
  }

  async function boot() {
    initBoard();
    applyTheme(THEMES.includes(document.documentElement.dataset.theme) ? document.documentElement.dataset.theme : 'arcade');
    renderViewer();
    $('themeToggle').addEventListener('click', nextTheme);
    document.querySelectorAll('[data-scope]').forEach((button) => button.addEventListener('click', () => {
      page.scope = button.dataset.scope;
      document.querySelectorAll('[data-scope]').forEach((other) => other.classList.toggle('active', other === button));
      renderStandings();
      renderStats();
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
      if (event.target.tagName === 'SELECT' || event.target.tagName === 'INPUT' || !page.game) return;
      if (event.key === 'ArrowLeft') step('prev');
      else if (event.key === 'ArrowRight') step('next');
      else if (event.key === ' ' && event.target.tagName !== 'BUTTON' && event.target.tagName !== 'SUMMARY' && event.target.tagName !== 'A') {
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
    setInterval(refresh, 15000);

    let runs = [];
    try {
      runs = (await getJson('results/index.json')).runs || [];
    } catch {
      runs = [];
    }
    $('runSelect').replaceChildren(...runs.map((run) => el('option', { value: run.name, text: run.title || run.name })));
    $('runSelect').parentElement.classList.toggle('hidden', runs.length < 2);
    if (!runs.length) {
      renderAll();
      $('boardEmpty').classList.remove('hidden');
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const wanted = runs.some((run) => run.name === params.get('run')) ? params.get('run') : runs[0].name;
    $('runSelect').value = wanted;
    await openRun(wanted, params.get('game') || '');
  }

  boot();
})();
