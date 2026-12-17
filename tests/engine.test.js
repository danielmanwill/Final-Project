'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../lib/engine');
const bot = require('../lib/bot');

// ---------- helpers ----------
function seeded(seed) { // mulberry32: repeatable random numbers
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let nextId = 1000;
const C = (color, value) => ({ id: nextId++, color, value });

// Build a hand-crafted state for rule tests
function mk({ hands, top, color, current = 0, direction = 1, drawPile = [], discard = [] }) {
  return {
    players: hands.map((h) => ({ hand: h, saidUno: false })),
    drawPile,
    discardPile: [...discard, top],
    direction,
    current,
    currentColor: color || top.color,
    drewCardId: null,
    unoVulnerable: null,
    over: false,
    winner: null,
    endReason: null,
    stalled: 0,
    turnCount: 0,
  };
}
const snapshot = (s) => JSON.stringify(s);

function checkInvariants(state) {
  const all = [...state.drawPile, ...state.discardPile, ...state.players.flatMap((p) => p.hand)];
  assert.equal(all.length, 108, 'card count must stay 108');
  assert.equal(new Set(all.map((c) => c.id)).size, 108, 'every card must exist exactly once');
  assert.ok(state.current >= 0 && state.current < state.players.length);
  assert.ok(state.direction === 1 || state.direction === -1);
  assert.ok(state.discardPile.length >= 1);
  assert.ok(E.COLORS.includes(state.currentColor));
  if (state.drewCardId !== null) {
    assert.ok(state.players[state.current].hand.some((c) => c.id === state.drewCardId), 'drawn card must be in the current hand');
  }
  if (state.over && state.endReason === 'empty-hand') assert.equal(state.players[state.winner].hand.length, 0);
}

// ---------- deck & deal ----------
test('deck has the right 108 cards', () => {
  const d = E.createDeck();
  assert.equal(d.length, 108);
  assert.equal(new Set(d.map((c) => c.id)).size, 108);
  for (const color of E.COLORS) {
    const cs = d.filter((c) => c.color === color);
    assert.equal(cs.length, 25);
    assert.equal(cs.filter((c) => c.value === '0').length, 1);
    for (let n = 1; n <= 9; n++) assert.equal(cs.filter((c) => c.value === String(n)).length, 2);
    for (const a of ['skip', 'reverse', 'draw2']) assert.equal(cs.filter((c) => c.value === a).length, 2);
  }
  assert.equal(d.filter((c) => c.value === 'wild').length, 4);
  assert.equal(d.filter((c) => c.value === 'wild4').length, 4);
});

test('deal gives 7 cards each and a legal starting card', () => {
  for (let seed = 1; seed <= 300; seed++) {
    for (const n of [2, 3, 4]) {
      const { state, events } = E.newGame({ playerCount: n, rng: seeded(seed * 10 + n) });
      state.players.forEach((p, i) => {
        // a Draw Two starter makes the first player draw 2 more
        assert.ok(p.hand.length >= 7 && p.hand.length <= 9, `player ${i} hand ${p.hand.length}`);
      });
      assert.notEqual(E.topCard(state).value, 'wild4', 'Wild Draw Four may not start');
      assert.ok(E.COLORS.includes(state.currentColor));
      assert.equal(events[0].type, 'deal');
      checkInvariants(state);
    }
  }
});

test('starting card effects', () => {
  const rng = () => 0;
  const base = (card, n = 2) => {
    const s = mk({ hands: Array.from({ length: n }, () => [C('red', '1')]), top: C('red', '0'), drawPile: [C('blue', '3'), C('blue', '4'), C('blue', '5'), card] });
    s.discardPile = []; // flipStartingCard places the first card itself
    return s;
  };
  let s = base(C('green', 'skip')); E.flipStartingCard(s, rng);
  assert.equal(s.current, 1, 'skip: first player loses turn');
  s = base(C('green', 'draw2')); E.flipStartingCard(s, rng);
  assert.equal(s.players[0].hand.length, 3, 'draw2: first player draws two');
  assert.equal(s.current, 1);
  s = base(C('green', 'reverse')); E.flipStartingCard(s, rng);
  assert.equal(s.current, 1, 'reverse with 2 players acts as skip');
  s = base(C('green', 'reverse'), 3); E.flipStartingCard(s, rng);
  assert.equal(s.direction, -1); assert.equal(s.current, 0, 'reverse with 3: direction flips');
  s = base(C('wild', 'wild')); E.flipStartingCard(s, rng);
  assert.ok(E.COLORS.includes(s.currentColor), 'wild starter gets a colour');
  s = base(C('wild', 'wild4')); E.flipStartingCard(s, rng);
  assert.notEqual(E.topCard(s).value, 'wild4', 'wild4 is put back and re-flipped');
});

// ---------- matching ----------
test('match by colour, number, symbol; reject others', () => {
  const s = mk({ hands: [[C('red', '5'), C('blue', '7'), C('green', 'skip'), C('blue', '5')], [C('red', '1')]], top: C('red', '7') });
  const [redFive, blueSeven, , blueFive] = s.players[0].hand;
  assert.ok(E.canPlay(s, redFive), 'same colour');
  assert.ok(E.canPlay(s, blueSeven), 'same number');
  assert.ok(!E.canPlay(s, blueFive), 'nothing in common');
  const before = snapshot(s);
  const r = E.playCard(s, 0, blueFive.id);
  assert.equal(r.ok, false);
  assert.equal(snapshot(s), before, 'rejected move must not change state');
  const skipTop = mk({ hands: [[C('green', 'skip')], [C('red', '1')]], top: C('red', 'skip') });
  assert.ok(E.canPlay(skipTop, skipTop.players[0].hand[0]), 'same symbol');
});

test('cannot play out of turn or a card you do not hold', () => {
  const s = mk({ hands: [[C('red', '1')], [C('red', '2')]], top: C('red', '0') });
  assert.equal(E.playCard(s, 1, s.players[1].hand[0].id).ok, false);
  assert.equal(E.playCard(s, 0, 99999).ok, false);
});

// ---------- action cards ----------
test('skip: next player loses their turn (3 players)', () => {
  const s = mk({ hands: [[C('red', 'skip'), C('red', '1')], [C('red', '2')], [C('red', '3')]], top: C('red', '0') });
  assert.ok(E.playCard(s, 0, s.players[0].hand[0].id).ok);
  assert.equal(s.current, 2);
});

test('skip with 2 players returns to the same player', () => {
  const s = mk({ hands: [[C('red', 'skip'), C('red', '1')], [C('red', '2')]], top: C('red', '0') });
  E.playCard(s, 0, s.players[0].hand[0].id);
  assert.equal(s.current, 0);
});

test('reverse: flips direction with 3+ players', () => {
  const s = mk({ hands: [[C('red', 'reverse'), C('red', '1')], [C('red', '2')], [C('red', '3')]], top: C('red', '0'), current: 0 });
  E.playCard(s, 0, s.players[0].hand[0].id);
  assert.equal(s.direction, -1);
  assert.equal(s.current, 2, 'goes the other way round');
});

test('reverse with 2 players acts as skip', () => {
  const s = mk({ hands: [[C('red', 'reverse'), C('red', '1')], [C('red', '2')]], top: C('red', '0') });
  const r = E.playCard(s, 0, s.players[0].hand[0].id);
  assert.equal(s.current, 0);
  assert.ok(r.events.some((e) => e.type === 'reverse'));
});

test('draw two: next player draws 2 and loses turn', () => {
  const s = mk({
    hands: [[C('red', 'draw2'), C('red', '1')], [C('blue', '2')], [C('blue', '3')]],
    top: C('red', '0'),
    drawPile: [C('green', '1'), C('green', '2'), C('green', '3')],
  });
  E.playCard(s, 0, s.players[0].hand[0].id);
  assert.equal(s.players[1].hand.length, 3);
  assert.equal(s.current, 2);
});

test('wild: needs a colour, sets the colour, always playable', () => {
  const s = mk({ hands: [[C('wild', 'wild'), C('red', '1')], [C('blue', '2')]], top: C('green', '9') });
  const w = s.players[0].hand[0];
  const before = snapshot(s);
  assert.equal(E.playCard(s, 0, w.id).ok, false, 'colour required');
  assert.equal(E.playCard(s, 0, w.id, 'purple').ok, false, 'colour must be valid');
  assert.equal(snapshot(s), before);
  assert.ok(E.playCard(s, 0, w.id, 'blue').ok);
  assert.equal(s.currentColor, 'blue');
  assert.equal(s.current, 1);
  // after the wild, only blue (or another wild) matches
  assert.ok(E.canPlay(s, C('blue', '4')));
  assert.ok(!E.canPlay(s, C('green', '9')));
});

test('wild draw four: next draws 4, loses turn, colour chosen', () => {
  const s = mk({
    hands: [[C('wild', 'wild4'), C('red', '1')], [C('blue', '2')], [C('blue', '3')]],
    top: C('red', '0'),
    drawPile: Array.from({ length: 6 }, () => C('green', '1')),
  });
  E.playCard(s, 0, s.players[0].hand[0].id, 'yellow');
  assert.equal(s.players[1].hand.length, 5);
  assert.equal(s.current, 2);
  assert.equal(s.currentColor, 'yellow');
});

// ---------- drawing ----------
test('must play when you can: drawing is refused', () => {
  const s = mk({ hands: [[C('red', '5')], [C('blue', '2')]], top: C('red', '0'), drawPile: [C('green', '1')] });
  const before = snapshot(s);
  assert.equal(E.drawCard(s, 0).ok, false);
  assert.equal(snapshot(s), before);
});

test('draw an unplayable card: turn ends automatically', () => {
  const s = mk({ hands: [[C('blue', '5')], [C('blue', '2')]], top: C('red', '0'), drawPile: [C('green', '1')] });
  assert.ok(E.drawCard(s, 0).ok);
  assert.equal(s.players[0].hand.length, 2);
  assert.equal(s.current, 1);
});

test('draw a playable card: may play it, nothing else', () => {
  const drawn = C('red', '9');
  const s = mk({ hands: [[C('blue', '5')], [C('blue', '2')]], top: C('red', '0'), drawPile: [drawn] });
  E.drawCard(s, 0);
  assert.equal(s.current, 0, 'still your turn');
  assert.equal(s.drewCardId, drawn.id);
  assert.equal(E.drawCard(s, 0).ok, false, 'cannot draw twice');
  assert.equal(E.playCard(s, 0, s.players[0].hand[0].id).ok, false, 'cannot play a different card');
  assert.ok(E.playCard(s, 0, drawn.id).ok);
  assert.equal(s.current, 1);
});

test('draw a playable card: may keep it', () => {
  const drawn = C('red', '9');
  const s = mk({ hands: [[C('blue', '5')], [C('blue', '2')]], top: C('red', '0'), drawPile: [drawn] });
  assert.equal(E.passTurn(s, 0).ok, false, 'cannot keep without drawing');
  E.drawCard(s, 0);
  assert.ok(E.passTurn(s, 0).ok);
  assert.equal(s.current, 1);
  assert.equal(s.players[0].hand.length, 2);
  assert.equal(s.drewCardId, null);
});

// ---------- Uno ----------
test('going to one card without Uno can be caught: +2 cards', () => {
  const s = mk({ hands: [[C('red', '1'), C('red', '2')], [C('blue', '3')]], top: C('red', '0'), drawPile: [C('green', '1'), C('green', '2')] });
  E.playCard(s, 0, s.players[0].hand[0].id);
  assert.equal(s.unoVulnerable, 0);
  assert.equal(E.catchUno(s, 0, 0).ok, false, 'cannot catch yourself');
  assert.ok(E.catchUno(s, 1, 0).ok);
  assert.equal(s.players[0].hand.length, 3);
  assert.equal(s.unoVulnerable, null);
  assert.equal(E.catchUno(s, 1, 0).ok, false, 'only once');
});

test('calling Uno before playing protects you', () => {
  const s = mk({ hands: [[C('red', '1'), C('red', '2')], [C('blue', '3')]], top: C('red', '0') });
  assert.ok(E.callUno(s, 0).ok);
  E.playCard(s, 0, s.players[0].hand[0].id);
  assert.equal(s.unoVulnerable, null);
  assert.equal(E.catchUno(s, 1, 0).ok, false);
});

test('calling Uno right after (before being caught) also protects you', () => {
  const s = mk({ hands: [[C('red', '1'), C('red', '2')], [C('blue', '3')]], top: C('red', '0') });
  E.playCard(s, 0, s.players[0].hand[0].id);
  assert.ok(E.callUno(s, 0).ok);
  assert.equal(E.catchUno(s, 1, 0).ok, false);
});

test('catch window closes when the next player acts', () => {
  const s = mk({ hands: [[C('red', '1'), C('red', '2')], [C('red', '3'), C('red', '4'), C('red', '5')]], top: C('red', '0') });
  E.playCard(s, 0, s.players[0].hand[0].id);
  assert.equal(s.unoVulnerable, 0);
  E.playCard(s, 1, s.players[1].hand[0].id);
  assert.equal(s.unoVulnerable, null);
  assert.equal(E.catchUno(s, 1, 0).ok, false, 'too late');
});

test('Uno cannot be called with a big hand; drawing resets a call', () => {
  const s = mk({ hands: [[C('red', '1'), C('red', '2'), C('red', '3')], [C('blue', '3')]], top: C('red', '0') });
  assert.equal(E.callUno(s, 0).ok, false);
  const s2 = mk({ hands: [[C('blue', '1'), C('blue', '2')], [C('blue', '3')]], top: C('red', '0'), drawPile: [C('green', '4')] });
  assert.ok(E.callUno(s2, 0).ok);
  E.drawCard(s2, 0); // had no play, drew
  assert.equal(s2.players[0].saidUno, false);
});

// ---------- draw pile reshuffle ----------
test('empty draw pile: discard (except top) is reshuffled', () => {
  const discard = [C('red', '1'), C('red', '2'), C('red', '3'), C('red', '4')];
  const s = mk({ hands: [[C('blue', '5')], [C('blue', '2')]], top: C('red', '0'), discard, drawPile: [] });
  const top = E.topCard(s);
  const r = E.drawCard(s, 0, seeded(5));
  assert.ok(r.ok);
  assert.ok(r.events.some((e) => e.type === 'reshuffle'));
  assert.equal(E.topCard(s), top, 'top card stays put');
  assert.equal(s.discardPile.length, 1);
  assert.equal(s.drawPile.length, 3, '4 reshuffled, 1 drawn');
  assert.equal(s.players[0].hand.length, 2);
});

test('stalemate ends the game instead of hanging', () => {
  const s = mk({ hands: [[C('blue', '5')], [C('blue', '2'), C('blue', '3')]], top: C('red', '0'), drawPile: [] });
  E.drawCard(s, 0);
  assert.equal(s.over, false);
  E.drawCard(s, 1);
  assert.equal(s.over, true);
  assert.equal(s.endReason, 'stalemate');
  assert.equal(s.winner, 0, 'fewest cards');
});

// ---------- winning ----------
test('emptying your hand wins and stops the game', () => {
  const s = mk({ hands: [[C('red', '1')], [C('blue', '2')]], top: C('red', '0') });
  const r = E.playCard(s, 0, s.players[0].hand[0].id);
  assert.ok(r.events.some((e) => e.type === 'win'));
  assert.equal(s.over, true);
  assert.equal(s.winner, 0);
  assert.equal(E.drawCard(s, 1).ok, false);
  assert.equal(E.playCard(s, 1, s.players[1].hand[0].id).ok, false);
});

// ---------- visibility ----------
test('views hide the opponent hand and redact their draws', () => {
  const { state } = E.newGame({ rng: seeded(3) });
  const v = E.viewFor(state, 0);
  assert.equal(v.hand.length, state.players[0].hand.length);
  assert.equal(v.players[1].handCount, state.players[1].hand.length);
  assert.equal(v.players[1].hand, undefined);
  const ev = [{ type: 'draw', player: 1, count: 2, cards: [C('red', '1'), C('red', '2')] }];
  assert.equal(E.redactEvents(ev, 0)[0].cards, undefined);
  assert.ok(E.redactEvents(ev, 1)[0].cards);
});


// ---------- redraw token ----------
test('redraw: same number of cards, 108 total, turn continues', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const { state } = E.newGame({ playerCount: 2, rng: seeded(seed) });
    const cur = state.current;
    const n = state.players[cur].hand.length;
    const r = E.redrawHand(state, cur, seeded(seed + 1));
    assert.ok(r.ok);
    assert.equal(state.players[cur].hand.length, n);
    assert.equal(state.current, cur, 'still your turn');
    assert.equal(r.events[0].cards.length, n);
    checkInvariants(state);
  }
});

test('redraw: only on your own turn, before drawing, while the game runs', () => {
  const s = mk({ hands: [[C('blue', '5')], [C('blue', '2')]], top: C('red', '0'), drawPile: [C('red', '9'), C('green', '1')] });
  const before = snapshot(s);
  assert.equal(E.redrawHand(s, 1).ok, false, 'not your turn');
  assert.equal(snapshot(s), before);
  E.drawCard(s, 0); // draws a playable red 9
  assert.equal(E.redrawHand(s, 0).ok, false, 'not after drawing');
  const done = mk({ hands: [[C('red', '1')], [C('blue', '2')]], top: C('red', '0') });
  E.playCard(done, 0, done.players[0].hand[0].id);
  assert.equal(E.redrawHand(done, 0).ok, false, 'not after the game ended');
});

test('redraw: opponent sees a count, not the cards', () => {
  const { state } = E.newGame({ rng: seeded(9) });
  const r = E.redrawHand(state, state.current);
  assert.equal(E.redactEvents(r.events, 1 - state.current)[0].cards, undefined);
  assert.ok(E.redactEvents(r.events, state.current)[0].cards);
});

// ---------- simulations ----------
test('bot vs bot: thousands of full games obey every rule and finish', () => {
  const stats = { games: 0, reshuffles: 0, caught: 0, reverses: 0, skips: 0, draw2: 0, wild4: 0, turns: 0, longest: 0 };
  const plan = [[2, 3000], [3, 600], [4, 600]];
  for (const [n, count] of plan) {
    for (let g = 0; g < count; g++) {
      const rng = seeded(n * 100000 + g);
      const { state } = E.newGame({ playerCount: n, rng });
      checkInvariants(state);
      let turns = 0;
      while (!state.over) {
        if (++turns > 3000) assert.fail(`game ${n}p #${g} did not finish`);
        const cur = state.current;
        // every other bot may catch a player who forgot Uno
        for (let i = 0; i < n; i++) {
          if (i === cur) continue;
          const ev = bot.maybeCatch(state, i, { rng });
          if (ev.some((e) => e.type === 'caught')) stats.caught++;
          checkInvariants(state);
        }
        const events = bot.takeTurn(state, cur, { rng, unoChance: 0.7 });
        checkInvariants(state);
        for (const e of events) {
          if (e.type === 'reshuffle') stats.reshuffles++;
          if (e.type === 'reverse') stats.reverses++;
          if (e.type === 'skip') stats.skips++;
          if (e.type === 'play' && e.card.value === 'draw2') stats.draw2++;
          if (e.type === 'play' && e.card.value === 'wild4') stats.wild4++;
        }
      }
      assert.ok(state.winner !== null || state.endReason === 'stalemate');
      stats.games++; stats.turns += turns; stats.longest = Math.max(stats.longest, turns);
    }
  }
  console.log('simulation stats:', JSON.stringify(stats));
  assert.ok(stats.reshuffles > 0, 'reshuffle path was exercised');
  assert.ok(stats.caught > 0, 'catch path was exercised');
});

test('chaos: random (often illegal) actions never corrupt the game', () => {
  const stats = { steps: 0, accepted: 0, rejected: 0, finished: 0 };
  for (let g = 0; g < 1500; g++) {
    const rng = seeded(777000 + g);
    const n = 2 + (g % 3);
    const { state } = E.newGame({ playerCount: n, rng });
    for (let step = 0; step < 1500 && !state.over; step++) {
      const idx = rng() < 0.75 ? state.current : Math.floor(rng() * n);
      const hand = state.players[idx].hand;
      const roll = rng();
      const before = snapshot(state);
      let r;
      if (roll < 0.5) {
        const playable = E.playableCards(state, idx);
        const pool = playable.length && rng() < 0.7 ? playable : hand;
        const card = pool[Math.floor(rng() * pool.length)];
        const colors = [...E.COLORS, undefined, 'purple'];
        r = E.playCard(state, idx, card ? card.id : -1, colors[Math.floor(rng() * colors.length)], rng);
      } else if (roll < 0.75) r = E.drawCard(state, idx, rng);
      else if (roll < 0.82) r = E.passTurn(state, idx);
      else if (roll < 0.92) r = E.callUno(state, idx);
      else r = E.catchUno(state, idx, Math.floor(rng() * n), rng);

      stats.steps++;
      if (r.ok) stats.accepted++;
      else { stats.rejected++; assert.equal(snapshot(state), before, 'rejected action changed the state'); }
      checkInvariants(state);
    }
    if (state.over) stats.finished++;
  }
  console.log('chaos stats:', JSON.stringify(stats));
  assert.ok(stats.rejected > 0 && stats.accepted > 0);
});
