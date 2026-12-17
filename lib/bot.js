'use strict';
// Computer opponent. It picks a random legal card (as the project brief allows)
// and, for Wilds, the colour it holds most of. It also sometimes "forgets" to
// say Uno, which gives the human a chance to catch it.

const engine = require('./engine');

function chooseColor(hand, rng) {
  const counts = Object.fromEntries(engine.COLORS.map((c) => [c, 0]));
  for (const c of hand) if (c.color !== 'wild') counts[c.color]++;
  const best = Math.max(...Object.values(counts));
  if (best === 0) return engine.COLORS[Math.floor(rng() * engine.COLORS.length)];
  const top = engine.COLORS.filter((c) => counts[c] === best);
  return top[Math.floor(rng() * top.length)];
}

// Plays one full turn for player `idx` and returns the events it caused.
function takeTurn(state, idx, { rng = Math.random, unoChance = 0.85 } = {}) {
  const events = [];
  const run = (result) => {
    if (!result.ok) throw new Error(`Bot attempted an illegal move: ${result.error}`);
    events.push(...result.events);
    return result;
  };

  let options = engine.playableCards(state, idx);
  if (options.length === 0) {
    run(engine.drawCard(state, idx, rng));
    if (state.over || state.current !== idx) return events; // drew an unplayable card: turn is over
    options = engine.playableCards(state, idx); // drew a playable card: play it
  }

  const card = options[Math.floor(rng() * options.length)];
  const hand = state.players[idx].hand;

  // about to go down to one card: usually remembers to say Uno
  if (hand.length === 2 && rng() < unoChance) run(engine.callUno(state, idx));

  const color = card.color === 'wild' ? chooseColor(hand.filter((c) => c.id !== card.id), rng) : undefined;
  run(engine.playCard(state, idx, card.id, color, rng));
  return events;
}

// Before its move, the bot may catch the human who forgot to say Uno.
function maybeCatch(state, botIdx, { rng = Math.random, catchChance = 0.6 } = {}) {
  const target = state.unoVulnerable;
  if (target === null || target === botIdx || rng() >= catchChance) return [];
  const result = engine.catchUno(state, botIdx, target, rng);
  return result.ok ? result.events : [];
}

module.exports = { takeTurn, maybeCatch, chooseColor };
