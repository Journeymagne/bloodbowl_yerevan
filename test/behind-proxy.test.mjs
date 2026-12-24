import { PROXY } from "./helpers/behind-proxy.mjs";

import test from "node:test";
import assert from "node:assert/strict";

import { clearAttempts, recordAttempts, registrationKeys } from "../server/auth/rate-limit.mjs";
import { callApi, seedCoach, withApiDatabase } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
const [STRANGER, OWNER] = ["203.0.113.7", "198.51.100.20"];

/** A request as the proxy passes it on: from the proxy's address, with the visitor's in the header. */
const through = (visitor) => ({ address: PROXY, forwardedFor: visitor });
const signIn = (login, password, from) => callApi("POST", "/api/auth/login", { body: { login, password }, ...from });
const register = (n, from) => callApi("POST", "/api/auth/register",
  { body: { login: `proxied${n}`, password: "long-enough", telegram: "@coach" }, ...from });

test("wrong guesses from one visitor do not close the account to another", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "px-lion");
  for (let n = 0; n < 10; n += 1) assert.equal((await signIn(coach.login, `guess-${n}`, through(STRANGER))).status, 401, `guess ${n + 1}`);
  const late = await signIn(coach.login, coach.password, through(STRANGER));
  assert.deepEqual([late.status, late.body.error.code], [429, "TOO_MANY_LOGIN_ATTEMPTS"], "the visitor who guessed waits, right password or not");
  assert.equal((await signIn(coach.login, coach.password, through(OWNER))).status, 200, "the owner, from another address, signs in");
}));

test("what the visitor writes into the header himself is not his address", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "px-wolf");
  // Each guess claims a new address; the proxy adds the real one after it.
  for (let n = 0; n < 10; n += 1) {
    assert.equal((await signIn(coach.login, `guess-${n}`, { address: PROXY, forwardedFor: `10.0.0.${n}, ${STRANGER}` })).status, 401);
  }
  assert.equal((await signIn(coach.login, "guess-10", { address: PROXY, forwardedFor: `10.0.0.99, ${STRANGER}` })).status, 429);
}));

test("a header from an address that was not named is not read: those visitors are counted as one, and the log says of whom", db, (t) => withApiDatabase(async ({ client }) => {
  const said = t.mock.method(console, "error", () => {});
  const coach = await seedCoach(client, "px-fox");
  const unnamed = (visitor) => ({ address: "192.0.2.1", forwardedFor: visitor });
  for (let n = 0; n < 10; n += 1) assert.equal((await signIn(coach.login, `guess-${n}`, unnamed(STRANGER))).status, 401);
  assert.equal((await signIn(coach.login, coach.password, unnamed(OWNER))).status, 429, "as it was before addresses were read");
  const lines = said.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("TRUSTED_PROXIES"));
  assert.equal(lines.length, 1, "once, not on each of the eleven requests");
  assert.match(lines[0], /\b192\.0\.2\.1\b/);
}));

test("a login that names nobody is counted the way an account is: the count does not say which it is", db, () => withApiDatabase(async () => {
  for (let n = 0; n < 10; n += 1) assert.equal((await signIn("px-ghost", `guess-${n}`, through(STRANGER))).status, 401, `guess ${n + 1}`);
  assert.equal((await signIn("px-ghost", "guess-10", through(STRANGER))).status, 429, "the visitor who guessed waits");
  assert.equal((await signIn("px-ghost", "guess", through(OWNER))).status, 401, "another visitor is answered as before");
}));

test("an account takes ten times the small limit from all addresses together, and then waits whoever asks", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "px-owl");
  for (let n = 0; n < 100; n += 1) {
    assert.equal((await signIn(coach.login, "guess", through(`203.0.113.${100 + Math.floor(n / 10)}`))).status, 401, `guess ${n + 1}`);
  }
  const late = await signIn(coach.login, coach.password, through(OWNER));
  assert.deepEqual([late.status, late.body.error.code], [429, "TOO_MANY_LOGIN_ATTEMPTS"]);
  assert.match(late.headers["retry-after"], /^[1-9]\d*$/);
}));

test("the right password clears the visitor's count", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "px-crane");
  for (let n = 0; n < 9; n += 1) await signIn(coach.login, `guess-${n}`, through(OWNER));
  assert.equal((await signIn(coach.login, coach.password, through(OWNER))).status, 200);
  for (let n = 0; n < 9; n += 1) assert.equal((await signIn(coach.login, `again-${n}`, through(OWNER))).status, 401, "eighteen, had the nine been kept");
}));

test("and the account's: what every visitor together had guessed is not held against it afterwards", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "px-stork");
  const visitor = (n) => through(`198.51.100.${n}`);
  // Ninety wrong guesses, nine from each of ten visitors: none of them is at a visitor's limit, and the account is ten short of its own.
  for (let v = 1; v <= 10; v += 1) {
    for (let n = 0; n < 9; n += 1) assert.equal((await signIn(coach.login, `guess-${n}`, visitor(v))).status, 401);
  }
  assert.equal((await signIn(coach.login, coach.password, through(OWNER))).status, 200);
  // Ten more, from two visitors who had not guessed. Were the ninety still counted, the next guess would be told to wait.
  for (let v = 11; v <= 12; v += 1) {
    for (let n = 0; n < 5; n += 1) assert.equal((await signIn(coach.login, `guess-${n}`, visitor(v))).status, 401);
  }
  assert.equal((await signIn(coach.login, "one-more", visitor(13))).status, 401);
}));

test("guessing the current password in the settings is counted with the same visitor's sign-ins", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "px-heron");
  const change = (currentPassword, from) => callApi("PATCH", "/api/auth/profile", { token: coach.token, body: { password: "brand-new", currentPassword }, ...from });
  for (let n = 0; n < 10; n += 1) assert.equal((await change(`guess-${n}`, through(STRANGER))).status, 403);
  assert.equal((await change(coach.password, through(STRANGER))).status, 429, "the settings door");
  assert.equal((await signIn(coach.login, coach.password, through(STRANGER))).status, 429, "the sign-in door, for the same visitor");
  assert.equal((await signIn(coach.login, coach.password, through(OWNER))).status, 200, "another visitor is not held up");
}));

test("registrations that arrive together are counted before any of their passwords is worked out", db, () => withApiDatabase(async () => {
  const answers = await Promise.all(Array.from({ length: 30 }, (unused, n) => register(`-burst-${n}`, through("203.0.113.99"))));
  const count = (status) => answers.filter((answer) => answer.status === status).length;
  assert.deepEqual([count(201), count(429)], [20, 10], "a visitor's twenty, and the rest wait");
}));

test("registrations are counted by the visitor behind the proxy", db, () => withApiDatabase(async () => {
  for (let n = 0; n < 20; n += 1) assert.equal((await register(n, through(STRANGER))).status, 201, `registration ${n + 1}`);
  assert.equal((await register(20, through(STRANGER))).status, 429);
  assert.equal((await register(20, through(OWNER))).status, 201, "another visitor has a count of his own");
}));

test("the site takes ten times what one visitor may register, and then a visitor who registered nothing waits too", db, () => withApiDatabase(async () => {
  clearAttempts(registrationKeys(OWNER));
  // 199 registrations by other visitors, counted without being made: a visitor each, far under a visitor's limit.
  for (let n = 0; n < 199; n += 1) recordAttempts(registrationKeys(`192.0.2.${n}`));
  assert.equal((await register("-200th", through(OWNER))).status, 201, "the two hundredth");
  const late = await register("-201st", through(OWNER));
  assert.deepEqual([late.status, late.body.error.code], [429, "TOO_MANY_REGISTRATIONS"]);
  assert.match(late.headers["retry-after"], /^[1-9]\d*$/);
}));
