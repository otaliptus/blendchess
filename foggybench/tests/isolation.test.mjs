// Nothing a model wrote or learned in one game may reach its next game.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { playGame } from '../lib/match.mjs';
import { makeAgent } from '../lib/agents.mjs';

// A stand-in for a model: writes down the message it was sent, leaves itself a note, and plays the
// first move of the list it was given.
const PROGRAM = `
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  require('fs').appendFileSync(process.env.FOGGY_TEST_LOG, JSON.stringify(input) + '\\n');
  const list = input.slice(input.indexOf('Moves you may attempt'));
  const found = /^(?:pawn|knight|bishop|rook|queen|king) ([a-h][1-8]): ([a-h][1-8])/m.exec(list);
  console.log('NOTES: SECRET-PLAN-' + process.env.FOGGY_TEST_GAME + '\\nMOVE: ' + (found ? found[1] + found[2] : 'resign'));
});`;

test('a new game starts from nothing: the notes of an earlier game do not reach it', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'foggy-isolation-'));
  const specs = ['one', 'two'].map((name) => ({ name, provider: 'command', command: [process.execPath, '-e', PROGRAM] }));
  const limits = { maxPlies: 6, maxIllegalPerTurn: 5 };
  const messages = {};
  for (const game of ['first', 'second']) {
    process.env.FOGGY_TEST_LOG = path.join(dir, `${game}.jsonl`);
    process.env.FOGGY_TEST_GAME = game;
    // The runner makes new seats for every game, from the same player settings.
    const [white, black] = specs.map((spec) => makeAgent(spec, { seed: game, limits }));
    const played = await playGame({ id: game, mode: 'easy', seed: game, white, black, limits });
    assert.equal(played.error, null);
    messages[game] = readFileSync(process.env.FOGGY_TEST_LOG, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  }
  delete process.env.FOGGY_TEST_LOG;
  delete process.env.FOGGY_TEST_GAME;

  // Inside a game the notes are handed on: from each seat's second turn on they are in the message.
  assert.ok(messages.first.length >= 6);
  assert.ok(!messages.first[0].includes('Your notes from your last turn'));
  assert.ok(messages.first.slice(2).every((text) => text.includes('Your notes from your last turn: SECRET-PLAN-first')));

  // The second game: its first messages carry no notes at all, and no message carries the first game's.
  assert.ok(!messages.second[0].includes('Your notes from your last turn'));
  assert.ok(!messages.second[1].includes('Your notes from your last turn'));
  assert.ok(messages.second.every((text) => !text.includes('SECRET-PLAN-first')));
  assert.ok(messages.second.slice(2).every((text) => text.includes('Your notes from your last turn: SECRET-PLAN-second')));
  // And the record starts over.
  assert.ok(messages.second[0].includes('The game is about to start. Nothing has happened yet.'));
});
