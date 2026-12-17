'use strict';
// =====================================================================
// Uno rules engine.
//
// One module, used by BOTH Computer Battle and PvP, so the rules are
// identical in every mode. It has no UI and no network code.
//
// Style:
//  * The game state is a plain JSON object (safe to store or send).
//  * Every action function validates first. If the move is illegal it
//    returns { ok:false, error } and the state is left untouched.
//  * If legal, it changes the state and returns { ok:true, events }.
//    `events` is an ordered list of what happened ("play", "draw",
//    "skip", "reverse", "color", "reshuffle", "uno", "caught", "win"...)
//    which the UI uses to drive animations.
//  * Randomness comes from an injectable `rng` (defaults to Math.random)
//    so tests can be repeatable.
// =====================================================================

const COLORS = ['red', 'yellow', 'green', 'blue'];
const ACTION_VALUES = ['skip', 'reverse', 'draw2'];
const HAND_SIZE = 7;

const ok = (events) => ({ ok: true, events });
const fail = (error) => ({ ok: false, error });

// ---------------------------------------------------------------------
// Deck
// ---------------------------------------------------------------------
// 108 cards: per colour one 0, two each of 1-9, two each of Skip/Reverse/
// Draw Two (25 x 4 = 100), plus 4 Wild and 4 Wild Draw Four.
function createDeck() {
  const cards = [];
  let id = 0;
  const add = (color, value) => cards.push({ id: id++, color, value });
  for (const color of COLORS) {
    add(color, '0');
    for (let n = 1; n <= 9; n++) {
      add(color, String(n));
      add(color, String(n));
    }
    for (const a of ACTION_VALUES) {
      add(color, a);
      add(color, a);
    }
  }
  for (let i = 0; i < 4; i++) {
    add('wild', 'wild');
    add('wild', 'wild4');
  }
  return cards;
}

// Fisher-Yates, in place
function shuffle(arr, rng = Math.random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ---------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------
const topCard = (state) => state.discardPile[state.discardPile.length - 1];

function nextIndex(state, from, steps = 1) {
  const n = state.players.length;
  return (((from + state.direction * steps) % n) + n) % n;
}

// A card is playable if it is Wild, or matches the current colour, or
// matches the top card's number/symbol.
function canPlay(state, card) {
  if (card.color === 'wild') return true;
  return card.color === state.currentColor || card.value === topCard(state).value;
}

// Cards the player may legally play right now.
// After drawing, only the drawn card is eligible.
function playableCards(state, idx) {
  const hand = state.players[idx].hand;
  const eligible = state.drewCardId !== null ? hand.filter((c) => c.id === state.drewCardId) : hand;
  return eligible.filter((c) => canPlay(state, c));
}

function turnError(state, idx) {
  if (state.over) return 'The game is already over.';
  if (!Number.isInteger(idx) || idx < 0 || idx >= state.players.length) return 'Unknown player.';
  if (state.current !== idx) return 'It is not your turn.';
  return null;
}

// Move the turn pointer and announce it
function advance(state, from, steps, events) {
  state.current = nextIndex(state, from, steps);
  state.turnCount++;
  events.push({ type: 'turn', player: state.current });
}

// When the draw pile is empty, everything under the top discard is
// shuffled to become the new draw pile.
function reshuffle(state, rng, events) {
  if (state.discardPile.length <= 1) return;
  const top = state.discardPile.pop();
  const pile = state.discardPile;
  state.discardPile = [top];
  state.drawPile = shuffle(pile, rng);
  events.push({ type: 'reshuffle', count: state.drawPile.length });
}

// Draw up to n cards into a hand, reshuffling if needed.
// If no cards exist anywhere, fewer (or zero) are drawn.
function drawCards(state, idx, n, rng, events) {
  const drawn = [];
  for (let i = 0; i < n; i++) {
    if (state.drawPile.length === 0) reshuffle(state, rng, events);
    if (state.drawPile.length === 0) break;
    drawn.push(state.drawPile.pop());
  }
  const p = state.players[idx];
  p.hand.push(...drawn);
  if (drawn.length) {
    p.saidUno = false; // a player who draws must call Uno again later
    events.push({ type: 'draw', player: idx, count: drawn.length, cards: drawn });
  }
  return drawn;
}

// ---------------------------------------------------------------------
// New game
// ---------------------------------------------------------------------
function newGame({ playerCount = 2, rng = Math.random, firstPlayer = 0 } = {}) {
  if (!Number.isInteger(playerCount) || playerCount < 2 || playerCount > 4) {
    throw new Error('Uno needs 2 to 4 players.');
  }
  const state = {
    players: Array.from({ length: playerCount }, () => ({ hand: [], saidUno: false })),
    drawPile: shuffle(createDeck(), rng),
    discardPile: [],
    direction: 1, // 1 = clockwise (index goes up), -1 = counter-clockwise
    current: firstPlayer,
    currentColor: null,
    drewCardId: null, // set after drawing a playable card: only that card may be played (or kept)
    unoVulnerable: null, // index of a player who can currently be caught not saying Uno
    over: false,
    winner: null,
    endReason: null, // 'empty-hand' | 'stalemate'
    stalled: 0, // consecutive failed draws because no cards exist anywhere
    turnCount: 0,
  };

  // deal 7 each, one card at a time around the table
  for (let r = 0; r < HAND_SIZE; r++) {
    for (const p of state.players) p.hand.push(state.drawPile.pop());
  }
  const events = [{ type: 'deal', handSize: HAND_SIZE }];
  events.push(...flipStartingCard(state, rng));
  return { state, events };
}

// Flip the first discard card and apply its effect (standard Uno start rules):
//   Wild Draw Four -> not allowed as a starter, shuffled back and re-flipped
//   Wild           -> colour is chosen at random
//   Skip           -> first player loses their turn
//   Reverse        -> direction flips (with 2 players it acts as a Skip)
//   Draw Two       -> first player draws two and loses their turn
function flipStartingCard(state, rng = Math.random) {
  const events = [];
  let card;
  for (let guard = 0; guard < 50; guard++) {
    card = state.drawPile.pop();
    if (card.value !== 'wild4') break;
    const pos = Math.floor(rng() * (state.drawPile.length + 1));
    state.drawPile.splice(pos, 0, card);
    card = null;
  }
  state.discardPile.push(card);
  events.push({ type: 'start', card });

  const first = state.current;
  if (card.color === 'wild') {
    state.currentColor = COLORS[Math.floor(rng() * COLORS.length)];
    events.push({ type: 'color', color: state.currentColor, player: null });
  } else {
    state.currentColor = card.color;
  }

  switch (card.value) {
    case 'skip':
      events.push({ type: 'skip', player: first });
      advance(state, first, 1, events);
      break;
    case 'reverse':
      state.direction *= -1;
      events.push({ type: 'reverse', direction: state.direction });
      if (state.players.length === 2) {
        events.push({ type: 'skip', player: first });
        advance(state, first, 1, events);
      }
      break;
    case 'draw2':
      drawCards(state, first, 2, rng, events);
      events.push({ type: 'skip', player: first });
      advance(state, first, 1, events);
      break;
    default:
      break;
  }
  return events;
}

// ---------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------

// Play a card from your hand. `chosenColor` is required for Wild cards.
function playCard(state, idx, cardId, chosenColor, rng = Math.random) {
  const err = turnError(state, idx);
  if (err) return fail(err);

  const player = state.players[idx];
  const pos = player.hand.findIndex((c) => c.id === cardId);
  if (pos < 0) return fail('That card is not in your hand.');
  const card = player.hand[pos];

  if (state.drewCardId !== null && state.drewCardId !== cardId) {
    return fail('After drawing you may only play the card you drew, or keep it.');
  }
  if (!canPlay(state, card)) return fail('That card does not match the top card by colour, number or symbol.');
  if (card.color === 'wild' && !COLORS.includes(chosenColor)) return fail('Choose a colour for your Wild card.');

  // ---- the move is legal: from here on we change state ----
  const events = [];
  state.unoVulnerable = null; // any new action closes the "catch" window for the previous player
  player.hand.splice(pos, 1);
  state.discardPile.push(card);
  state.drewCardId = null;
  state.stalled = 0;
  events.push({ type: 'play', player: idx, card });

  if (card.color === 'wild') {
    state.currentColor = chosenColor;
    events.push({ type: 'color', color: chosenColor, player: idx });
  } else {
    state.currentColor = card.color;
  }

  // first to get rid of all cards wins the round
  if (player.hand.length === 0) {
    state.over = true;
    state.winner = idx;
    state.endReason = 'empty-hand';
    events.push({ type: 'win', player: idx });
    return ok(events);
  }

  // down to one card without having called Uno -> can be caught
  if (player.hand.length === 1 && !player.saidUno) state.unoVulnerable = idx;

  // card effects
  const n = state.players.length;
  let steps = 1;
  switch (card.value) {
    case 'skip':
      events.push({ type: 'skip', player: nextIndex(state, idx, 1) });
      steps = 2;
      break;
    case 'reverse':
      state.direction *= -1;
      events.push({ type: 'reverse', direction: state.direction });
      if (n === 2) {
        // with two players Reverse acts as a Skip: the same player goes again
        events.push({ type: 'skip', player: nextIndex(state, idx, 1) });
        steps = 2;
      }
      break;
    case 'draw2':
    case 'wild4': {
      const victim = nextIndex(state, idx, 1);
      drawCards(state, victim, card.value === 'draw2' ? 2 : 4, rng, events);
      events.push({ type: 'skip', player: victim });
      steps = 2;
      break;
    }
    default:
      break;
  }
  advance(state, idx, steps, events);
  return ok(events);
}

// Draw a card. Only allowed when you have nothing playable.
// If the drawn card matches you may play it (or keep it); if not, your turn ends.
function drawCard(state, idx, rng = Math.random) {
  const err = turnError(state, idx);
  if (err) return fail(err);
  if (state.drewCardId !== null) return fail('You already drew this turn. Play that card or keep it.');
  if (playableCards(state, idx).length > 0) return fail('You have a playable card, so you must play one.');

  const events = [];
  state.unoVulnerable = null;
  const drawn = drawCards(state, idx, 1, rng, events);

  if (drawn.length === 0) {
    // every card is in a hand: nothing to draw, the turn passes
    state.stalled++;
    events.push({ type: 'nodraw', player: idx });
    if (state.stalled >= state.players.length) {
      endStalemate(state, events);
      return ok(events);
    }
    advance(state, idx, 1, events);
    return ok(events);
  }

  state.stalled = 0;
  if (canPlay(state, drawn[0])) {
    state.drewCardId = drawn[0].id; // still your turn: play it or keep it
  } else {
    advance(state, idx, 1, events);
  }
  return ok(events);
}

// After drawing a playable card, choose to keep it instead of playing it.
function passTurn(state, idx) {
  const err = turnError(state, idx);
  if (err) return fail(err);
  if (state.drewCardId === null) return fail('You can only keep a card right after drawing a playable one.');
  const events = [{ type: 'keep', player: idx }];
  state.unoVulnerable = null;
  state.drewCardId = null;
  advance(state, idx, 1, events);
  return ok(events);
}

// Declare "Uno". Allowed with one card left, or on your own turn with
// two cards (declaring as you play down to one).
function callUno(state, idx) {
  if (state.over) return fail('The game is already over.');
  if (!Number.isInteger(idx) || idx < 0 || idx >= state.players.length) return fail('Unknown player.');
  const p = state.players[idx];
  const allowed = p.hand.length === 1 || (p.hand.length === 2 && state.current === idx);
  if (!allowed) return fail('You can only call Uno with one card left, or when about to play down to one.');
  p.saidUno = true;
  if (state.unoVulnerable === idx) state.unoVulnerable = null;
  return ok([{ type: 'uno', player: idx }]);
}

// Catch another player who has one card and did not say Uno.
// The window closes as soon as anyone makes the next play/draw/keep.
function catchUno(state, catcherIdx, targetIdx, rng = Math.random) {
  if (state.over) return fail('The game is already over.');
  const n = state.players.length;
  const valid = (i) => Number.isInteger(i) && i >= 0 && i < n;
  if (!valid(catcherIdx) || !valid(targetIdx)) return fail('Unknown player.');
  if (catcherIdx === targetIdx) return fail('You cannot catch yourself.');
  if (state.unoVulnerable !== targetIdx) return fail('Nobody can be caught right now.');

  const events = [];
  state.unoVulnerable = null;
  events.push({ type: 'caught', player: targetIdx, by: catcherIdx });
  drawCards(state, targetIdx, 2, rng, events);
  return ok(events);
}

// Redraw token (a store item, not a core Uno rule): at the start of your own
// turn, your hand goes back into the draw pile, which is reshuffled, and you
// draw the same number of cards. Your turn carries on afterwards.
function redrawHand(state, idx, rng = Math.random) {
  const err = turnError(state, idx);
  if (err) return fail(err);
  if (state.drewCardId !== null) return fail('You can only redraw before you draw a card.');
  const player = state.players[idx];
  const count = player.hand.length;
  const old = player.hand;
  state.drawPile = shuffle([...state.drawPile, ...old], rng);
  player.hand = [];
  for (let i = 0; i < count; i++) player.hand.push(state.drawPile.pop());
  player.saidUno = false;
  return ok([{ type: 'redraw', player: idx, count, cards: player.hand.slice() }]);
}

// Only reachable if every card is somewhere in a hand and nobody can play.
// Practically impossible in normal play, but it guarantees a game can never hang.
function endStalemate(state, events) {
  const sizes = state.players.map((p) => p.hand.length);
  const min = Math.min(...sizes);
  const best = sizes.reduce((acc, s, i) => (s === min ? [...acc, i] : acc), []);
  state.over = true;
  state.winner = best.length === 1 ? best[0] : null; // a tie has no winner
  state.endReason = 'stalemate';
  events.push({ type: 'stalemate', winner: state.winner });
}

// ---------------------------------------------------------------------
// What a given player is allowed to see
// ---------------------------------------------------------------------
// Opponents' hands are reduced to a card count.
function viewFor(state, idx) {
  const me = state.players[idx];
  const myTurn = !state.over && state.current === idx;
  const playable = myTurn ? playableCards(state, idx).map((c) => c.id) : [];
  const catchable =
    !state.over && state.unoVulnerable !== null && state.unoVulnerable !== idx ? state.unoVulnerable : null;
  return {
    you: idx,
    current: state.current,
    direction: state.direction,
    currentColor: state.currentColor,
    over: state.over,
    winner: state.winner,
    endReason: state.endReason,
    top: topCard(state),
    drawCount: state.drawPile.length,
    discardCount: state.discardPile.length,
    hand: me.hand,
    players: state.players.map((p, i) => ({ index: i, handCount: p.hand.length, saidUno: p.saidUno })),
    playable,
    canDraw: myTurn && state.drewCardId === null && playable.length === 0,
    canKeep: myTurn && state.drewCardId !== null,
    canRedraw: myTurn && state.drewCardId === null,
    drewCardId: myTurn ? state.drewCardId : null,
    canCallUno: !state.over && (me.hand.length === 1 || (me.hand.length === 2 && myTurn)),
    catchable, // index of an opponent you may catch right now, or null
  };
}

// Hide the contents of cards other players drew
function redactEvents(events, viewerIdx) {
  return events.map((e) => {
    if ((e.type === 'draw' || e.type === 'redraw') && e.player !== viewerIdx) {
      const { cards, ...rest } = e; // eslint-disable-line no-unused-vars
      return rest;
    }
    return e;
  });
}

module.exports = {
  COLORS,
  HAND_SIZE,
  createDeck,
  shuffle,
  newGame,
  flipStartingCard,
  canPlay,
  playableCards,
  topCard,
  playCard,
  drawCard,
  passTurn,
  callUno,
  catchUno,
  redrawHand,
  viewFor,
  redactEvents,
};
