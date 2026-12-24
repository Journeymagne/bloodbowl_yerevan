/**
 * How many times a password may be guessed before the answer becomes "later".
 *
 * Verifying a password is deliberately expensive (scrypt). So an unlimited login endpoint is two problems
 * wearing one coat: a password can be guessed at whatever rate the network allows, and the server spends
 * itself on the guessing.
 *
 * In memory, per process, on purpose. There is one process; a restart clearing
 * the counters is acceptable for this, and it costs no schema and no round trip
 * to the database on the hot path. If the deployment ever grows a second
 * process, this stops being enough — and the honest version then is a shared
 * store, not a bigger number here.
 *
 * A guess at an account's password is counted twice (`guessKeys`): under the account together with the
 * address the guess came from, and under the account alone. The first has the small limit: it is what stops
 * one visitor guessing, and it is that visitor's own, so somebody else's wrong guesses do not close the door
 * on the account's owner. The second has a limit ten times as large and counts every address together: what
 * guessing from many addresses at once runs into. "The account" is the account and not its name
 * (`attemptKey`), so that renaming it changes nothing. A login that names nobody is counted the same way,
 * by the name — by a digest of it, so that a count is the same few bytes whatever was typed as a name, and
 * only while the counts kept are fewer than `MOST_COUNTS`, so that names made up one after another do not
 * fill the memory.
 *
 * The address is the visitor's only where the server can tell visitors apart (server/http/client-address.mjs).
 * Behind a reverse proxy it was not told of, every visitor has the proxy's address, the two counts are then
 * one, and the small limit is the account's, as it was before addresses were looked at.
 *
 * Two doors count here, under the same keys: signing in, and changing a password, which asks for the
 * current one.
 *
 * Registrations are counted here as well, under keys of their own (`registrationKeys`): each one hashes a
 * password, the same cost, and leaves an account behind. There is no login to count them under, so they
 * are counted by the visitor's address, and all of them together under a ceiling ten times as high.
 * Behind a proxy the server was not told of every visitor has one address, and the visitor's limit is
 * then the site's: a ceiling on how fast accounts can be made, not a way to tell one visitor from another.
 */

import { createHash } from "node:crypto";

import { positiveIntegerFromEnv } from "../config/env-number.mjs";

const attemptsByLogin = new Map();

/** When the counts were last looked through for those whose window has passed (`recordFailedLogin`). */
let sweptAt = Number.NEGATIVE_INFINITY;

/** What begins the key of a name that belongs to no account (`attemptKey`). */
const NOBODY = "login:";

/**
 * With this many counts kept, a name nobody holds is not given one. An account's counts are as many as its
 * limits let visitors make, and a site's registrations likewise; names are whatever somebody types, one after
 * another, and each would be kept for its window. Such a name has no account behind it to guard, so past this
 * number its guesses go uncounted (and are answered as wrong, which they are) until the window's look through
 * the counts makes room.
 */
const MOST_COUNTS = 20_000;

const DEFAULTS = {
  limit: positiveIntegerFromEnv("LOGIN_ATTEMPT_LIMIT", 10),
  windowMs: positiveIntegerFromEnv("LOGIN_ATTEMPT_WINDOW_MS", 15 * 60 * 1000),
};

/** How many registrations one address may try in a window: far more than a league signs up at once. */
const REGISTRATION_LIMIT = positiveIntegerFromEnv("REGISTRATION_ATTEMPT_LIMIT", 20);

/**
 * Every address together may do this many times what one may: the ceiling on guesses at one account's
 * password, and on the site's registrations. What somebody with many addresses runs into.
 */
const TOGETHER = 10;

/** The key every registration is counted under, whoever makes it. No address spells it: theirs have a colon. */
const EVERY_REGISTRATION = "register";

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

/**
 * A wrong password. The window starts at the first failure, not the last.
 *
 * Once a window, on the way in, the counts whose window has passed are forgotten. A count is made for every
 * name anybody tries, and left to the sessions' sweep, hours apart, each would be kept all that time. Within
 * a window their number has a ceiling of its own (`MOST_COUNTS`).
 */
export function recordFailedLogin(loginKey, options = {}) {
  const now = options.now ?? Date.now;
  const windowMs = options.windowMs ?? DEFAULTS.windowMs;
  const at = now();
  if (Math.abs(at - sweptAt) >= windowMs) {
    sweptAt = at;
    forgetExpiredLoginAttempts({ now: () => at, windowMs });
  }
  const record = attemptsByLogin.get(loginKey);
  if (!record || at - record.since >= windowMs) {
    if (!record && loginKey.startsWith(NOBODY) && attemptsByLogin.size >= MOST_COUNTS) return;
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
 * it was tried under, as before: by a digest of the name, not its text. A name is whatever was typed, of
 * any length, and the count is kept for as long as its window; a digest is the same size for all of them,
 * and it spells nothing — neither an account's key nor, with an address after it, another name's.
 *
 * @param {string} loginKey the normalised login that was tried
 * @param {{id: string}|null} [user] the account that login names, if there is one
 * @returns {string}
 */
export function attemptKey(loginKey, user = null) {
  return user ? `user:${user.id}` : `${NOBODY}${createHash("sha256").update(String(loginKey)).digest("hex").slice(0, 32)}`;
}

/**
 * The counts a guess at a password belongs to, each with its limit (none given: the small one, `LOGIN_ATTEMPT_LIMIT`):
 * the account from this address, and the account from anywhere, with ten times the limit.
 *
 * A login that names nobody is counted the same way under its name (`attemptKey`), so that how the counts
 * behave does not say whether there is such an account.
 *
 * @param {string} loginKey the normalised login that was tried
 * @param {{id: string}|null} user the account that login names, if there is one
 * @param {string} address the visitor's address (`clientAddress(request).address`)
 * @returns {{key: string, limit?: number}[]}
 */
export function guessKeys(loginKey, user, address) {
  const account = attemptKey(loginKey, user);
  return [{ key: `${account}@${address}` }, { key: account, limit: DEFAULTS.limit * TOGETHER }];
}

/**
 * Whether one more guess may be made under every one of `keys`: `checkLoginAttempt` for each, and the
 * longest wait when more than one says later.
 *
 * @param {{key: string, limit?: number}[]} keys what `guessKeys` returned
 * @param {{now?: () => number, windowMs?: number}} [options]
 * @returns {{allowed: boolean, retryAfterSeconds: number}}
 */
export function checkAttempts(keys, options = {}) {
  const waits = keys
    .map(({ key, limit }) => checkLoginAttempt(key, limit === undefined ? options : { ...options, limit }))
    .filter((attempt) => !attempt.allowed)
    .map((attempt) => attempt.retryAfterSeconds);
  return { allowed: waits.length === 0, retryAfterSeconds: waits.length ? Math.max(...waits) : 0 };
}

/** A guess, counted under each of `keys`. */
export function recordAttempts(keys, options = {}) {
  for (const { key } of keys) recordFailedLogin(key, options);
}

/** The right password: every count the guesses went to is cleared. */
export function clearAttempts(keys) {
  for (const { key } of keys) clearLoginAttempts(key);
}

/**
 * Forget every count whose window has passed, and say how many are left: what keeps the map from growing
 * with every name somebody tried. A count being recorded runs it once a window (`recordFailedLogin`), and
 * the session sweeper on its timer (`startSessionSweeper`), for the quiet hours when none is.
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
 * The key registrations are counted under: the visitor's address, and one key for every request that has
 * none to show. The prefix keeps it apart from the logins' keys (`attemptKey`).
 *
 * @param {string} [remoteAddress] the visitor's address (`clientAddress(request).address`)
 * @returns {string}
 */
export function registrationKey(remoteAddress) {
  return `register:${remoteAddress || "unknown"}`;
}

/**
 * The counts a registration belongs to, each with its limit: the visitor's (`REGISTRATION_ATTEMPT_LIMIT`),
 * and the site's, ten times that. Checked and recorded with `checkAttempts` and `recordAttempts`, as a
 * sign-in's guesses are: a registration that got as far as its password is counted whether it made an
 * account or not.
 *
 * @param {string} [address] the visitor's address (`clientAddress(request).address`)
 * @returns {{key: string, limit: number}[]}
 */
export function registrationKeys(address) {
  return [
    { key: registrationKey(address), limit: REGISTRATION_LIMIT },
    { key: EVERY_REGISTRATION, limit: REGISTRATION_LIMIT * TOGETHER },
  ];
}
