#!/usr/bin/env node
// Foggy Bench: language models play Blendchess against each other, each in its own harness.
//   node run.mjs configs/cup.json              plays; run it again to carry on where it stopped
//   node run.mjs configs/cup.json standings    the table so far
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ask, stop } from './harness.mjs';
import { create, load, nextUp, play, schedule, Trouble } from './game.mjs';

const REST = 30 * 60_000;
const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
// Outside the repository: a player's home holds its whole session.
const root = path.join(os.homedir(), '.local/share/foggybench', config.name);
const games = schedule(config);
const dirOf = (game) => path.join(root, game.id);
const time = () => new Date().toTimeString().slice(0, 8);

function standings() {
  const table = new Map(config.players.map((p) => [p.name, { points: 0, won: 0, drawn: 0, lost: 0 }]));
  let done = 0;
  for (const item of games) {
    const game = load(dirOf(item));
    if (!game || !game.result) continue;
    done += 1;
    for (const [name, points] of [[item.white.name, game.result.w], [item.black.name, game.result.b]]) {
      const row = table.get(name);
      row.points += points;
      row[points === 1 ? 'won' : points ? 'drawn' : 'lost'] += 1;
    }
  }
  console.log(`\n${done} of ${games.length} games finished`);
  for (const [name, r] of [...table].filter(([, row]) => row.won + row.drawn + row.lost).sort((a, b) => b[1].points - a[1].points)) console.log(`${name.padEnd(18)} ${String(r.points).padStart(5)}   +${r.won} =${r.drawn} -${r.lost}`);
}

// Two runners on the same games would stop each other's containers.
function alone() {
  const lock = path.join(root, 'runner.pid');
  mkdirSync(root, { recursive: true });
  const other = existsSync(lock) ? Number(readFileSync(lock, 'utf8')) : 0;
  if (other && existsSync(`/proc/${other}/cmdline`) && readFileSync(`/proc/${other}/cmdline`, 'utf8').includes('run.mjs')) {
    console.error(`${config.name} is already being played (process ${other}).`);
    process.exit(1);
  }
  writeFileSync(lock, String(process.pid));
}

async function run() {
  alone();
  // The games of a frozen player wait, as they are, until its name is taken off the list; nobody waits for them.
  const frozen = (game) => (config.frozen || []).some((name) => name === game.white.name || name === game.black.name);
  const open = games.filter((game) => !(load(dirOf(game)) || {}).result);
  const queue = open.filter((game) => !frozen(game));
  const playing = new Set();
  console.log(`${config.name}: ${games.length} games, ${queue.length} to play, ${config.atOnce} at a time${open.length > queue.length ? `, ${open.length - queue.length} frozen (${config.frozen.join(', ')})` : ''}`);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      stop([...playing].flatMap((game) => [`foggybench-${game.id}-w`, `foggybench-${game.id}-b`]));
      console.log('\nStopped. Every game is saved.');
      process.exit(130);
    });
  }
  const one = async (item) => {
    const dir = dirOf(item);
    const label = `${item.white.name} v ${item.black.name}`.padEnd(34);
    if (!load(dir)) create(dir, item.id, item.white, item.black);
    try {
      const game = await play(dir, {
        minutes: config.minutes,
        ask,
        stop,
        onReply: (g, r) => console.log(`${time()}  ${label} ${String(Math.ceil(g.state.log.length / 2)).padStart(3)} ${g.players[r.color].name.padEnd(16)} ${`${r.move} ${r.outcome}`.padEnd(18)} ${Math.round(r.ms / 1000)} s${r.tools && r.tools.length ? `  tools: ${[...new Set(r.tools)].join(', ')}` : ''}`),
      });
      console.log(`${time()}  ${label} OVER ${game.result.w}-${game.result.b} (${game.result.how})`);
    } catch (failure) {
      // Not the player's fault: the game rests and goes on later, and another one takes its place.
      item.rest = Date.now() + REST;
      queue.push(item);
      console.log(`${time()}  ${label} RESTS 30 min. ${failure instanceof Trouble ? failure.message.replace(/\s+/g, ' ').slice(0, 220) : failure.stack}`);
    }
  };
  let among = 0;
  while (queue.length || playing.size) {
    let next;
    while (playing.size < config.atOnce && (next = nextUp(queue, [...playing], Date.now())) >= 0) {
      const [item] = queue.splice(next, 1);
      if (item.among !== among) {
        among = item.among;
        const left = queue.filter((game) => game.among === among).length + 1;
        console.log(`${time()}  ${among > (config.start || config.players.length) ? `${config.players[among - 1].name} JOINS, ${left} games to play` : `the first ${among} players, ${left} games to play`}`);
      }
      playing.add(item);
      one(item).finally(() => playing.delete(item));
    }
    await new Promise((resolve) => { setTimeout(resolve, 1000); });
  }
  standings();
}

if (process.argv[3] === 'standings') standings();
else await run();
