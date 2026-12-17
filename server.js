const http = require('http');
const express = require('express');
const path = require('path');
const storage = require('./lib/storage');
const { hashPassword, verifyPassword, createSession, destroySession, requireAuth } = require('./lib/auth');
const catalog = require('./lib/catalog');
const { CARD_BACKS, isStarterCardBack } = catalog;
const computerGame = require('./lib/computerGame');
const pvp = require('./lib/pvp');

const app = express();
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

// ---------- helpers ----------
function newAccount(username, cardBack) {
  return {
    username,
    createdAt: Date.now(),
    // stats
    wins: 0, // total wins (cpuWins + pvpWins) - this is what the leaderboard ranks
    cpuWins: 0,
    pvpWins: 0,
    losses: 0,
    // economy
    currency: 0,
    inventory: {
      cardBacks: [cardBack], // owned card back ids
      unlockables: [], // owned table backgrounds / card faces / avatars (step 5)
      items: { peek: 0, redraw: 0 }, // consumable gameplay items (step 5)
    },
    equipped: {
      cardBack, // THIRD ACCOUNT FEATURE: chosen at signup, shown on face-down cards
      tableBackground: null,
      cardFace: null,
      avatar: null,
    },
  };
}

// Sorted best -> worst. Ties: fewer losses first, then name, so order is stable.
function rankAccounts(accounts) {
  return accounts
    .slice()
    .sort((a, b) => b.wins - a.wins || a.losses - b.losses || a.username.localeCompare(b.username))
    .map((a, i) => ({ rank: i + 1, username: a.username, wins: a.wins, cpuWins: a.cpuWins, pvpWins: a.pvpWins }));
}

async function accountView(username) {
  const [acct, all] = await Promise.all([storage.getAccount(username), storage.listAccounts()]);
  const ranked = rankAccounts(all);
  const me = ranked.find((r) => r.username.toLowerCase() === username.toLowerCase());
  return { ...acct, avatarGlyph: catalog.avatarGlyph(acct), rank: me ? me.rank : null, totalPlayers: ranked.length };
}

// Wraps async handlers so thrown errors become a clean 500 JSON response
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((err) => {
    console.error(err);
    res.status(500).json({ error: 'Server storage error. Please try again.' });
  });

// ---------- public routes (needed before login) ----------
// Card back options for the Create Account screen
app.get('/api/card-backs', (req, res) => {
  res.json({ cardBacks: CARD_BACKS.filter((c) => c.starter).map(({ id, name }) => ({ id, name })) });
});

app.post(
  '/api/register',
  wrap(async (req, res) => {
    const { username, password, cardBack } = req.body || {};
    if (!username || !password || !cardBack) {
      return res.status(400).json({ error: 'Username, password and card back are all required.' });
    }
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'Username must be 3-20 characters: letters, numbers, or underscore.' });
    }
    if (typeof password !== 'string' || password.length < 4 || password.length > 100) {
      return res.status(400).json({ error: 'Password must be 4-100 characters.' });
    }
    if (!isStarterCardBack(cardBack)) {
      return res.status(400).json({ error: 'Please choose one of the starter card backs.' });
    }

    const created = await storage.createAccount(username, hashPassword(password), newAccount(username, cardBack));
    if (!created) return res.status(409).json({ error: 'That username is already taken.' });

    const token = createSession(username);
    res.status(201).json({ token, account: await accountView(username) });
  })
);

app.post(
  '/api/login',
  wrap(async (req, res) => {
    const { username, password } = req.body || {};
    const bad = () => res.status(401).json({ error: 'Incorrect username or password.' });
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) return bad();

    const cred = await storage.getCredentials(username); // reads credentials.json
    if (!cred || !verifyPassword(password, cred)) return bad();

    const acct = await storage.getAccount(username);
    if (!acct) return bad();

    const token = createSession(acct.username);
    res.json({ token, account: await accountView(acct.username) });
  })
);

// ---------- logged-in routes ----------
app.post(
  '/api/logout',
  requireAuth,
  wrap(async (req, res) => {
    // Prove long-term storage works before ending the session.
    // If this write fails, we answer 500 and the session stays alive,
    // so the client can tell the user the logout did not complete.
    await computerGame.forfeit(req.username); // logging out mid-game counts as a forfeit (a loss)
    await pvp.onLogout(req.username); // same for a Live battle; also leaves the queue
    await storage.updateAccount(req.username, (a) => {
      a.lastLogoutAt = Date.now();
    });
    destroySession(req.token);
    res.json({ ok: true });
  })
);

app.get(
  '/api/me',
  requireAuth,
  wrap(async (req, res) => {
    res.json({ account: await accountView(req.username) });
  })
);

// Always read fresh from disk, so it's current at the moment it's opened
app.get(
  '/api/leaderboard',
  requireAuth,
  wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ mode: 'Total wins (Computer + PvP)', leaderboard: rankAccounts(await storage.listAccounts()) });
  })
);

// ---------- store, inventory, equipping ----------
class UserError extends Error {}

// the parts of an account the shop and inventory screens need
const shopAccount = (a) => ({
  currency: a.currency,
  inventory: a.inventory,
  equipped: a.equipped,
  avatarGlyph: catalog.avatarGlyph(a),
});

app.get(
  '/api/shop',
  requireAuth,
  wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      catalog: catalog.ITEMS,
      typeLabels: catalog.TYPE_LABELS,
      account: shopAccount(await storage.getAccount(req.username)),
    });
  })
);

app.post(
  '/api/buy',
  requireAuth,
  wrap(async (req, res) => {
    const item = catalog.getItem(req.body && req.body.id);
    if (!item) return res.status(404).json({ error: 'That item does not exist.' });
    try {
      // check + subtract + grant happen in ONE locked read-modify-write, so they cannot be split or doubled
      const acct = await storage.updateAccount(req.username, (a) => {
        if (item.type !== 'consumable' && catalog.owns(a, item)) throw new UserError('You already own this item.');
        if (a.currency < item.price) {
          throw new UserError(`Not enough coins. ${item.name} costs ${item.price} and you have ${a.currency}.`);
        }
        a.currency -= item.price;
        catalog.grant(a, item);
      });
      res.json({ ok: true, item: item.id, account: shopAccount(acct) });
    } catch (err) {
      if (err instanceof UserError) return res.status(400).json({ error: err.message });
      throw err;
    }
  })
);

// Turn a cosmetic on (id) or off (id = null). A card back must always be in use.
app.post(
  '/api/equip',
  requireAuth,
  wrap(async (req, res) => {
    const { slot, id } = req.body || {};
    if (!catalog.EQUIP_SLOTS.includes(slot)) return res.status(400).json({ error: 'Unknown slot.' });
    let item = null;
    if (id !== null && id !== undefined) {
      item = catalog.getItem(id);
      if (!item || item.type !== slot) return res.status(400).json({ error: 'That item does not fit there.' });
    } else if (slot === 'cardBack') {
      return res.status(400).json({ error: 'A card back must always be in use. Choose a different one instead.' });
    }
    try {
      const acct = await storage.updateAccount(req.username, (a) => {
        if (item && !catalog.owns(a, item)) throw new UserError('You do not own that item.');
        a.equipped[slot] = item ? item.id : null;
      });
      res.json({ ok: true, account: shopAccount(acct) });
    } catch (err) {
      if (err instanceof UserError) return res.status(400).json({ error: err.message });
      throw err;
    }
  })
);

// ---------- computer battle ----------
// Each handler returns either a game reply or { error, status }
const gameRoute = (fn) =>
  wrap(async (req, res) => {
    const out = await fn(req);
    if (out.error) return res.status(out.status || 400).json({ error: out.error });
    res.set('Cache-Control', 'no-store');
    res.json(out);
  });

// only one game at a time per account, across both modes
app.post(
  '/api/computer/start',
  requireAuth,
  gameRoute((req) =>
    pvp.hasActive(req.username)
      ? { error: 'You are in a Live battle (or its queue). Finish or leave that first.', status: 409 }
      : computerGame.start(req.username)
  )
);
app.post('/api/computer/action', requireAuth, gameRoute((req) => computerGame.humanAction(req.username, req.body)));
app.post('/api/computer/bot', requireAuth, gameRoute((req) => computerGame.botTurn(req.username)));
app.post('/api/computer/item', requireAuth, gameRoute((req) => computerGame.useItem(req.username, req.body && req.body.item)));
app.post('/api/computer/forfeit', requireAuth, gameRoute((req) => computerGame.forfeit(req.username)));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

// ---------- start ----------
const PORT = process.env.PORT || 3000;
const server = http.createServer(app);
pvp.attach(server); // WebSocket endpoint at /ws
storage.init().then(() => {
  server.listen(PORT, () => console.log(`Uno server running on port ${PORT}`));
});

module.exports = app;
