import test, { mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { checkRegistrationAttempt, clearLoginAttempts, recordRegistrationAttempt, registrationKey } from "../server/auth/rate-limit.mjs";
import { callApi, withApiDatabase } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
const QUARTER = 15 * 60 * 1000;
/** The clock is passed in, as in the login's own tests: nothing here sleeps. */
const at = (now) => ({ now: () => now });
const register = (n, extra = {}, options = {}) => callApi("POST", "/api/auth/register",
  { body: { login: `coach${n}`, password: "long-enough", telegram: "@coach", ...extra }, ...options });

test("twenty registrations from one address are let through in a quarter of an hour and the twenty-first is not, until the quarter is over", () => {
  const key = registrationKey("203.0.113.7");
  clearLoginAttempts(key);
  for (let n = 0; n < 20; n += 1) {
    assert.equal(checkRegistrationAttempt(key, at(n)).allowed, true, `registration ${n + 1}`);
    recordRegistrationAttempt(key, at(n));
  }
  assert.deepEqual(checkRegistrationAttempt(key, at(60_000)), { allowed: false, retryAfterSeconds: 14 * 60 });
  assert.equal(checkRegistrationAttempt(key, at(QUARTER)).allowed, true, "the quarter runs from the first of them");
});

test("each address has a count of its own, and the connections that have none share one", () => {
  const [one, other, none] = [registrationKey("203.0.113.7"), registrationKey("203.0.113.8"), registrationKey(undefined)];
  for (const key of [one, other, none]) clearLoginAttempts(key);
  assert.equal(new Set([one, other, none]).size, 3);
  assert.equal(registrationKey(""), none);
  for (let n = 0; n < 20; n += 1) recordRegistrationAttempt(one, at(0));
  assert.deepEqual([one, other, none].map((key) => checkRegistrationAttempt(key, at(0)).allowed), [false, true, true]);
});

test("the twenty-first registration is refused with the wait and makes no account; a form refused for its fields is not counted, a login somebody holds is", db, () => withApiDatabase(async ({ client }) => {
  clearLoginAttempts(registrationKey(undefined));
  for (let n = 0; n < 5; n += 1) assert.equal((await register(n, { login: "ab" })).status, 400, "a form refused for its fields");
  for (let n = 0; n < 19; n += 1) assert.equal((await register(n)).status, 201, `registration ${n + 1}`);
  assert.equal((await register(0)).status, 409, "the twentieth names a login that is taken: it got as far as the password");
  const late = await register(20);
  assert.deepEqual([late.status, late.body.error.code], [429, "TOO_MANY_REGISTRATIONS"]);
  assert.ok(late.body.retryAfterSeconds > 0 && late.body.retryAfterSeconds <= 15 * 60, `the wait: ${late.body.retryAfterSeconds}`);
  assert.equal(late.headers["retry-after"], String(late.body.retryAfterSeconds));
  assert.equal((await client.query("SELECT count(*)::int AS n FROM users")).rows[0].n, 19);
}));

test("registrations are counted by the address the connection came from", db, () => withApiDatabase(async () => {
  const [busy, quiet] = ["203.0.113.7", "203.0.113.8"];
  for (const address of [busy, quiet]) clearLoginAttempts(registrationKey(address));
  for (let n = 0; n < 20; n += 1) assert.equal((await register(n, {}, { address: busy })).status, 201, `registration ${n + 1}`);
  assert.equal((await register(20, {}, { address: busy })).status, 429);
  assert.equal((await register(20, {}, { address: quiet })).status, 201, "another address has a count of its own");
}));

test("a registration over the limit is refused before its password is hashed", db, () => withApiDatabase(async () => {
  const key = registrationKey(undefined);
  clearLoginAttempts(key);
  const hashing = mock.method(crypto, "scryptSync");
  try {
    assert.equal((await register(0)).status, 201);
    assert.equal(hashing.mock.callCount(), 1, "one that is let through hashes its password");
    for (let n = 1; n < 20; n += 1) recordRegistrationAttempt(key);
    assert.equal((await register(1)).status, 429);
    assert.equal(hashing.mock.callCount(), 1, "one that is refused costs the server no hashing");
  } finally {
    hashing.mock.restore();
    clearLoginAttempts(key);
  }
}));
