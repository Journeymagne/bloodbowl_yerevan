import test from "node:test";
import assert from "node:assert/strict";

import { LOGIN_MAX_LENGTH, PASSWORD_MAX_LENGTH, TELEGRAM_MAX_LENGTH, registrationProblems } from "../src/domain/account.mjs";
import { TEAM_NAME_MAX_LENGTH } from "../server/routes/teams.mjs";
import { callApi, seedCoach, seedTeam, teamRow, withApiDatabase } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
/** A value of exactly `length` characters. */
const of = (length, letter = "a") => letter.repeat(length);
const refusal = (answer) => [answer.status, answer.body?.error?.code, answer.body?.error?.params];
const loginTooLong = [400, "LOGIN_TOO_LONG", { limit: 64 }];
const contactTooLong = [400, "TELEGRAM_TOO_LONG", { limit: 100 }];
const nameTooLong = [400, "TEAM_NAME_TOO_LONG", { limit: 100 }];
const passwordTooLong = [400, "PASSWORD_TOO_LONG", { limit: 1024 }];
const count = async (client, table) => (await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
/** A team as a builder sends it, under `name`. */
const build = (name, revision) => ({ name, baseTeamSlug: "teams/human", ...(revision === undefined ? {} : { revision }),
  roster: { teamSlug: "teams/human", treasury: 100, players: [] } });

test("a login is at most 64 characters, a Telegram contact 100 and a team name 100", () => {
  assert.deepEqual([LOGIN_MAX_LENGTH, TELEGRAM_MAX_LENGTH, TEAM_NAME_MAX_LENGTH], [64, 100, 100]);
});

test("the registration form names a login that is too long, as the server will", () => {
  const form = { telegram: "felstell", password: "abcd", repeat: "abcd" };
  assert.deepEqual(registrationProblems({ ...form, login: ` ${of(64)} ` }), {}, "64 characters between spaces is a login");
  assert.deepEqual(registrationProblems({ ...form, login: of(65) }), { login: "LOGIN_TOO_LONG" });
});

test("a password is at most 1024 characters, and the registration form names one that is longer, as the server will", () => {
  assert.equal(PASSWORD_MAX_LENGTH, 1024);
  const form = { login: "yury", telegram: "felstell" };
  assert.deepEqual(registrationProblems({ ...form, password: of(1024), repeat: of(1024) }), {});
  assert.deepEqual(registrationProblems({ ...form, password: of(1025), repeat: of(1025) }), { password: "PASSWORD_TOO_LONG" });
});

test("a password of 1024 characters is taken at registration, in the settings and from an administrator, and signs in; one of 1025 is taken by none", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "boss", { admin: true }), coach = await seedCoach(client, "lion");
  // The longest a password travels: a character JSON spells in six bytes, 1024 times.
  const longest = of(1024, "\u0001"), another = of(1024, "\u0002");
  const signIn = (login, password) => callApi("POST", "/api/auth/login", { body: { login, password } });
  const register = (password) => callApi("POST", "/api/auth/register", { body: { login: "newcomer", password, telegram: "@newcomer" } });
  assert.deepEqual(refusal(await register(of(1025))), passwordTooLong);
  assert.equal((await register(longest)).status, 201);
  assert.equal((await signIn("newcomer", longest)).status, 200, "what registration took, a sign-in carries");
  const change = (password) => callApi("PATCH", "/api/auth/profile", { token: coach.token, body: { password, currentPassword: coach.password } });
  assert.deepEqual(refusal(await change(of(1025))), passwordTooLong);
  assert.equal((await signIn(coach.login, coach.password)).status, 200, "a refusal changes nothing");
  assert.equal((await change(longest)).status, 200);
  assert.equal((await signIn(coach.login, longest)).status, 200, "and what the settings took");
  const set = (password) => callApi("PATCH", `/api/admin/users/${coach.id}`, { token: boss.token, body: { password } });
  assert.deepEqual(refusal(await set(of(1025))), passwordTooLong);
  assert.equal((await set(another)).status, 200);
  assert.equal((await signIn(coach.login, another)).status, 200, "and what an administrator set");
}));

test("a registration takes a login of 64 characters and a contact of 100, and neither a character longer", db, () => withApiDatabase(async ({ client }) => {
  const register = (body) => callApi("POST", "/api/auth/register", { body: { login: "newcomer", password: "long-enough", telegram: "@newcomer", ...body } });
  const taken = await register({ login: ` ${of(64)} `, telegram: ` ${of(100, "t")} ` });
  assert.equal(taken.status, 201);
  assert.deepEqual([taken.body.user.login.length, taken.body.user.telegram.length], [64, 100], "measured as they are stored: trimmed");
  assert.deepEqual(refusal(await register({ login: of(65, "b") })), loginTooLong);
  assert.deepEqual(refusal(await register({ telegram: of(101, "t") })), contactTooLong);
  assert.equal(await count(client, "users"), 1, "a refused registration makes no account");
}));

test("a coach changes the login to 64 characters and the contact to 100, and neither to a character longer", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "lion");
  const change = (body) => callApi("PATCH", "/api/auth/profile", { token: coach.token, body });
  assert.equal((await change({ login: of(64) })).status, 200);
  assert.deepEqual(refusal(await change({ login: of(65) })), loginTooLong);
  assert.equal((await change({ telegram: of(100, "t") })).status, 200);
  assert.deepEqual(refusal(await change({ telegram: of(101, "t") })), contactTooLong);
  const { rows: [row] } = await client.query("SELECT login, telegram FROM users WHERE id = $1", [coach.id]);
  assert.deepEqual([row.login, row.telegram], [of(64), of(100, "t")], "a refusal writes nothing");
}));

test("a coach whose login and contact are longer than the limits, from before there were any, still changes the password and may send both back as they are", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "lion");
  await client.query("UPDATE users SET login = $2, login_key = $2, telegram = $3 WHERE id = $1", [coach.id, of(70), of(150, "t")]);
  const change = (body) => callApi("PATCH", "/api/auth/profile", { token: coach.token, body });
  assert.equal((await change({ password: "another-pw", currentPassword: coach.password })).status, 200, "a body that names neither");
  assert.equal((await change({ login: of(70), telegram: of(150, "t") })).status, 200, "both as they are stored");
  assert.deepEqual(refusal(await change({ login: of(71) })), loginTooLong, "another login over the limit");
  assert.deepEqual(refusal(await change({ telegram: of(151, "t") })), contactTooLong, "another contact over the limit");
  assert.equal((await change({ telegram: "@lion" })).status, 200, "a contact within it");
}));

test("an administrator renames a coach to 64 characters and not to 65; a login longer than that from before the limit is saved as it is", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "boss", { admin: true }), coach = await seedCoach(client, "lion"), elder = await seedCoach(client, "elder");
  await client.query("UPDATE users SET login = $2, login_key = $2 WHERE id = $1", [elder.id, of(70, "e")]);
  const save = (id, body) => callApi("PATCH", `/api/admin/users/${id}`, { token: boss.token, body });
  assert.equal((await save(coach.id, { login: of(64) })).status, 200);
  assert.deepEqual(refusal(await save(coach.id, { login: of(65) })), loginTooLong);
  // «Save» on the coach's page sends the login it shows together with the rights.
  const kept = await save(elder.id, { login: of(70, "e"), isAdmin: true });
  assert.deepEqual([kept.status, kept.body.user.login.length, kept.body.user.isAdmin], [200, 70, true]);
  assert.deepEqual(refusal(await save(elder.id, { login: of(71, "e") })), loginTooLong, "another login over the limit");
}));

test("«+ Coach with a team» takes a login of 64 characters, a contact of 100 and a team name of 100, and none a character longer", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "boss", { admin: true });
  const add = (body) => callApi("POST", "/api/admin/coaches", { token: boss.token,
    body: { login: "newcomer", telegram: "@newcomer", teamName: "Cubs", baseTeamSlug: "teams/human", ...body } });
  const made = await add({ login: of(64), telegram: of(100, "t"), teamName: of(100, "n") });
  assert.equal(made.status, 201);
  assert.deepEqual([made.body.user.login.length, made.body.team.name.length], [64, 100]);
  assert.deepEqual(refusal(await add({ login: of(65) })), loginTooLong);
  assert.deepEqual(refusal(await add({ telegram: of(101, "t") })), contactTooLong);
  assert.deepEqual(refusal(await add({ teamName: of(101, "n") })), nameTooLong);
  assert.deepEqual([await count(client, "users"), await count(client, "saved_teams")], [2, 1], "a refusal makes neither a coach nor a team");
}));

test("a new team's name is at most 100 characters: a coach's own team, and the one an administrator makes for a coach", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "boss", { admin: true }), coach = await seedCoach(client, "lion");
  const own = (name) => callApi("POST", "/api/teams", { token: coach.token, body: build(name) });
  const given = (name) => callApi("POST", `/api/admin/users/${coach.id}/teams`, { token: boss.token, body: build(name) });
  assert.equal((await own(` ${of(100)} `)).status, 201, "measured as it is stored: trimmed");
  assert.deepEqual(refusal(await own(of(101))), nameTooLong);
  assert.equal((await given(of(100, "g"))).status, 201);
  assert.deepEqual(refusal(await given(of(101, "g"))), nameTooLong);
  const { rows } = await client.query("SELECT name FROM saved_teams ORDER BY name");
  assert.deepEqual(rows.map((row) => row.name), [of(100), of(100, "g")], "a refusal makes no team");
}));

test("a team is renamed to 100 characters and not to 101, by its coach and by an administrator, and a refused rename changes nothing", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "boss", { admin: true }), coach = await seedCoach(client, "lion");
  const id = await seedTeam(client, coach.id, { players: 0 });
  const mine = (name, revision) => callApi("PATCH", `/api/teams/${id}`, { token: coach.token, body: build(name, revision) });
  const admins = (name, revision) => callApi("PATCH", `/api/admin/teams/${id}`, { token: boss.token, body: build(name, revision) });
  assert.deepEqual(refusal(await mine(of(101), 1)), nameTooLong);
  assert.deepEqual(refusal(await admins(of(101), 1)), nameTooLong, "the admin's save");
  const untouched = await teamRow(client, id);
  assert.deepEqual([untouched.name, untouched.revision], ["Lions", 1]);
  assert.equal((await mine(of(100), 1)).status, 200);
  assert.equal((await admins(of(100, "g"), 2)).status, 200);
  assert.equal((await teamRow(client, id)).name, of(100, "g"));
}));

test("a team whose name is longer than the limit, from before there was one, is still saved under it; only another name over the limit is refused", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "lion");
  const id = await seedTeam(client, coach.id, { name: of(120), players: 0 });
  const save = (name, revision) => callApi("PATCH", `/api/teams/${id}`, { token: coach.token, body: build(name, revision) });
  const saved = await save(of(120), 1);
  assert.deepEqual([saved.status, saved.body.team.name.length, saved.body.team.revision], [200, 120, 2], "a save of the roster sends the name too");
  assert.deepEqual(refusal(await save(of(121), 2)), nameTooLong);
  assert.equal((await save("Lions", 2)).status, 200, "and a name within the limit is a rename like any other");
}));

test("a rename a stale tab sends is told the team was saved elsewhere before it is told its name is too long", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "lion");
  const id = await seedTeam(client, coach.id, { players: 0 });
  const stale = await callApi("PATCH", `/api/teams/${id}`, { token: coach.token, body: build(of(101), 7) });
  assert.deepEqual([stale.status, stale.body.error.code], [409, "TEAM_SAVED_ELSEWHERE"]);
}));
