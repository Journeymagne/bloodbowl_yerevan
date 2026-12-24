import test from "node:test";
import assert from "node:assert/strict";

import { callApi, loggingErrors, seedCoach, seedTeam, withApiDatabase } from "./helpers/api-db.mjs";
import { lockRow, scratchSkip, withForcedOverlap } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
const build = (name) => ({ name, baseTeamSlug: "teams/human", roster: { teamSlug: "teams/human", treasury: 100, players: [] } });
const create = (token, name = "Cubs") => callApi("POST", "/api/teams", { token, body: build(name) });
const refusal = (answer) => [answer.status, answer.body?.error?.code, answer.body?.error?.params];
const tooMany = [409, "TOO_MANY_DRAFT_TEAMS", { limit: 12 }];
const answers = (results) => results.map((result) => { if (result.status === "rejected") throw result.reason; return result.value; });
const teamsOf = async (client, userId) => (await client.query("SELECT count(*)::int AS n FROM saved_teams WHERE user_id = $1", [userId])).rows[0].n;
/** `count` teams of `owner` still being built, as the site stores them. */
async function seedDrafts(client, owner, count) {
  const ids = [];
  for (let n = 0; n < count; n += 1) ids.push(await seedTeam(client, owner.id, { name: `Draft ${n}`, stage: "draft", players: 0 }));
  return ids;
}

test("a coach builds twelve teams at a time: the thirteenth is refused and makes nothing, until one of the twelve is deleted", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "lion");
  const [first] = await seedDrafts(client, coach, 11);
  assert.equal((await create(coach.token, "Twelfth")).status, 201);
  assert.deepEqual(refusal(await create(coach.token, "Thirteenth")), tooMany);
  assert.equal(await teamsOf(client, coach.id), 12);
  assert.equal((await callApi("DELETE", `/api/teams/${first}`, { token: coach.token })).status, 200);
  assert.equal((await create(coach.token, "Thirteenth")).status, 201);
}));

test("only the teams still being built are counted: a coach with any number of teams that play starts a new one", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "lion");
  for (let n = 0; n < 15; n += 1) await seedTeam(client, coach.id, { name: `Veteran ${n}`, players: 0 });
  assert.equal((await create(coach.token)).status, 201);
}));

test("an administrator is not held to the limit, in his own teams or in the one he makes for a coach who has twelve", db, () => withApiDatabase(async ({ client }) => {
  const boss = await seedCoach(client, "boss", { admin: true }), coach = await seedCoach(client, "lion");
  await seedDrafts(client, boss, 12);
  await seedDrafts(client, coach, 12);
  assert.equal((await create(boss.token)).status, 201);
  assert.equal((await callApi("POST", `/api/admin/users/${coach.id}/teams`, { token: boss.token, body: build("Gift") })).status, 201);
  assert.deepEqual(refusal(await create(coach.token)), tooMany, "the coach himself is");
}));

test("two creates at once, one team short of the limit: one makes the twelfth and the other is refused", db, () => withApiDatabase(async ({ client, url }) => {
  const coach = await seedCoach(client, "lion");
  await seedDrafts(client, coach, 11);
  const results = answers(await withForcedOverlap(url, { lock: lockRow("users", coach.id), waiting: 2 },
    [() => create(coach.token, "One"), () => create(coach.token, "Other")]));
  assert.deepEqual(results.map((answer) => answer.status).sort(), [201, 409]);
  assert.equal(await teamsOf(client, coach.id), 12);
}));

test("a coach who is gone by the time the create gets its turn is not signed in: 401, and no team", db, () => withApiDatabase(async ({ client, url }) => {
  const coach = await seedCoach(client, "lion");
  // The lock is the deletion itself: the create has been let in (the session was there) and queues on the row it is about to lose.
  const { result } = await loggingErrors(() => withForcedOverlap(url, { lock: ["DELETE FROM users WHERE id = $1", [coach.id]], waiting: 1 }, [() => create(coach.token)]));
  const [answer] = answers(result);
  assert.deepEqual([answer.status, answer.body.error.code], [401, "NOT_AUTHORIZED"]);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM saved_teams")).rows[0].n, 0);
}));
