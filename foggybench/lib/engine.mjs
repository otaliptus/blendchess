// The benchmark plays on the game's own rules: the same engine, umpire and per-player views the
// browser and the servers use. They are classic scripts that publish themselves on globalThis.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const core = require('../../chess-core.js');
export const protocol = require('../../shared/protocol.js');
export const facade = require('../../shared/engine-facade.js');
export const rl = require('../../shared/room-logic.js');
export const bots = require('../../shared/bots.js');

export const FILES = 'abcdefgh';

export function squareName(pos) {
  return `${FILES[pos.c]}${8 - pos.r}`;
}

export function parseSquare(name) {
  const text = String(name || '').toLowerCase();
  if (!/^[a-h][1-8]$/.test(text)) return null;
  return { r: 8 - Number(text[1]), c: FILES.indexOf(text[0]) };
}

// "e2e4", "e7e8q" (also "e2-e4", "e7e8=Q") -> a move intent, or null.
export function parseMove(text) {
  const match = /^([a-h][1-8])\s*[-x:>]*\s*([a-h][1-8])\s*=?\s*([qrbn])?$/i.exec(String(text || '').trim());
  if (!match) return null;
  return {
    from: parseSquare(match[1]),
    to: parseSquare(match[2]),
    promotion: match[3] ? match[3].toUpperCase() : null,
  };
}

export function moveText(intent) {
  if (!intent || !intent.from || !intent.to) return '';
  return `${squareName(intent.from)}${squareName(intent.to)}${intent.promotion ? intent.promotion.toLowerCase() : ''}`;
}

export const MATERIAL = { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0 };

export function material(board) {
  const total = { w: 0, b: 0 };
  for (const row of board) for (const piece of row) if (piece) total[piece.color] += MATERIAL[piece.type];
  return total;
}
