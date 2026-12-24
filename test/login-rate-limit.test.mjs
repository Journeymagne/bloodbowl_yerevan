import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  attemptKey,
  checkAttempts,
  checkLoginAttempt,
  clearAttempts,
  clearLoginAttempts,
  forgetExpiredLoginAttempts,
  guessKeys,
  recordAttempts,
  recordFailedLogin,
} from "../server/auth/rate-limit.mjs";

/**
 * The clock is passed in so these do not sleep. The module's own default is
 * Date.now; every call here supplies its own, which is also how the window
 * boundary can be tested at all.
 */
const options = (now, extra = {}) => ({ now: () => now, limit: 3, windowMs: 1000, ...extra });

test("a few wrong guesses are allowed", () => {
  const login = "coach-a";
  clearLoginAttempts(login);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(checkLoginAttempt(login, options(0)).allowed, true);
    recordFailedLogin(login, options(0));
  }
  assert.equal(checkLoginAttempt(login, options(0)).allowed, false);
});

test("the refusal says how long to wait", () => {
  const login = "coach-b";
  clearLoginAttempts(login);
  for (let attempt = 0; attempt < 3; attempt += 1) recordFailedLogin(login, options(0));
  const verdict = checkLoginAttempt(login, options(400));
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.retryAfterSeconds, 1);
});

test("the window runs from the first failure, not the last", () => {
  const login = "coach-c";
  clearLoginAttempts(login);
  recordFailedLogin(login, options(0));
  recordFailedLogin(login, options(500));
  recordFailedLogin(login, options(900));
  assert.equal(checkLoginAttempt(login, options(950)).allowed, false);
  // 1000ms after the first failure the window is over, however recent the last
  // attempt was — otherwise a slow guesser could keep it open forever.
  assert.equal(checkLoginAttempt(login, options(1000)).allowed, true);
});

test("getting the password right clears the count", () => {
  const login = "coach-d";
  clearLoginAttempts(login);
  for (let attempt = 0; attempt < 3; attempt += 1) recordFailedLogin(login, options(0));
  assert.equal(checkLoginAttempt(login, options(0)).allowed, false);
  clearLoginAttempts(login);
  assert.equal(checkLoginAttempt(login, options(0)).allowed, true);
});

test("one login being locked does not lock another", () => {
  clearLoginAttempts("coach-e");
  clearLoginAttempts("coach-f");
  for (let attempt = 0; attempt < 3; attempt += 1) recordFailedLogin("coach-e", options(0));
  assert.equal(checkLoginAttempt("coach-e", options(0)).allowed, false);
  assert.equal(checkLoginAttempt("coach-f", options(0)).allowed, true);
});

test("expired records are forgotten, so the map cannot grow forever", () => {
  clearLoginAttempts("coach-g");
  recordFailedLogin("coach-g", options(0));
  assert.ok(forgetExpiredLoginAttempts(options(0)) >= 1);
  forgetExpiredLoginAttempts(options(10_000));
  assert.equal(checkLoginAttempt("coach-g", options(10_000)).allowed, true);
});

// The count belongs to the account, not to the name it has today: a name can change, an id cannot.

test("a login that names an account is counted under the account, one that names nobody under the name, and the two cannot meet", () => {
  assert.equal(attemptKey("lion", { id: "u-1" }), "user:u-1");
  assert.equal(attemptKey("lion-2", { id: "u-1" }), "user:u-1", "the name does not matter once there is an account");
  assert.match(attemptKey("lion"), /^login:[0-9a-f]+$/, "a name is counted under its digest");
  assert.equal(attemptKey("lion", null), attemptKey("lion"));
  assert.notEqual(attemptKey("lion-2"), attemptKey("lion"), "another name, another count");
  assert.notEqual(attemptKey("user:u-1"), attemptKey("whatever", { id: "u-1" }), "a login that looks like an account key is still a name");
  // The counts they stand for are separate.
  const [account, name] = [attemptKey("lion", { id: "u-9" }), attemptKey("lion")];
  clearLoginAttempts(account);
  clearLoginAttempts(name);
  for (let attempt = 0; attempt < 3; attempt += 1) recordFailedLogin(account, options(0));
  assert.equal(checkLoginAttempt(account, options(0)).allowed, false);
  assert.equal(checkLoginAttempt(name, options(0)).allowed, true);
});

test("a name is counted under a key of one size, however long the name, and a name cannot spell another count's key", () => {
  const long = "x".repeat(1_000_000);
  const keys = guessKeys(long, null, "203.0.113.7").map(({ key }) => key);
  assert.ok(keys.every((key) => key.length < 100), `${keys.map((key) => key.length)}`);
  assert.notEqual(attemptKey(long), attemptKey(`${long}y`));
  // The visitor's count of one name and everybody's count of another were once the same text.
  assert.notEqual(guessKeys("lion", null, "203.0.113.7")[0].key, guessKeys("lion@203.0.113.7", null, "198.51.100.20")[1].key);
});

test("counts whose window has passed are forgotten as others are recorded, once a window, without waiting for the sweep", () => {
  forgetExpiredLoginAttempts({ now: () => Infinity }); // every window has passed: nothing is counted
  const counted = () => forgetExpiredLoginAttempts({ windowMs: Infinity }); // a window that never passes: this only counts
  const start = 7_000_000_000; // far from every other time in this file
  recordFailedLogin("sweep-a", options(start));
  recordFailedLogin("sweep-b", options(start + 100));
  assert.equal(counted(), 2);
  recordFailedLogin("sweep-b", options(start + 900));
  assert.equal(counted(), 2, "within a window of the last look nothing is looked through");
  recordFailedLogin("sweep-c", options(start + 1000));
  assert.equal(counted(), 2, "a window on, the first is forgotten: the second, whose window still runs, and the new one are left");
  assert.equal(checkLoginAttempt("sweep-b", options(start + 1000)).allowed, true);
  recordFailedLogin("sweep-d", options(start + 1500));
  assert.equal(counted(), 3, "half a window after that look the second, whose window has passed, is still kept: one look a window");
  for (const key of ["sweep-a", "sweep-b", "sweep-c", "sweep-d"]) clearLoginAttempts(key);
});

test("names nobody holds are counted up to a number of counts and no further, and an account's guesses are counted all the same", () => {
  forgetExpiredLoginAttempts({ now: () => Infinity }); // every window has passed: nothing is counted
  const counted = () => forgetExpiredLoginAttempts({ windowMs: Infinity }); // a window that never passes: this only counts
  const start = 9_000_000_000, at = options(start); // far from every other time in this file
  const nobody = (n) => guessKeys(`nobody-${n}`, null, "203.0.113.7");
  for (let n = 0; n < 15_000; n += 1) recordAttempts(nobody(n), at);
  assert.equal(counted(), 20_000, "two counts a name, and twenty thousand counts in all");
  for (let n = 0; n < 5; n += 1) recordAttempts(nobody(14_999), at);
  assert.equal(checkAttempts(nobody(14_999), at).allowed, true, "a name past that number is not counted: there is no account behind it to guard");
  for (let n = 0; n < 2; n += 1) recordAttempts(nobody(0), at);
  assert.equal(checkAttempts(nobody(0), at).allowed, false, "a name that has its counts goes on being counted");
  const account = guessKeys("lion", { id: "u-many" }, "203.0.113.7");
  for (let n = 0; n < 3; n += 1) recordAttempts(account, at);
  assert.equal(checkAttempts(account, at).allowed, false, "and so does an account, whose counts are not names somebody made up");
  assert.equal(counted(), 20_002);
  recordAttempts(nobody(14_999), options(start + 1000));
  assert.equal(counted(), 2, "a window on, the old counts are forgotten and a name is counted again");
  forgetExpiredLoginAttempts({ now: () => Infinity });
});

// A guess at an account is counted twice: for the visitor who made it, and for the account whoever asks.

test("a guess is counted for the visitor and for everybody: under the account, or under the name when it names nobody", () => {
  const [visitor, account, ...rest] = guessKeys("lion", { id: "u-1" }, "203.0.113.7");
  assert.deepEqual([visitor.key, account.key, rest.length], ["user:u-1@203.0.113.7", "user:u-1", 0]);
  assert.equal(visitor.limit, undefined, "the visitor's count has the small limit");
  assert.equal(account.limit, 100, "the account's, ten times as many");
  assert.equal(guessKeys("lion-2", { id: "u-1" }, "203.0.113.7")[0].key, visitor.key, "the name does not matter once there is an account");
  assert.notEqual(guessKeys("lion", { id: "u-1" }, "198.51.100.20")[0].key, visitor.key, "another visitor has a count of their own");
  const nobody = guessKeys("lion", null, "203.0.113.7");
  assert.deepEqual(nobody.map(({ key }) => key), [`${attemptKey("lion")}@203.0.113.7`, attemptKey("lion")], "a name nobody holds is counted the same way");
  assert.deepEqual(nobody.map(({ limit }) => limit), [visitor.limit, account.limit], "with the same limits: the count does not say which it is");
});

test("a guess is recorded under every count, and either one used up says later", () => {
  const stranger = [{ key: "pair:stranger" }, { key: "pair:account", limit: 5 }];
  const owner = [{ key: "pair:owner" }, { key: "pair:account", limit: 5 }];
  clearAttempts([...stranger, ...owner]);
  for (let guess = 0; guess < 3; guess += 1) recordAttempts(stranger, options(0));
  assert.equal(checkAttempts(stranger, options(0)).allowed, false, "the visitor's count is used up");
  assert.equal(checkAttempts(owner, options(0)).allowed, true, "the account's is not, and the owner's own is empty");
  for (let guess = 0; guess < 2; guess += 1) recordAttempts(owner, options(0));
  assert.equal(checkAttempts(owner, options(0)).allowed, false, "five from two visitors: the account's count is used up");
});

test("the wait is the longest of the counts that say later", () => {
  const keys = [{ key: "wait:visitor" }, { key: "wait:account", limit: 4 }];
  clearAttempts(keys);
  recordAttempts([keys[1]], options(0));
  for (let guess = 0; guess < 3; guess += 1) recordAttempts(keys, options(600));
  // The visitor's window began at 600 and the account's at 0: at 900 one has 700ms left and the other 100ms.
  assert.deepEqual(checkAttempts(keys, options(900)), { allowed: false, retryAfterSeconds: 1 });
  assert.deepEqual(checkAttempts(keys, options(1000)), { allowed: false, retryAfterSeconds: 1 }, "the account's window is over, the visitor's is not");
  assert.deepEqual(checkAttempts(keys, options(1600)), { allowed: true, retryAfterSeconds: 0 });
});

test("the right password clears every count the guesses went to", () => {
  const keys = [{ key: "clear:visitor" }, { key: "clear:account", limit: 3 }];
  clearAttempts(keys);
  for (let guess = 0; guess < 3; guess += 1) recordAttempts(keys, options(0));
  assert.equal(checkAttempts(keys, options(0)).allowed, false);
  clearAttempts(keys);
  for (const { key } of keys) assert.equal(checkLoginAttempt(key, options(0, { limit: 1 })).allowed, true, key);
});

// The limits are settings. One that is not a number is the default, not a comparison with NaN.

test("a sign-in limit that is not a number leaves the default standing", () => {
  const script = `
    import { checkLoginAttempt, recordFailedLogin } from "./server/auth/rate-limit.mjs";
    const at = { now: () => 0 };
    recordFailedLogin("typo", at);
    const afterOne = checkLoginAttempt("typo", at).allowed;
    for (let guess = 1; guess < 10; guess += 1) recordFailedLogin("typo", at);
    const afterTen = checkLoginAttempt("typo", at);
    const later = checkLoginAttempt("typo", { now: () => 15 * 60 * 1000 }).allowed;
    console.log(JSON.stringify([afterOne, afterTen.allowed, afterTen.retryAfterSeconds, later]));
  `;
  const env = { ...process.env, LOGIN_ATTEMPT_LIMIT: "ten", LOGIN_ATTEMPT_WINDOW_MS: "a quarter of an hour" };
  // The script names the module from the repository's root, wherever the tests were started from.
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  assert.deepEqual(JSON.parse(out.trim().split("\n").pop()), [true, false, 900, true], "one guess is allowed for, ten are not, and the wait ends");
});
