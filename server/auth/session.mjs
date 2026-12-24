/**
 * Passwords, session tokens, and who is making this request.
 *
 * Moved out of server.mjs by step 4.9: every route starts by asking who is
 * calling, so this cannot stay in the file the routes are being lifted out of.
 *
 * Two properties worth keeping in mind while reading it. A session token is
 * stored hashed, so a leaked database does not hand out live sessions — the
 * same reason a password is stored as a scrypt hash with its own salt. And
 * verifyPassword compares with timingSafeEqual rather than `===`, because the
 * time a mismatch takes should not depend on how much of the hash matched.
 *
 * A password is worked out two ways. `hashPassword` and `verifyPassword` do it on the spot, and nothing
 * else runs meanwhile: for a script, a test, and the administrator's account at the start. A request
 * handler uses `hashPasswordQueued` and `verifyPasswordQueued`, which do the same work off the thread
 * that answers requests, a few at a time, so that the other requests are answered while it is done.
 */
import crypto from "node:crypto";

import { pool } from "../db/pool.mjs";
import { isAdminUser } from "../api/serializers.mjs";
import { forgetExpiredLoginAttempts } from "./rate-limit.mjs";

const sessionDays = Number(process.env.SESSION_DAYS || 30);

export function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

const KEY_BYTES = 64;

/**
 * How many passwords are worked out at once for requests. The work is done by Node's pool of four
 * threads, which files and name lookups also wait for: two leave half of it to them.
 */
const AT_WORK_AT_ONCE = 2;
let atWork = 0;
const waiting = [];

/** `crypto.scrypt` in its turn: at most `AT_WORK_AT_ONCE` at a time, the rest in the order they came. */
function scryptQueued(password, salt) {
  return new Promise((resolve, reject) => {
    const finish = (error, derived) => {
      atWork -= 1;
      waiting.shift()?.();
      if (error) reject(error);
      else resolve(derived);
    };
    const begin = () => {
      atWork += 1;
      // What cannot even begin ends like what failed: its place goes to the next, and only its asker hears of it.
      try {
        crypto.scrypt(password, salt, KEY_BYTES, finish);
      } catch (error) {
        finish(error);
      }
    };
    if (atWork < AT_WORK_AT_ONCE) begin();
    else waiting.push(begin);
  });
}

/** The salt and the key of a stored hash, or null for what is not one. */
function storedParts(stored) {
  const [method, salt, expected] = String(stored ?? "").split(":");
  return method === "scrypt" && salt && expected ? { salt, expected } : null;
}

/** Whether the key worked out is the stored one. A stored key of another length is simply not it. */
function sameKey(expectedHex, actual) {
  const expected = Buffer.from(expectedHex, "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const derived = crypto.scryptSync(password, salt, KEY_BYTES).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

/** `hashPassword` for a request handler: the same hash, worked out in its turn off the answering thread. */
export async function hashPasswordQueued(password, salt = crypto.randomBytes(16).toString("hex")) {
  const derived = await scryptQueued(password, salt);
  return `scrypt:${salt}:${derived.toString("hex")}`;
}

/** A URL-safe, 96-bit password that can be copied without escaping. */
export function generateTemporaryPassword(randomBytes = crypto.randomBytes) {
  return randomBytes(12).toString("base64url");
}

export function verifyPassword(password, stored = "") {
  const parts = storedParts(stored);
  return Boolean(parts) && sameKey(parts.expected, crypto.scryptSync(password, parts.salt, KEY_BYTES));
}

/** `verifyPassword` for a request handler: the same answer, worked out in its turn off the answering thread. */
export async function verifyPasswordQueued(password, stored = "") {
  const parts = storedParts(stored);
  return Boolean(parts) && sameKey(parts.expected, await scryptQueued(password, parts.salt));
}

export function bearerToken(request) {
  const header = request.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? "";
}

export async function currentUser(request) {
  const token = bearerToken(request);
  if (!token) return null;
  const tokenHash = hashToken(token);
  const result = await pool.query(
    `SELECT users.*
     FROM sessions
     JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = $1 AND sessions.expires_at > now()`,
    [tokenHash],
  );
  const user = result.rows[0] ?? null;
  return user ? { ...user, is_admin: isAdminUser(user) } : null;
}

export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + ($3 || ' days')::interval)`,
    [hashToken(token), userId, String(sessionDays)],
  );
  return token;
}

/**
 * Delete sessions that have already expired.
 *
 * Nothing did, ever. A row is written on every login and removed only when
 * somebody logs out, so a coach who signs in from a phone and closes the tab
 * leaves a row behind that stops being useful in thirty days and stays for
 * good. It is not a leak of anything — an expired row cannot authenticate,
 * currentUser checks the date — it is a table that only grows, on the same
 * disk the season lives on.
 *
 * @param {(text: string, values?: unknown[]) => Promise<{rowCount: number}>} [query]
 * @returns {Promise<number>} how many rows went
 */
export async function purgeExpiredSessions(query = (text) => pool.query(text)) {
  const result = await query(`DELETE FROM sessions WHERE expires_at <= now()`);
  return result?.rowCount ?? 0;
}

/**
 * Sweep on a timer, starting now.
 *
 * A timer rather than a cron entry: the deploy has enough moving parts, and
 * this has to work on a laptop too. `unref()` so it never keeps the process
 * alive — a sweep is not a reason to refuse to shut down.
 *
 * The same timer forgets the counts of wrong logins whose window has passed
 * (`forget`): nothing else did, and every name somebody tried and nobody holds
 * stayed in the limiter's map until a restart. Each half is tried whatever
 * became of the other.
 *
 * @param {{intervalMs?: number, purge?: () => Promise<number>, forget?: () => unknown,
 *   log?: (message: string) => void}} [options]
 * @returns {{stop: () => void}}
 */
export function startSessionSweeper({
  intervalMs = Number(process.env.SESSION_SWEEP_MS || 6 * 60 * 60 * 1000),
  purge = purgeExpiredSessions,
  forget = forgetExpiredLoginAttempts,
  log = console.log,
} = {}) {
  const sweep = async () => {
    try {
      forget();
    } catch (error) {
      console.error(`[sessions] forgetting old login attempts failed: ${error.message}`);
    }
    try {
      const removed = await purge();
      if (removed > 0) log(`[sessions] removed ${removed} expired session(s)`);
    } catch (error) {
      // A failed sweep is not a failed site: say so and try again next time.
      console.error(`[sessions] sweep failed: ${error.message}`);
    }
  };
  const timer = setInterval(sweep, intervalMs);
  timer.unref?.();
  sweep();
  return { stop: () => clearInterval(timer) };
}
