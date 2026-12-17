'use strict';
// Computer Battle, run on the server so results cannot be faked.
// One game per account at a time. The human is player 0, the computer is player 1.

const engine = require('./engine');
const bot = require('./bot');
const storage = require('./storage');
const { WIN_REWARD } = require('./catalog');

const HUMAN = 0;
const BOT = 1;
const games = new Map(); // lowercase username -> { state, settling }
const keyOf = (u) => String(u).toLowerCase();
const NO_GAME = { error: 'No game in progress.', status: 404 };

// What the browser gets back: its own view, what just happened, and the result if the game ended
function reply(g, events, result = null) {
  return { view: engine.viewFor(g.state, HUMAN), events: engine.redactEvents(events, HUMAN), result };
}

// When a game ends, record it exactly once (win count, coins, losses)
async function settle(username, g) {
  if (!g.state.over || g.settling) return null;
  g.settling = true;
  try {
    const won = g.state.winner === HUMAN;
    const lost = g.state.winner === BOT;
    const acct = await storage.updateAccount(username, (a) => {
      if (won) {
        a.wins++;
        a.cpuWins++;
        a.currency += WIN_REWARD;
      } else if (lost) {
        a.losses++;
      }
    });
    games.delete(keyOf(username));
    return { won, lost, coins: won ? WIN_REWARD : 0, currency: acct.currency, reason: g.state.endReason };
  } catch (err) {
    g.settling = false; // storage failed: stay recoverable
    throw err;
  }
}

// Start a game, or resume the one already running (so there can never be two)
async function start(username) {
  const k = keyOf(username);
  const existing = games.get(k);
  if (existing) {
    const result = await settle(username, existing); // only does anything if it had already ended
    return { ...reply(existing, [], result), resumed: true };
  }
  const { state, events } = engine.newGame({ playerCount: 2, firstPlayer: Math.random() < 0.5 ? HUMAN : BOT });
  const g = { state, settling: false };
  games.set(k, g);
  return { ...reply(g, events), resumed: false };
}

async function humanAction(username, { action, cardId, color } = {}) {
  const g = games.get(keyOf(username));
  if (!g) return NO_GAME;
  const s = g.state;
  let r;
  switch (action) {
    case 'play': r = engine.playCard(s, HUMAN, Number(cardId), color); break;
    case 'draw': r = engine.drawCard(s, HUMAN); break;
    case 'keep': r = engine.passTurn(s, HUMAN); break;
    case 'uno': r = engine.callUno(s, HUMAN); break;
    case 'catch': r = engine.catchUno(s, HUMAN, BOT); break;
    default: return { error: 'Unknown action.' };
  }
  if (!r.ok) return { error: r.error };
  const result = await settle(username, g);
  return reply(g, r.events, result);
}

// The computer takes its turn (the browser asks for this after a short pause,
// which leaves you a moment to press Uno)
async function botTurn(username) {
  const g = games.get(keyOf(username));
  if (!g) return NO_GAME;
  const s = g.state;
  if (s.over || s.current !== BOT) return { error: "It is not the computer's turn." };
  const events = [...bot.maybeCatch(s, BOT, { catchChance: 0.6 }), ...bot.takeTurn(s, BOT, { unoChance: 0.85 })];
  const result = await settle(username, g);
  return reply(g, events, result);
}

// Leaving a running game counts as a loss
async function forfeit(username) {
  const k = keyOf(username);
  const g = games.get(k);
  if (!g || g.settling) return { ok: true, forfeited: false };
  if (g.state.over) {
    await settle(username, g);
    return { ok: true, forfeited: false };
  }
  g.settling = true;
  try {
    await storage.updateAccount(username, (a) => { a.losses++; });
    games.delete(k);
  } catch (err) {
    g.settling = false;
    throw err;
  }
  return { ok: true, forfeited: true };
}

// Gameplay items bought in the store. The item is only used up once we know it can be used.
class NoItem extends Error {}

async function useItem(username, which) {
  const g = games.get(keyOf(username));
  if (!g) return NO_GAME;
  const s = g.state;
  if (which !== 'peek' && which !== 'redraw') return { error: 'Unknown item.' };
  if (s.over) return { error: 'The game is over.' };
  if (which === 'redraw' && (s.current !== HUMAN || s.drewCardId !== null)) {
    return { error: 'You can only use a redraw token at the start of your turn, before drawing.' };
  }

  let items;
  try {
    const acct = await storage.updateAccount(username, (a) => {
      if ((a.inventory.items[which] || 0) < 1) throw new NoItem();
      a.inventory.items[which]--;
    });
    items = acct.inventory.items;
  } catch (err) {
    if (err instanceof NoItem) return { error: `You have no ${which === 'peek' ? 'Peek' : 'Redraw'} items. Buy some in the store.` };
    throw err;
  }

  if (which === 'peek') return { items, peek: s.players[BOT].hand.slice() };

  const r = engine.redrawHand(s, HUMAN);
  if (!r.ok) {
    // the game moved on while we were saving: give the token back
    const acct = await storage.updateAccount(username, (a) => { a.inventory.items.redraw++; });
    return { error: r.error, items: acct.inventory.items };
  }
  return { ...reply(g, r.events), items };
}

const hasActive = (username) => games.has(keyOf(username));

module.exports = { start, humanAction, botTurn, forfeit, useItem, hasActive };
