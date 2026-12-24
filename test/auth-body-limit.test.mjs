/**
 * The two doors a visitor without a session can knock on, sign-in and registration, read a few short fields.
 * A body larger than that is refused as it arrives, before anything is looked up, counted or worked out.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { callApi, seedCoach, withApiDatabase } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
const LONG = "x".repeat(20_000);
const verdict = (answer) => [answer.status, answer.body?.error?.code, answer.body?.error?.params];
const signIn = (login, password) => callApi("POST", "/api/auth/login", { body: { login, password }, address: "203.0.113.7" });
const TOO_LARGE = [413, "BODY_TOO_LARGE", { limitKb: 16 }];

test("a sign-in larger than a sign-in can be is refused, and is not a guess", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "bl-lion");
  for (let n = 0; n < 12; n += 1) assert.deepEqual(verdict(await signIn(coach.login, LONG)), TOO_LARGE, `the password, ${n + 1}`);
  assert.deepEqual(verdict(await signIn(LONG, "whatever")), TOO_LARGE, "the name");
  assert.equal((await signIn(coach.login, coach.password)).status, 200, "twelve of them, and the account is still open to its coach");
  assert.equal((await signIn(coach.login, "y".repeat(2_000))).status, 401, "a long password that fits is a wrong password like any other");
}));

test("so is a registration", db, () => withApiDatabase(async ({ client }) => {
  const register = (fields) => callApi("POST", "/api/auth/register", { body: { login: "bl-newcomer", password: "long-enough", telegram: "@coach", ...fields }, address: "203.0.113.7" });
  assert.deepEqual(verdict(await register({ password: LONG })), TOO_LARGE);
  assert.deepEqual(verdict(await register({ telegram: LONG })), TOO_LARGE);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM users WHERE login = 'bl-newcomer'")).rows[0].n, 0);
  assert.equal((await register({})).status, 201, "and one that fits makes the account");
}));

test("a limit for every body that is not a number leaves both limits standing", () => {
  const script = `
    import { readJson } from "./server/http/responses.mjs";
    const body = (bytes) => Object.assign((async function* () { yield Buffer.from(JSON.stringify({ a: "x".repeat(bytes) })); })(), { pause() {} });
    const verdict = (reading) => reading.then(() => "read", (error) => [error.status, error.code, error.params]);
    console.log(JSON.stringify([
      await verdict(readJson(body(20_000), { limitBytes: 16 * 1024 })),
      await verdict(readJson(body(4 * 1024 * 1024))),
      await verdict(readJson(body(20_000))),
    ]));
  `;
  const env = { ...process.env, MAX_REQUEST_BODY_BYTES: "three megabytes" };
  // The script names the module from the repository's root, wherever the tests were started from.
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  assert.deepEqual(JSON.parse(out.trim().split("\n").pop()), [[413, "BODY_TOO_LARGE", { limitKb: 16 }], [413, "BODY_TOO_LARGE", { limitKb: 3072 }], "read"],
    "a sign-in's, every body's, and a body within both");
});
