#!/usr/bin/env node
// Writes the finished games of a cup for the web page: results/summary.json, and results/games/<id>.json per game.
//   node publish.mjs configs/cup.json
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, rules, schedule } from './game.mjs';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const from = path.join(os.homedir(), '.local/share/foggybench', config.name);
const to = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results');
const square = (p) => `${'abcdefgh'[p.c]}${8 - p.r}`;
const UNPLAYED = ['illegal', 'impossible', 'no move'];
const LONGEST = 1500;

// What a player said besides its move. A few replies run on for pages of blank space or the same line; those are cut.
function words(text) {
  const lines = text.replace(/[^\S\n]+/g, ' ').split('\n').map((line) => line.trim());
  while (lines.length && !lines.at(-1)) lines.pop();
  if (lines.length && /^[*`]*MOVE:/i.test(lines.at(-1))) lines.pop();
  const said = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return said.length > LONGEST ? `${said.slice(0, LONGEST).trimEnd()} … (cut: the whole reply has ${text.length.toLocaleString('en')} characters)` : said;
}

rmSync(path.join(to, 'games'), { recursive: true, force: true });
mkdirSync(path.join(to, 'games'), { recursive: true });

const table = new Map(config.players.map((p) => [p.name, { name: p.name, points: 0, won: 0, drawn: 0, lost: 0, turns: 0, illegal: 0, ms: 0 }]));
const games = [];
let updatedAt = 0;
for (const { id } of schedule(config)) {
  const game = load(path.join(from, id));
  if (!game || !game.result) continue;
  const points = { w: game.result.w, b: game.result.b };
  // A game its service would not let a player finish, given to the other side by hand.
  const how = game.result.how.startsWith('awarded') ? 'awarded' : game.result.how;
  const moves = game.state.log.map((ply) => ({
    san: ply.san, from: square(ply.from), to: square(ply.to),
    ...(ply.promotion && { promotion: ply.promotion }), ...(ply.capture && { capture: ply.capture.square }),
  }));
  // One turn is every attempt up to the move that was played.
  const turns = [];
  let open = false;
  for (const reply of game.replies) {
    if (!open) turns.push({ color: reply.color, ms: 0, tries: [] });
    const turn = turns.at(-1);
    turn.ms += reply.ms;
    const said = words(reply.text);
    turn.tries.push({ move: reply.move, outcome: reply.outcome, ...(said && { said }) });
    open = UNPLAYED.includes(reply.outcome);
  }
  for (const color of ['w', 'b']) {
    const row = table.get(game.players[color].name);
    const own = turns.filter((turn) => turn.color === color);
    row.points += points[color];
    row[points[color] === 1 ? 'won' : points[color] ? 'drawn' : 'lost'] += 1;
    row.turns += own.length;
    row.ms += own.reduce((sum, turn) => sum + turn.ms, 0);
    row.illegal += own.flatMap((turn) => turn.tries).filter((one) => one.outcome === 'illegal').length;
  }
  const about = { id, white: game.players.w.name, black: game.players.b.name, points, how, moves: Math.ceil(moves.length / 2) };
  games.push(about);
  updatedAt = Math.max(updatedAt, game.state.lastActivity);
  writeFileSync(path.join(to, 'games', `${id}.json`), JSON.stringify({ ...about, moves, turns }));
}
const players = [...table.values()].filter((row) => row.turns).sort((a, b) => b.points - a.points || b.won - a.won)
  .map(({ turns, illegal, ms, ...row }) => ({ ...row, illegal: Number((illegal / turns).toFixed(3)), seconds: Number((ms / turns / 1000).toFixed(1)) }));
writeFileSync(path.join(to, 'summary.json'), `${JSON.stringify({ updatedAt, rules: rules('w', config.minutes), players, games }, null, 1)}\n`);
console.log(`${games.length} games of ${players.length} players written to ${to}`);
