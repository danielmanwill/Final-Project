// Long-term storage: plain JSON files on disk.
//
//   data/credentials.json        -> { "<lowercase username>": { salt, hash } }   (read on every login)
//   data/accounts/<username>.json -> everything else about one account
//
// Every write goes to a temp file first and is then renamed, so a crash
// mid-write can never leave a half-written (corrupt) file behind.
// A tiny promise-based lock keeps two requests from overwriting each other.

const fs = require('fs/promises');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const ACCOUNTS_DIR = path.join(DATA_DIR, 'accounts');
const CREDENTIALS_FILE = path.join(DATA_DIR, 'credentials.json');

// ---------- locking ----------
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

// ---------- low-level helpers ----------
async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw err;
  }
}

async function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmp, file);
}

async function init() {
  await fs.mkdir(ACCOUNTS_DIR, { recursive: true });
  try {
    await fs.access(CREDENTIALS_FILE);
  } catch {
    await writeJsonAtomic(CREDENTIALS_FILE, {});
  }
}

const keyOf = (username) => String(username).toLowerCase();
const accountFile = (username) => path.join(ACCOUNTS_DIR, `${keyOf(username)}.json`);

// ---------- credentials ----------
async function getCredentials(username) {
  const all = await readJson(CREDENTIALS_FILE, {});
  return all[keyOf(username)] || null;
}

// ---------- accounts ----------
async function getAccount(username) {
  return readJson(accountFile(username), null);
}

// Creates credentials entry + account file together. Returns false if the name is taken.
function createAccount(username, cred, account) {
  return withLock('credentials', async () => {
    const all = await readJson(CREDENTIALS_FILE, {});
    const key = keyOf(username);
    if (all[key]) return false;

    // account file first, so a failure never leaves credentials pointing at nothing
    await writeJsonAtomic(accountFile(username), account);
    try {
      all[key] = cred;
      await writeJsonAtomic(CREDENTIALS_FILE, all);
    } catch (err) {
      await fs.unlink(accountFile(username)).catch(() => {});
      throw err;
    }
    return true;
  });
}

// Safe read-modify-write for one account. `mutator` receives the account
// object and may change it in place (or return a new one). Used by every
// later feature (wins, currency, purchases, equip toggles...).
function updateAccount(username, mutator) {
  return withLock(`acct:${keyOf(username)}`, async () => {
    const acct = await readJson(accountFile(username), null);
    if (!acct) throw new Error('Account not found');
    const result = await mutator(acct);
    const next = result === undefined ? acct : result;
    await writeJsonAtomic(accountFile(username), next);
    return next;
  });
}

// Reads every account fresh from disk (leaderboard is always live data)
async function listAccounts() {
  const files = (await fs.readdir(ACCOUNTS_DIR)).filter((f) => f.endsWith('.json'));
  const out = [];
  for (const f of files) {
    try {
      out.push(await readJson(path.join(ACCOUNTS_DIR, f)));
    } catch {
      /* skip unreadable file */
    }
  }
  return out;
}

module.exports = { init, getCredentials, getAccount, createAccount, updateAccount, listAccounts };
