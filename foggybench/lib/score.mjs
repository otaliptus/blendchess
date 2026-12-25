// Turns a pile of game records into a leaderboard.
//
// Points per game: 1 for a win (mate or resignation), 0 for a loss, 0.5 for a draw. A game that
// ran to the move limit, the 50-move rule or a repetition is decided on material: the side ahead
// by the margin gets 0.75 and the other 0.25 (see match.mjs).
//
// Foggy score: the share of points a player took from each reference bot (random, hunter,
// tracker), averaged with equal weight, times 100. It is reported for each rule set and overall.
// 50 against a bot means level with it.
//
// Rating: an Elo-style number fitted to every game in the run, with the random bot pinned at 500.
// It needs enough games between the same players to mean much; the Foggy score is the headline.
//
// Arena runs and cups (everybody plays everybody) are ranked by the points a player took in
// total. The share of the points that were to be had ("score") is shown beside it and breaks a
// tie. The summary carries every head-to-head result for the matrix on the results page.

import { REFERENCE_NAMES } from './constants.mjs';

const STAT_KEYS = ['turns', 'played', 'illegal', 'forfeits', 'invalid', 'umpireMoves', 'captures', 'checks', 'ms', 'tokensIn', 'tokensOut', 'calls', 'tokensThink', 'costUsd', 'violations', 'late'];

function blank(name) {
  const stats = {};
  for (const key of STAT_KEYS) stats[key] = 0;
  return {
    name,
    games: 0, points: 0, wins: 0, losses: 0, draws: 0, onMaterialWon: 0, onMaterialLost: 0, mates: 0, mated: 0,
    plies: 0, stats, versus: {},
  };
}

function add(row, game, color) {
  const mine = game.outcome.points[color];
  const other = color === 'w' ? 'b' : 'w';
  const opponent = (other === 'w' ? game.white : game.black).name;
  row.games += 1;
  row.points += mine;
  row.plies += game.outcome.plies;
  if (mine === 1) row.wins += 1;
  else if (mine === 0) row.losses += 1;
  else if (mine === 0.5) row.draws += 1;
  else if (mine > 0.5) row.onMaterialWon += 1;
  else row.onMaterialLost += 1;
  if (game.outcome.reason === 'checkmate') {
    if (game.outcome.winner === color) row.mates += 1;
    else row.mated += 1;
  }
  for (const key of STAT_KEYS) row.stats[key] += game.stats[color][key] || 0;
  const versus = row.versus[opponent] || (row.versus[opponent] = { games: 0, points: 0 });
  versus.games += 1;
  versus.points += mine;
}

function foggy(row) {
  const parts = REFERENCE_NAMES
    .filter((name) => name !== row.name && row.versus[name] && row.versus[name].games)
    .map((name) => (100 * row.versus[name].points) / row.versus[name].games);
  if (!parts.length) return null;
  return parts.reduce((sum, value) => sum + value, 0) / parts.length;
}

// Elo-style ratings by repeated small corrections towards the observed scores. Every player also
// gets two imaginary draws against a 1000-rated player, so a perfect score stays finite.
export function fitRatings(games, names) {
  const rating = Object.fromEntries(names.map((name) => [name, 1000]));
  const expected = (a, b) => 1 / (1 + 10 ** ((b - a) / 400));
  for (let round = 0; round < 3000; round += 1) {
    const delta = Object.fromEntries(names.map((name) => [name, 0]));
    const count = Object.fromEntries(names.map((name) => [name, 0]));
    for (const game of games) {
      const white = game.white.name;
      const black = game.black.name;
      const want = expected(rating[white], rating[black]);
      delta[white] += game.outcome.points.w - want;
      delta[black] += game.outcome.points.b - (1 - want);
      count[white] += 1;
      count[black] += 1;
    }
    for (const name of names) {
      delta[name] += 2 * (0.5 - expected(rating[name], 1000));
      count[name] += 2;
      rating[name] += (24 * delta[name]) / count[name];
    }
  }
  const shift = rating.random === undefined ? 0 : 500 - rating.random;
  return Object.fromEntries(names.map((name) => [name, Math.round(rating[name] + shift)]));
}

function finish(row) {
  const stats = row.stats;
  const perTurn = (value) => (stats.turns ? value / stats.turns : 0);
  return {
    name: row.name,
    games: row.games,
    points: row.points,
    percent: row.games ? (100 * row.points) / row.games : null,
    foggy: foggy(row),
    wins: row.wins,
    draws: row.draws,
    losses: row.losses,
    onMaterialWon: row.onMaterialWon,
    onMaterialLost: row.onMaterialLost,
    mates: row.mates,
    mated: row.mated,
    avgPlies: row.games ? row.plies / row.games : 0,
    // Per turn: illegal moves, and answers that were not a possible move at all.
    illegalPerTurn: perTurn(stats.illegal),
    invalidPerTurn: perTurn(stats.invalid),
    // Per 100 turns: turns the umpire had to play, and turns lost on hard rules.
    umpirePer100: 100 * perTurn(stats.umpireMoves),
    forfeitsPer100: 100 * perTurn(stats.forfeits),
    capturesPerGame: row.games ? stats.captures / row.games : 0,
    secondsPerTurn: perTurn(stats.ms) / 1000,
    tokensIn: stats.tokensIn,
    tokensOut: stats.tokensOut,
    tokensThink: stats.tokensThink,
    costUsd: stats.costUsd,
    calls: stats.calls,
    turns: stats.turns,
    // Answers thrown away because the model reached for a tool.
    violations: stats.violations,
    // Answers that missed the game's time limit.
    late: stats.late,
    versus: Object.fromEntries(Object.entries(row.versus).map(([name, value]) => [name, {
      games: value.games,
      points: value.points,
      percent: (100 * value.points) / value.games,
    }])),
  };
}

export function summarize(games, players, { arena = false } = {}) {
  const scored = games.filter((game) => game.outcome && game.outcome.points);
  const names = players.map((player) => player.name);
  const tables = { all: {}, easy: {}, hard: {} };
  for (const game of scored) {
    for (const [color, seat] of [['w', game.white], ['b', game.black]]) {
      for (const scope of ['all', game.mode]) {
        const table = tables[scope];
        if (!table) continue;
        add(table[seat.name] || (table[seat.name] = blank(seat.name)), game, color);
      }
    }
  }
  const ratings = fitRatings(scored, names);
  const rows = names.filter((name) => tables.all[name]).map((name) => {
    const overall = finish(tables.all[name]);
    const byMode = {};
    for (const mode of ['easy', 'hard']) byMode[mode] = tables[mode][name] ? finish(tables[mode][name]) : null;
    // Overall Foggy score: the two rule sets count the same, however many games each had.
    const modeScores = ['easy', 'hard'].map((mode) => byMode[mode] && byMode[mode].foggy).filter((value) => value !== null && value !== undefined);
    const spec = players.find((player) => player.name === name) || {};
    return {
      ...overall,
      foggy: modeScores.length ? modeScores.reduce((sum, value) => sum + value, 0) / modeScores.length : overall.foggy,
      rating: ratings[name],
      kind: spec.bot ? 'bot' : 'model',
      reference: REFERENCE_NAMES.includes(name),
      model: spec.model || '',
      provider: spec.provider || '',
      effort: spec.effort || '',
      byMode,
    };
  });
  // An arena or cup is ranked by the points a player took in total. Level on points: the one
  // that needed fewer games is ahead (the better share), then the rating fitted to all games.
  if (arena) rows.sort((a, b) => b.points - a.points || (b.percent ?? -1) - (a.percent ?? -1) || b.rating - a.rating);
  else rows.sort((a, b) => (b.foggy ?? -1) - (a.foggy ?? -1) || b.rating - a.rating);
  return {
    arena,
    leaderboard: rows,
    errors: games.filter((game) => game.error).map((game) => ({ id: game.id, error: game.error })),
  };
}

export function leaderboardText(summary) {
  const pad = (value, width) => String(value).padEnd(width);
  const num = (value, digits = 0) => (value === null || value === undefined ? '-' : value.toFixed(digits));
  const lines = [
    `${pad('player', 22)}${pad('score', 7)}${pad('foggy', 7)}${pad('easy', 7)}${pad('hard', 7)}${pad('rating', 8)}${pad('games', 7)}${pad('W/D/L', 12)}${pad('on mat.', 9)}${pad('illegal/turn', 14)}${pad('unusable/turn', 15)}${pad('umpire/100', 12)}tool use`,
  ];
  for (const row of summary.leaderboard) {
    lines.push([
      pad(row.name, 22),
      pad(num(row.percent, 1), 7),
      pad(num(row.foggy, 1), 7),
      pad(num(row.byMode.easy && row.byMode.easy.foggy, 1), 7),
      pad(num(row.byMode.hard && row.byMode.hard.foggy, 1), 7),
      pad(row.rating, 8),
      pad(row.games, 7),
      pad(`${row.wins}/${row.draws}/${row.losses}`, 12),
      pad(`+${row.onMaterialWon} -${row.onMaterialLost}`, 9),
      pad(num(row.illegalPerTurn, 2), 14),
      pad(num(row.invalidPerTurn, 3), 15),
      pad(num(row.umpirePer100, 1), 12),
      row.violations || 0,
    ].join(''));
  }
  return lines.join('\n');
}

// The arena as text: who has played what, the matrix, and what is on the boards. For a terminal.
export function standingsText(summary) {
  const rows = summary.leaderboard;
  const names = [...rows.map((row) => row.name)];
  for (const player of summary.players || []) if (!names.includes(player.name)) names.push(player.name);
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
  const short = (value) => {
    const whole = Math.floor(value);
    const fraction = { 0.25: '¼', 0.5: '½', 0.75: '¾' }[value - whole] || '';
    return `${whole || (fraction ? '' : '0')}${fraction}`;
  };
  const width = Math.max(...names.map((name) => name.length), 6) + 1;
  const lines = [];
  const progress = summary.progress;
  const scored = summary.games.filter((game) => game.points).length;
  lines.push(`FOGGY BENCH  ${summary.name}   ${scored} games played${progress ? ` of ${progress.scheduled}` : ''}   ${new Date(summary.updatedAt).toTimeString().slice(0, 8)}`);
  lines.push('');
  lines.push(`${' #'} ${'player'.padEnd(width)} ${'score'.padStart(6)} ${'pts'.padStart(5)} ${'games'.padStart(5)}  ${'W/D/L'.padEnd(9)} ${'mat.'.padEnd(6)} ${'s/turn'.padStart(6)} ${'think'.padStart(6)} ${'ill.'.padStart(5)} ${'lost'.padStart(5)} ${'bad'.padStart(4)} ${'disc'.padStart(4)}`);
  names.forEach((name, index) => {
    const row = byName[name];
    if (!row) {
      lines.push(`${String(index + 1).padStart(2)} ${name.padEnd(width)} ${'-'.padStart(6)}`);
      return;
    }
    const model = row.kind !== 'bot';
    lines.push([
      String(index + 1).padStart(2),
      name.padEnd(width),
      row.percent.toFixed(1).padStart(6),
      short(row.points).padStart(5),
      String(row.games).padStart(5),
      ` ${`${row.wins}/${row.draws}/${row.losses}`.padEnd(9)}`,
      `+${row.onMaterialWon}-${row.onMaterialLost}`.padEnd(6),
      (model ? row.secondsPerTurn.toFixed(0) : '').padStart(6),
      (model && row.turns ? String(Math.round(row.tokensThink / row.turns)) : '').padStart(6),
      row.illegalPerTurn.toFixed(2).padStart(5),
      (row.forfeitsPer100 + row.umpirePer100).toFixed(1).padStart(5),
      (model ? String(Math.round(row.invalidPerTurn * row.turns)) : '').padStart(4),
      (model ? String(row.violations || 0) : '').padStart(4),
    ].join(' '));
  });
  lines.push('');
  lines.push('score: share of points x 100 · mat.: games won/lost on material · think: reasoning tokens a turn · ill.: illegal moves a turn · lost: turns per 100 with no attempt left (the move is lost, or the umpire moves when in check) · bad: unusable answers · disc.: answers discarded by the audit (a tool call, or more than one round)');
  lines.push('');
  lines.push(`${''.padEnd(width + 3)}${names.map((_, index) => String(index + 1).padStart(5)).join('')}`);
  names.forEach((name, index) => {
    const row = byName[name];
    const cells = names.map((other) => {
      if (other === name) return '    ■';
      const cell = row && row.versus[other];
      return (cell ? `${short(cell.points)}/${cell.games}` : '·').padStart(5);
    });
    lines.push(`${String(index + 1).padStart(2)} ${name.padEnd(width)}${cells.join('')}`);
  });
  if (progress && progress.running && progress.running.length) {
    lines.push('');
    lines.push(`On the boards (${progress.running.length}):`);
    for (const game of progress.running) {
      lines.push(`  ${game.mode.padEnd(4)} ${`${game.white} v ${game.black}`.padEnd(42)} ply ${String(game.plies).padStart(3)}${game.waiting ? `   ${game.waiting}` : ''}`);
    }
  }
  const parked = progress ? Object.entries(progress.parked || {}) : [];
  if (parked.length) {
    lines.push('');
    lines.push('Not being given new games:');
    for (const [name, held] of parked) lines.push(`  ${name}: ${held.why}`);
  }
  return lines.join('\n');
}
