import test, { mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readdir, readFile } from "node:fs/promises";

import { hashPassword, hashPasswordQueued, verifyPassword, verifyPasswordQueued } from "../server/auth/session.mjs";
import { callApi, seedCoach, withApiDatabase } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
const SALT = "00112233445566778899aabbccddeeff";
/** What stands in for a worked-out key where a test finishes the work itself. */
const KEY = Buffer.alloc(64, 7);

/**
 * `crypto.scrypt` replaced by a list of the work asked for: nothing is worked out until the test says so
 * (`finish`), which is how the order and the number at work can be seen at all.
 */
function heldScrypt() {
  const asked = [];
  const stub = mock.method(crypto, "scrypt", (password, _salt, _length, done) => { asked.push({ password, done }); });
  return { asked, restore: () => stub.mock.restore() };
}

/** Lets what a finished piece of work wakes up run. */
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

test("a queued hash is the synchronous one, and each verifies the other's", async () => {
  assert.equal(await hashPasswordQueued("long-enough", SALT), hashPassword("long-enough", SALT));
  const [queued, plain] = [await hashPasswordQueued("long-enough"), hashPassword("long-enough")];
  assert.match(queued, /^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);
  assert.notEqual(queued, plain, "each has a salt of its own");
  assert.equal(verifyPassword("long-enough", queued), true);
  assert.equal(await verifyPasswordQueued("long-enough", plain), true);
  assert.equal(await verifyPasswordQueued("long-enough!", plain), false);
});

test("what is stored and is no hash is a wrong password, and costs no work", async () => {
  const held = heldScrypt();
  try {
    for (const stored of [undefined, "", "long-enough", "bcrypt:aa:bb", "scrypt:aa", "scrypt::bb"]) {
      assert.equal(await verifyPasswordQueued("long-enough", stored), false, String(stored));
    }
    assert.equal(held.asked.length, 0);
  } finally {
    held.restore();
  }
});

test("a stored hash of another length is a wrong password, not an error", async () => {
  const short = `scrypt:${SALT}:abcd`;
  assert.equal(verifyPassword("long-enough", short), false);
  assert.equal(await verifyPasswordQueued("long-enough", short), false);
});

test("no more than two passwords are worked out at a time, and the rest take their turn in the order they came", async () => {
  const held = heldScrypt();
  try {
    const hashes = [1, 2, 3, 4, 5].map((n) => hashPasswordQueued(`password-${n}`, SALT));
    assert.deepEqual(held.asked.map(({ password }) => password), ["password-1", "password-2"]);
    held.asked[1].done(null, KEY);
    await settle();
    assert.deepEqual(held.asked.map(({ password }) => password), ["password-1", "password-2", "password-3"], "one finished, one more began");
    held.asked[0].done(null, KEY);
    held.asked[2].done(null, KEY);
    await settle();
    assert.equal(held.asked.length, 5);
    held.asked[3].done(null, KEY);
    held.asked[4].done(null, KEY);
    assert.deepEqual(await Promise.all(hashes), Array(5).fill(`scrypt:${SALT}:${KEY.toString("hex")}`));
  } finally {
    held.restore();
  }
});

test("a password whose work fails is an error for the one who asked, and gives its place to the next", async () => {
  const held = heldScrypt();
  try {
    const [first, second, third] = [1, 2, 3].map((n) => verifyPasswordQueued(`password-${n}`, `scrypt:${SALT}:${KEY.toString("hex")}`));
    held.asked[0].done(new Error("out of memory"));
    await assert.rejects(first, /out of memory/);
    assert.equal(held.asked.length, 3, "the third began");
    held.asked[1].done(null, KEY);
    held.asked[2].done(null, Buffer.alloc(64, 8));
    assert.deepEqual(await Promise.all([second, third]), [true, false]);
  } finally {
    held.restore();
  }
});

test("work that cannot even begin is an error for the one who asked, and takes nobody's turn", async () => {
  const refusing = mock.method(crypto, "scrypt", () => { throw new TypeError("not a password"); });
  try {
    for (const n of [1, 2, 3]) await assert.rejects(hashPasswordQueued(`password-${n}`, SALT), /not a password/);
  } finally {
    refusing.mock.restore();
  }
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, 2000, "still waiting"); });
  try {
    assert.equal(await Promise.race([hashPasswordQueued("long-enough", SALT), late]), hashPassword("long-enough", SALT));
  } finally {
    clearTimeout(timer);
  }
});

test("no request handler works a password out on the thread that answers requests", async () => {
  const routes = new URL("../server/routes/", import.meta.url);
  const names = (await readdir(routes)).filter((name) => name.endsWith(".mjs"));
  assert.ok(names.includes("auth.mjs") && names.includes("account.mjs"));
  for (const name of names) {
    const source = await readFile(new URL(name, routes), "utf8");
    assert.doesNotMatch(source, /\b(?:hashPassword|verifyPassword|scryptSync)\b/, `${name} names a synchronous one`);
  }
});

// Counted before it is verified: requests that arrive together cannot all get past the limit while the
// first of them is still being worked out.

/** How many of `answers` have each status. */
const tally = (answers) => Object.fromEntries([...new Set(answers.map(({ status }) => status))].sort().map((status) => [status, answers.filter((a) => a.status === status).length]));
const together = (count, ask) => Promise.all(Array.from({ length: count }, (_, n) => ask(n)));

test("thirty wrong sign-ins at once: ten passwords are worked out and twenty are told to wait", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "pq-lion");
  const [queued, plain] = [mock.method(crypto, "scrypt"), mock.method(crypto, "scryptSync")];
  try {
    const answers = await together(30, (n) => callApi("POST", "/api/auth/login", { body: { login: coach.login, password: `guess-${n}` } }));
    assert.deepEqual(tally(answers), { 401: 10, 429: 20 });
    assert.deepEqual([queued.mock.callCount(), plain.mock.callCount()], [10, 0], "worked out off the thread that answers, and no more often than the limit");
  } finally {
    queued.mock.restore();
    plain.mock.restore();
  }
  assert.equal((await callApi("POST", "/api/auth/login", { body: { login: coach.login, password: coach.password } })).status, 429, "and the count stands");
}));

test("thirty wrong current passwords at once: ten are worked out and twenty are told to wait", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "pq-wolf");
  const queued = mock.method(crypto, "scrypt");
  try {
    const answers = await together(30, (n) => callApi("PATCH", "/api/auth/profile", { token: coach.token, body: { password: "brand-new-pw", currentPassword: `guess-${n}` } }));
    assert.deepEqual(tally(answers), { 403: 10, 429: 20 });
    assert.equal(queued.mock.callCount(), 10);
  } finally {
    queued.mock.restore();
  }
}));

test("the right password among wrong ones signs in, and what it is worked out with is the queue", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "pq-fox");
  const plain = mock.method(crypto, "scryptSync");
  try {
    const answers = await together(5, (n) => callApi("POST", "/api/auth/login", { body: { login: coach.login, password: n === 2 ? coach.password : `guess-${n}` } }));
    assert.deepEqual(answers.map(({ status }) => status), [401, 401, 200, 401, 401]);
    assert.equal(plain.mock.callCount(), 0);
  } finally {
    plain.mock.restore();
  }
}));
