const crypto = require('crypto');

// ---------- passwords (scrypt, built into Node, no extra packages) ----------
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, { salt, hash }) {
  const test = crypto.scryptSync(password, salt, 64);
  const real = Buffer.from(hash, 'hex');
  return test.length === real.length && crypto.timingSafeEqual(test, real);
}

// ---------- sessions ----------
// Kept in memory: a server restart just asks people to log in again.
// All real account data lives in files, so nothing important is lost.
const SESSION_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const sessions = new Map(); // token -> { username, created }

function createSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { username, created: Date.now() });
  return token;
}

function getSession(token) {
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() - s.created > SESSION_MS) {
    sessions.delete(token);
    return null;
  }
  return s;
}

function destroySession(token) {
  sessions.delete(token);
}

// Express middleware: requires "Authorization: Bearer <token>"
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const session = token && getSession(token);
  if (!session) return res.status(401).json({ error: 'Not logged in.' });
  req.token = token;
  req.username = session.username;
  next();
}

module.exports = { hashPassword, verifyPassword, createSession, getSession, destroySession, requireAuth };
