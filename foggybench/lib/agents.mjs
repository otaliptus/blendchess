// Players the benchmark can seat: the built-in bots, and language models behind a provider.

import { bots } from './engine.mjs';
import { buildPrompt, readReply, NOTES_LIMIT } from './prompt.mjs';
import { callModel } from './providers.mjs';

export { REFERENCE_NAMES } from './constants.mjs';

export function botAgent(spec, { seed, limits }) {
  // A bot plans with a number of tries in mind; with no limit in the run it keeps its own.
  const bot = bots.createBot(spec.bot, { seed, ...(limits.maxIllegalPerTurn ? { maxTries: limits.maxIllegalPerTurn } : {}), ...(spec.options || {}) });
  return {
    name: spec.name,
    observe: (view) => bot.observe(view),
    act: async ({ view }) => ({ intent: bot.choose(view) }),
    describe: () => ({ name: spec.name, kind: 'bot', bot: spec.bot }),
  };
}

// A model has no memory between calls: every call is a new conversation that carries the whole
// game as its seat saw it, and the notes the model left itself last time. The notes live in this
// object, which is made for one seat of one game, so nothing a model wrote or learned in one game
// can reach its next game.
export function modelAgent(spec, { seed, onLimit = null, onResume = null }) {
  let notes = '';
  // What a route may keep for this seat while the game lasts (an open conversation, for the
  // routes that have one). Closed when the game is over.
  const session = {};
  return {
    name: spec.name,
    close() {
      if (session.close) session.close();
    },
    // A game that is carried on from its record: the notes the seat had left itself.
    recall(text) {
      notes = String(text || '').slice(0, NOTES_LIMIT);
    },
    async act(turn) {
      const prompt = buildPrompt({ ...turn, notes, hints: spec.hints !== false, useNotes: spec.notes !== false });
      const answer = await callModel(spec, prompt, {
        seed, session, onLimit, onResume,
        answerSeconds: (turn.limits && turn.limits.answerSeconds) || 0,
      });
      // An answer given with the help of a tool is not read at all.
      if (answer.violation) return { move: '', notes: '', text: answer.text, usage: answer.usage, violation: answer.violation };
      const reply = readReply(answer.text);
      if (reply.notes) notes = reply.notes.slice(0, NOTES_LIMIT);
      // "cutOff": the answer hit the output limit. If it has no move in it, the player is told why.
      // "late": no answer inside the game's time limit.
      return { ...reply, text: answer.text, usage: answer.usage, cutOff: answer.note === 'max_tokens', late: answer.note === 'timeout', declined: answer.note === 'refusal' };
    },
    describe: () => ({
      name: spec.name,
      kind: 'model',
      provider: spec.provider,
      model: spec.model || '',
      effort: spec.effort || '',
      hints: spec.hints !== false,
      notes: spec.notes !== false,
    }),
  };
}

export function makeAgent(spec, context) {
  if (spec.bot) return botAgent(spec, context);
  return modelAgent(spec, context);
}
