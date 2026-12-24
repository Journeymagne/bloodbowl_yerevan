/**
 * How many times a login may be guessed before the answer becomes "later".
 *
 * Every attempt runs scryptSync, which is deliberately expensive and blocks the
 * single thread while it does. So an unlimited login endpoint is two problems
 * wearing one coat: a password can be guessed at whatever rate the network
 * allows, and the site stops answering anybody else while it happens.
 *
 * In memory, per process, on purpose. There is one process; a restart clearing
 * the counters is acceptable for this, and it costs no schema and no round trip
 * to the database on the hot path. If the deployment ever grows a second
 * process, this stops being enough — and the honest version then is a shared
 * store, not a bigger number here.
 *
 * Counted per login rather than per IP address: the attack this refuses is
 * guessing one coach's password, and a shared address is the normal case for a
 * league whose members sit in the same city. "Per login" means per account, once the
 * login names one (`attemptKey`), so that renaming it changes nothing.
 *
 * Two doors count here, under the same key: signing in, and changing a password, which asks for the
 * current one.
 *
 * Registrations are counted here as well, under keys of their own (`registrationKey`): each one hashes a
 * password, the same cost, and leaves an account behind. There is no login to count them under, so they
 * are counted by the address the connection came from. Behind a reverse proxy every visitor arrives from
 * the proxy's address, and the count is then the site's as a whole: a ceiling on how fast accounts can be
 * made, not a way to tell one visitor from another.
 */

import { positiveIntegerFromEnv } from "../config/env-number.mjs";

const attemptsByLogin = new Map();

const DEFAULTS = {
  limit: Number(process.env.LOGIN_ATTEMPT_LIMIT || 10),
  windowMs: Number(process.env.LOGIN_ATTEMPT_WINDOW_MS || 15 * 60 * 1000),
};

/** How many registrations one address may try in a window: far more than a league signs up at once. */
const REGISTRATION_LIMIT = positiveIntegerFromEnv("REGISTRATION_ATTEMPT_LIMIT", 20);

/**
 * @param {string} loginKey the attempt key being tried (`attemptKey`: the account's, or the name's when it names nobody)
 * @param {{now?: () => number, limit?: number, windowMs?: number}} [options]
 * @returns {{allowed: boolean, retryAfterSeconds: number}}
 */
export function checkLoginAttempt(loginKey, options = {}) {
  const now = options.now ?? Date.now;
  const limit = options.limit ?? DEFAULTS.limit;
  const windowMs = options.windowMs ?? DEFAULTS.windowMs;
  const at = now();

  const record = attemptsByLogin.get(loginKey);
  if (!record || at - record.since >= windowMs) return { allowed: true, retryAfterSeconds: 0 };
  if (record.failures < limit) return { allowed: true, retryAfterSeconds: 0 };
  return { allowed: false, retryAfterSeconds: Math.ceil((record.since + windowMs - at) / 1000) };
}

/** A wrong password. The window starts at the first failure, not the last. */
export function recordFailedLogin(loginKey, options = {}) {
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? DEFAULTS.windowMs;
  const at = now();
  const record = attemptsByLogin.get(loginKey);
  if (!record || at - record.since >= windowMs) {
    attemptsByLogin.set(loginKey, { since: at, failures: 1 });
    return;
  }
  record.failures += 1;
}

/** A correct password clears the count: the person is who they said they were. */
export function clearLoginAttempts(loginKey) {
  attemptsByLogin.delete(loginKey);
}

/**
 * The key a wrong guess is counted under: the account's, when the login names one, and the name's
 * when it names nobody.
 *
 * A name can change and an id cannot. Counted by name, a rename gave the guesses back: someone holding
 * a session, with no password, only had to change the login, and two renames at once could not be
 * followed at all (each request read the old name before writing the new one). Counted by account,
 * nothing a user does to their login touches the count, and a newcomer who registers a name an account
 * has left starts with nothing, being another account. A login that names nobody is limited by the name
 * it was tried under, as before. The prefixes keep the two apart: a login that spells `user:…` is a name.
 *
 * @param {string} loginKey the normalised login that was tried
 * @param {{id: string}|null} [user] the account that login names, if there is one
 * @returns {string}
 */
export function attemptKey(loginKey, user = null) {
  return user ? `user:${user.id}` : `login:${loginKey}`;
}

/**
 * Forget every count whose window has passed, and say how many are left: what keeps the map from growing
 * with every name somebody tried. The session sweeper runs it on its timer (`startSessionSweeper`).
 */
export function forgetExpiredLoginAttempts(options = {}) {
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? DEFAULTS.windowMs;
  const at = now();
  for (const [key, record] of attemptsByLogin) {
    if (at - record.since >= windowMs) attemptsByLogin.delete(key);
  }
  return attemptsByLogin.size;
}

/**
 * The key registrations are counted under: the address the connection came from, and one key for every
 * connection that has none to show. The prefix keeps it apart from the logins' keys (`attemptKey`).
 *
 * @param {string} [remoteAddress] `request.socket.remoteAddress`
 * @returns {string}
 */
export function registrationKey(remoteAddress) {
  return `register:${remoteAddress || "unknown"}`;
}

/**
 * Whether one more registration may be tried under `key` now: `checkLoginAttempt`, with the registrations'
 * own limit and the logins' window.
 *
 * @param {string} key what `registrationKey` returned
 * @param {{now?: () => number, limit?: number, windowMs?: number}} [options]
 * @returns {{allowed: boolean, retryAfterSeconds: number}}
 */
export function checkRegistrationAttempt(key, options = {}) {
  return checkLoginAttempt(key, { limit: REGISTRATION_LIMIT, ...options });
}

/** A registration that got as far as its password: counted whether it made an account or not. */
export function recordRegistrationAttempt(key, options = {}) {
  recordFailedLogin(key, options);
}
