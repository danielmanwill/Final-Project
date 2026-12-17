'use strict';
// Live battles (PvP) over WebSockets.
//
// The SERVER runs every game with the same engine as Computer Battle; players
// only send their moves and receive their own view of the game. Rules:
//
//  * Join queue: the first two waiting players are paired.
//  * Leaving on purpose (Main menu / Logout)  -> forfeit: leaver loses, opponent wins.
//  * Losing the connection (wifi off, tab closed, crash) is NOT a forfeit:
//      the game pauses, the other player is told, and the player has GRACE_MS
//      to come back. If they do, play resumes. If not, the game is cancelled
//      and NEITHER player gets a win or a loss.
//  * Leaving on purpose while the game is paused is also a cancel, not a loss,
//    because the game was already disrupted.

const { WebSocketServer } = require('ws');
const engine = require('./engine');
const storage = require('./storage');
const { getSession } = require('./auth');
const { WIN_REWARD, avatarGlyph } = require('./catalog');
const computerGame = require('./computerGame');

const GRACE_MS = Number(process.env.UNO_GRACE_MS) || 25000; // time to reconnect
const HB_TIMEOUT_MS = Number(process.env.UNO_HB_TIMEOUT_MS) || 8000; // silence that counts as "disconnected"

const keyOf = (u) => String(u).toLowerCase();
const conns = new Map(); // key -> { ws, username, lastSeen }
const queue = []; // keys waiting for a match
const byUser = new Map(); // key -> game (one running game per account)
const notices = new Map(); // key -> messages to deliver when a disconnected player comes back
let nextGameId = 1;

// ---------------------------------------------------------------- sending
function send(key, msg) {
  const c = conns.get(key);
  if (!c || c.ws.readyState !== 1) return false;
  c.ws.send(JSON.stringify(msg));
  return true;
}

// deliver now if they are connected, otherwise keep it for when they return
function sendOrKeep(key, msg) {
  if (send(key, msg)) return;
  if (!notices.has(key)) notices.set(key, []);
  notices.get(key).push(msg);
}

const otherKey = (game, key) => game.players.find((p) => p.key !== key).key;
const seatOf = (game, key) => game.players.findIndex((p) => p.key === key);

function startMsg(game, idx, extra = {}) {
  const opp = game.players[1 - idx];
  return {
    type: 'start',
    you: idx,
    view: engine.viewFor(game.state, idx),
    events: [],
    opponent: { username: opp.username, avatarGlyph: opp.glyph },
    paused: game.paused,
    msLeft: game.paused ? Math.max(0, game.deadline - Date.now()) : 0,
    resumed: false,
    ...extra,
  };
}

// send each player their own view (and only the events they are allowed to see)
function broadcast(game, events, results = [null, null]) {
  game.players.forEach((p, i) => {
    send(p.key, { type: 'update', view: engine.viewFor(game.state, i), events: engine.redactEvents(events, i), result: results[i] });
  });
}

// ---------------------------------------------------------------- results
async function record(username, outcome) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await storage.updateAccount(username, (a) => {
        if (outcome === 'win') {
          a.wins++;
          a.pvpWins++;
          a.currency += WIN_REWARD;
        } else {
          a.losses++;
        }
      });
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function endGame(game) {
  game.finished = true;
  clearTimeout(game.timer);
  game.timer = null;
  game.players.forEach((p) => { if (byUser.get(p.key) === game) byUser.delete(p.key); });
}

// A game that really finished (someone emptied their hand, or someone forfeited)
async function finish(game, { winnerIdx, forfeit = false, events = null }) {
  if (game.finished) return;
  endGame(game); // from here on, nothing else can touch this game, so it is recorded exactly once

  const results = [null, null];
  if (winnerIdx === null) {
    results.fill(null);
    game.players.forEach((_, i) => {
      results[i] = { won: false, lost: false, coins: 0, message: 'Nobody could move, so this is a draw. No win or loss was recorded.' };
    });
  } else {
    const loserIdx = 1 - winnerIdx;
    const winner = game.players[winnerIdx];
    const loser = game.players[loserIdx];
    const [winAcct] = await Promise.all([record(winner.username, 'win'), record(loser.username, 'loss')]);
    results[winnerIdx] = {
      won: true, lost: false, coins: WIN_REWARD, currency: winAcct.currency,
      message: forfeit ? `${loser.username} left the game. You win!` : 'You win!',
    };
    results[loserIdx] = {
      won: false, lost: true, coins: 0,
      message: forfeit ? 'You left the game, so it counts as a loss.' : `${winner.username} wins this round.`,
    };
  }

  if (events) {
    // the final move: show it, with the result, to both players
    game.players.forEach((p, i) => {
      const msg = { type: 'update', view: engine.viewFor(game.state, i), events: engine.redactEvents(events, i), result: results[i] };
      sendOrKeep(p.key, msg);
    });
  } else {
    game.players.forEach((p, i) => sendOrKeep(p.key, { type: 'over', result: results[i] }));
  }
}

// A disrupted game: nobody wins, nobody loses
function voidGame(game, reason, leaverKey = null) {
  if (game.finished) return;
  endGame(game);
  game.players.forEach((p) => {
    let message = 'The game was cancelled because a player lost connection. No win or loss was recorded.';
    if (reason === 'left') {
      message = p.key === leaverKey
        ? 'You left a game that was already interrupted by a lost connection. No win or loss was recorded.'
        : 'Your opponent left a game that was interrupted by a lost connection. No win or loss was recorded.';
    }
    sendOrKeep(p.key, { type: 'over', result: { void: true, won: false, lost: false, coins: 0, message } });
  });
}

const forfeitGame = (game, leaverKey) => finish(game, { winnerIdx: 1 - seatOf(game, leaverKey), forfeit: true });

// ---------------------------------------------------------------- matchmaking
const removeFromQueue = (key) => {
  const i = queue.indexOf(key);
  if (i >= 0) queue.splice(i, 1);
};

async function startGame(a, b) {
  const [accA, accB] = await Promise.all([storage.getAccount(conns.get(a).username), storage.getAccount(conns.get(b).username)]);
  // someone may have dropped while we were reading their account
  const okA = conns.has(a) && !byUser.has(a);
  const okB = conns.has(b) && !byUser.has(b);
  if (!okA || !okB) {
    if (okA) { queue.unshift(a); send(a, { type: 'queued' }); }
    if (okB) { queue.unshift(b); send(b, { type: 'queued' }); }
    return;
  }

  const order = Math.random() < 0.5 ? [a, b] : [b, a];
  const accounts = { [a]: accA, [b]: accB };
  const { state, events } = engine.newGame({ playerCount: 2, firstPlayer: Math.floor(Math.random() * 2) });
  const game = {
    id: nextGameId++,
    state,
    players: order.map((k) => ({ key: k, username: conns.get(k).username, glyph: avatarGlyph(accounts[k]) })),
    paused: false,
    disconnected: new Set(),
    deadline: 0,
    timer: null,
    finished: false,
  };
  order.forEach((k) => { byUser.set(k, game); notices.delete(k); });
  game.players.forEach((p, i) => {
    send(p.key, startMsg(game, i, { events: engine.redactEvents(events, i) }));
  });
}

async function tryMatch() {
  while (queue.length >= 2) {
    const a = queue.shift();
    const b = queue.shift();
    if (!conns.has(a)) { if (conns.has(b)) queue.unshift(b); continue; }
    if (!conns.has(b)) { queue.unshift(a); continue; }
    await startGame(a, b);
  }
}

// ---------------------------------------------------------------- connections
function onAuth(key, username, ws) {
  const old = conns.get(key);
  conns.set(key, { ws, username, lastSeen: Date.now() });
  if (old && old.ws !== ws) { // same account opened elsewhere: the newest connection wins
    try { old.ws.send(JSON.stringify({ type: 'replaced' })); old.ws.close(); } catch { /* already gone */ }
  }

  const pending = notices.get(key);
  if (pending) {
    notices.delete(key);
    pending.forEach((m) => send(key, m));
  }

  const game = byUser.get(key);
  if (game) return reconnect(game, key);
  send(key, { type: 'authed', state: queue.includes(key) ? 'queued' : 'idle' });
}

// A player who lost connection is back
function reconnect(game, key) {
  game.disconnected.delete(key);
  const idx = seatOf(game, key);
  const stillOut = game.disconnected.size > 0;
  if (!stillOut) {
    clearTimeout(game.timer);
    game.timer = null;
    game.paused = false;
  }
  send(key, startMsg(game, idx, { resumed: true }));
  const opp = otherKey(game, key);
  if (!stillOut) {
    send(opp, { type: 'opponent', status: 'reconnected' });
  } else {
    send(key, { type: 'opponent', status: 'disconnected', msLeft: Math.max(0, game.deadline - Date.now()) });
  }
}

// The socket closed or went silent: that is a disconnect, never a forfeit
function onClose(key, ws) {
  const c = conns.get(key);
  if (!c || c.ws !== ws) return; // an older, replaced connection
  conns.delete(key);
  removeFromQueue(key);

  const game = byUser.get(key);
  if (!game || game.finished) return;
  game.disconnected.add(key);
  if (!game.paused) {
    game.paused = true;
    game.deadline = Date.now() + GRACE_MS;
    game.timer = setTimeout(() => voidGame(game, 'connection'), GRACE_MS);
  }
  send(otherKey(game, key), { type: 'opponent', status: 'disconnected', msLeft: Math.max(0, game.deadline - Date.now()) });
}

// ---------------------------------------------------------------- messages from players
async function handle(key, username, msg) {
  switch (msg.type) {
    case 'hb':
      send(key, { type: 'hb' });
      break;

    case 'queue': {
      if (computerGame.hasActive(username)) {
        send(key, { type: 'error', error: 'You have a Computer Battle in progress. Finish it (or leave it, which forfeits) before starting a Live battle.' });
        break;
      }
      const game = byUser.get(key);
      if (game) { send(key, startMsg(game, seatOf(game, key), { resumed: true })); break; }
      if (!queue.includes(key)) queue.push(key);
      send(key, { type: 'queued' });
      await tryMatch();
      break;
    }

    case 'unqueue':
      removeFromQueue(key);
      send(key, { type: 'idle' });
      break;

    case 'action': {
      const game = byUser.get(key);
      if (!game) { send(key, { type: 'error', error: 'No game in progress.' }); break; }
      if (game.paused) { send(key, { type: 'error', error: 'The game is paused while a player is disconnected.' }); break; }
      const idx = seatOf(game, key);
      const s = game.state;
      let r;
      switch (msg.action) {
        case 'play': r = engine.playCard(s, idx, Number(msg.cardId), msg.color); break;
        case 'draw': r = engine.drawCard(s, idx); break;
        case 'keep': r = engine.passTurn(s, idx); break;
        case 'uno': r = engine.callUno(s, idx); break;
        case 'catch': r = engine.catchUno(s, idx, 1 - idx); break;
        default: r = { ok: false, error: 'Unknown action.' };
      }
      if (!r.ok) { send(key, { type: 'error', error: r.error }); break; }
      if (s.over) await finish(game, { winnerIdx: s.winner, events: r.events });
      else broadcast(game, r.events);
      break;
    }

    case 'leave': { // on purpose: Main menu or Logout
      const game = byUser.get(key);
      if (!game) { send(key, { type: 'idle' }); break; }
      if (game.paused) voidGame(game, 'left', key);
      else await forfeitGame(game, key);
      break;
    }

    default:
      break;
  }
}

function attach(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });

  wss.on('connection', (ws) => {
    let key = null;
    const authTimer = setTimeout(() => { if (!key) ws.close(); }, 5000);

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (!key) { // the first message must log in with the session token
        if (msg.type !== 'auth') return;
        const session = getSession(msg.token);
        if (!session) {
          ws.send(JSON.stringify({ type: 'error', fatal: true, error: 'Not logged in.' }));
          ws.close();
          return;
        }
        key = keyOf(session.username);
        clearTimeout(authTimer);
        onAuth(key, session.username, ws);
        return;
      }

      const c = conns.get(key);
      if (!c || c.ws !== ws) return;
      c.lastSeen = Date.now();
      handle(key, c.username, msg).catch((err) => {
        console.error('pvp error:', err);
        send(key, { type: 'error', error: 'Server error. Please try again.' });
      });
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (key) onClose(key, ws);
    });
    ws.on('error', () => {});
  });

  // silent sockets (wifi switched off, laptop lid closed...) are treated as disconnected
  setInterval(() => {
    const now = Date.now();
    for (const c of conns.values()) if (now - c.lastSeen > HB_TIMEOUT_MS) c.ws.terminate();
  }, 2000).unref();
}

// ---------------------------------------------------------------- used by the HTTP side
const hasActive = (username) => byUser.has(keyOf(username)) || queue.includes(keyOf(username));

// Logging out: leaves the queue, and leaving a running game is a forfeit
async function onLogout(username) {
  const key = keyOf(username);
  removeFromQueue(key);
  const game = byUser.get(key);
  if (game) {
    if (game.paused) voidGame(game, 'left', key);
    else await forfeitGame(game, key);
  }
  const c = conns.get(key);
  if (c) {
    conns.delete(key); // so the close event is not mistaken for a disconnect
    try { c.ws.close(); } catch { /* already closed */ }
  }
}

module.exports = { attach, hasActive, onLogout };
