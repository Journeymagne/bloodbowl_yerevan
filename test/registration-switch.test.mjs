import test from "node:test";
import assert from "node:assert/strict";

import { callApi, seedCoach, withApiDatabase } from "./helpers/api-db.mjs";
import { runMigration, scratchSkip, withScratchDatabase } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };

const logins = async (client) => (await client.query("SELECT login FROM users ORDER BY login")).rows.map((row) => row.login);
const sessions = async (client) => (await client.query("SELECT count(*)::int AS n FROM sessions")).rows[0].n;
const isOpen = async () => (await callApi("GET", "/api/auth/registration")).body;
const register = (login, password = "long-enough") => callApi("POST", "/api/auth/register", { body: { login, password, telegram: `@${login}` } });
const move = (token, body) => callApi("PATCH", "/api/admin/registration", { token, body });

test("025: the switch is one row that says open, and there is no second row and no way to unmark the first", db, async () => {
  await withScratchDatabase(async ({ client }) => {
    await runMigration(client, "025_registration_switch.sql");
    assert.deepEqual((await client.query("SELECT only_row, coach_registration_open FROM site_settings")).rows,
      [{ only_row: true, coach_registration_open: true }]);
    await assert.rejects(client.query("INSERT INTO site_settings DEFAULT VALUES"), { code: "23505" });
    await assert.rejects(client.query("INSERT INTO site_settings (only_row) VALUES (false)"), { code: "23514" });
    await assert.rejects(client.query("UPDATE site_settings SET coach_registration_open = NULL"), { code: "23502" });
  }, { through: "024_season_format.sql" });
});

test("registration is open on a site whose switch nobody touched, and a guest may ask and register", db, () => withApiDatabase(async ({ client }) => {
  const asked = await callApi("GET", "/api/auth/registration");
  assert.deepEqual([asked.status, asked.body], [200, { open: true }]);
  const joined = await register("sw-heron");
  assert.deepEqual([joined.status, joined.body.user.login], [201, "sw-heron"]);
  assert.deepEqual(await logins(client), ["sw-heron"]);
}));

test("only an administrator moves the switch, and only to true or false", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "sw-boss", { admin: true }), coach = await seedCoach(client, "sw-coach");

  assert.deepEqual([(await move(undefined, { open: false })).status, (await move(undefined, { open: false })).body.error.code], [401, "NOT_AUTHORIZED"]);
  const refused = await move(coach.token, { open: false });
  assert.deepEqual([refused.status, refused.body.error.code], [403, "ADMIN_REQUIRED"]);
  assert.deepEqual(await isOpen(), { open: true }, "neither of them closed it");

  for (const body of [{}, { open: "false" }, { open: 0 }, { open: null }, { closed: true }]) {
    const answer = await move(boss.token, body);
    assert.deepEqual([answer.status, answer.body.error.code, answer.body.error.params], [400, "FIELD_INVALID", { field: "open" }], JSON.stringify(body));
  }
  assert.deepEqual(await isOpen(), { open: true }, "a value that is no boolean closes nothing");

  const closed = await move(boss.token, { open: false });
  assert.deepEqual([closed.status, closed.body], [200, { open: false }]);
  assert.deepEqual(await isOpen(), { open: false });
  assert.deepEqual((await move(boss.token, { open: false })).body, { open: false }, "closing a closed site is not an error");
  assert.deepEqual((await move(boss.token, { open: true })).body, { open: true });
  assert.deepEqual(await isOpen(), { open: true });
  assert.equal((await client.query("SELECT count(*)::int AS n FROM site_settings")).rows[0].n, 1, "the switch is still one row");
}));

test("the coaches' list tells an administrator where the switch stands", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "sw-boss", { admin: true });
  const list = () => callApi("GET", "/api/admin/users", { token: boss.token });
  const open = await list();
  assert.deepEqual([open.status, open.body.registrationOpen, open.body.users.map((user) => user.login)], [200, true, ["sw-boss"]]);
  await move(boss.token, { open: false });
  assert.equal((await list()).body.registrationOpen, false);
}));

test("a closed site refuses a registration before it reads it, creates nobody, and takes it once reopened", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "sw-boss", { admin: true }), coach = await seedCoach(client, "sw-coach");
  assert.deepEqual((await move(boss.token, { open: false })).body, { open: false });
  const before = { logins: await logins(client), sessions: await sessions(client) };

  const refused = await register("sw-newcomer");
  assert.deepEqual([refused.status, refused.body.error.code], [403, "REGISTRATION_CLOSED"]);
  assert.equal((await register("x", "y")).body.error.code, "REGISTRATION_CLOSED", "what is wrong with the form is not said to a closed door");
  assert.equal((await register("sw-coach")).body.error.code, "REGISTRATION_CLOSED", "nor whether a login is taken");
  assert.deepEqual({ logins: await logins(client), sessions: await sessions(client) }, before, "no account and no session came of it");

  const signedIn = await callApi("POST", "/api/auth/login", { body: { login: coach.login, password: coach.password } });
  assert.equal(signedIn.status, 200, "a coach who has an account still signs in");

  await move(boss.token, { open: true });
  assert.equal((await register("sw-newcomer")).status, 201);
  assert.deepEqual(await logins(client), ["sw-boss", "sw-coach", "sw-newcomer"]);
}));

test("an administrator makes a coach with a team while registration is closed", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "sw-boss", { admin: true });
  assert.deepEqual((await move(boss.token, { open: false })).body, { open: false });
  const made = await callApi("POST", "/api/admin/coaches", {
    token: boss.token, body: { login: "sw-invited", telegram: "@sw_invited", teamName: "Invited XI", baseTeamSlug: "teams/human" },
  });
  assert.deepEqual([made.status, made.body.user.login, made.body.team.name], [201, "sw-invited", "Invited XI"]);
  const signedIn = await callApi("POST", "/api/auth/login", { body: { login: "sw-invited", password: made.body.password } });
  assert.equal(signedIn.status, 200, "and the coach signs in with the password the administrator was given");
}));

test("a site whose settings row is gone reads as open, and the switch writes the row back", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "sw-boss", { admin: true });
  await client.query("DELETE FROM site_settings");

  assert.deepEqual(await isOpen(), { open: true }, "no row is the site before anyone moved the switch");
  assert.equal((await register("sw-heron")).status, 201);
  const listed = await callApi("GET", "/api/admin/users", { token: boss.token });
  assert.deepEqual([listed.status, listed.body.registrationOpen], [200, true]);

  assert.deepEqual((await move(boss.token, { open: false })).body, { open: false });
  assert.deepEqual((await client.query("SELECT only_row, coach_registration_open FROM site_settings")).rows,
    [{ only_row: true, coach_registration_open: false }]);
  assert.equal((await register("sw-late")).body.error.code, "REGISTRATION_CLOSED");
}));
