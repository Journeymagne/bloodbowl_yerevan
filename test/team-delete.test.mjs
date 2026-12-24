import test from "node:test";
import assert from "node:assert/strict";

import { ensureActiveSeason } from "../server/season/store.mjs";
import { callApi, seedCoach, seedTeam, teamRow, withApiDatabase } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
const verdict = (answer) => [answer.status, answer.body?.error?.code];
const remove = (teamId, coach) => callApi("DELETE", `/api/teams/${teamId}`, { token: coach.token });
const removeAsAdmin = (teamId, boss) => callApi("DELETE", `/api/admin/teams/${teamId}`, { token: boss.token });

/** `run` with the server's errors kept off the test's output, and counted: a refusal logs none. */
async function countingErrors(run) {
  const said = [];
  const original = console.error;
  console.error = (...line) => { said.push(line); };
  try {
    await run();
  } finally {
    console.error = original;
  }
  return said.length;
}

/** The team in a season: an entry of the running one. */
async function enter(client, teamId, ownerId) {
  const season = await ensureActiveSeason();
  await client.query("INSERT INTO season_entries (season_id, user_id, saved_team_id) VALUES ($1, $2, $3)", [season.id, ownerId, teamId]);
}

/** A transfer from Coach's Safe to the team, as a draft that is funded for a new season has one. */
async function fund(client, teamId, ownerId) {
  const season = await ensureActiveSeason();
  await client.query("INSERT INTO coach_funds (owner_id, season_id, team_id, kind, amount) VALUES ($1, $2, $3, 'new', -50)", [ownerId, season.id, teamId]);
}

test("a coach deletes a team of theirs, and only the first time", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "td-lion");
  const teamId = await seedTeam(client, coach.id);
  const deleted = await remove(teamId, coach);
  assert.deepEqual([deleted.status, deleted.body], [200, { ok: true }]);
  assert.equal(await teamRow(client, teamId), undefined);
  assert.deepEqual(verdict(await remove(teamId, coach)), [404, "TEAM_NOT_FOUND"], "it is not there to delete again");
}));

test("a team that is another coach's is not found, whatever its history, and stays", db, () => withApiDatabase(async ({ client }) => {
  const [owner, stranger] = [await seedCoach(client, "td-owner"), await seedCoach(client, "td-stranger")];
  const [plain, entered] = [await seedTeam(client, owner.id), await seedTeam(client, owner.id, { name: "Wolves" })];
  await enter(client, entered, owner.id);
  assert.deepEqual(verdict(await remove(plain, stranger)), [404, "TEAM_NOT_FOUND"]);
  assert.deepEqual(verdict(await remove(entered, stranger)), [404, "TEAM_NOT_FOUND"], "not what its owner would be told");
  assert.deepEqual(verdict(await remove("00000000-0000-4000-8000-000000000000", stranger)), [404, "TEAM_NOT_FOUND"], "nor is one that is nobody's");
  assert.ok(await teamRow(client, plain) && await teamRow(client, entered));
  assert.deepEqual(verdict(await remove(entered, owner)), [409, "TEAM_IN_SEASON_CANNOT_BE_DELETED"], "its owner is told why");
}));

test("a team with a transfer from Coach's Safe is not deleted, by its coach or by an administrator", db, () => withApiDatabase(async ({ client }) => {
  const [coach, boss] = [await seedCoach(client, "td-heron"), await seedCoach(client, "td-regent", { admin: true })];
  const teamId = await seedTeam(client, coach.id, { stage: "draft" });
  await fund(client, teamId, coach.id);
  const logged = await countingErrors(async () => {
    assert.deepEqual(verdict(await remove(teamId, coach)), [409, "TEAM_HAS_COACH_FUNDS"]);
    assert.deepEqual(verdict(await removeAsAdmin(teamId, boss)), [409, "TEAM_HAS_COACH_FUNDS"]);
  });
  assert.equal(logged, 0, "a refusal, not an error in the log");
  assert.ok(await teamRow(client, teamId));
  assert.equal((await client.query("SELECT count(*)::int AS n FROM coach_funds WHERE team_id = $1", [teamId])).rows[0].n, 1);
}));

test("an administrator deletes a coach's team that nothing holds, and is told whose it was", db, () => withApiDatabase(async ({ client }) => {
  const [coach, boss] = [await seedCoach(client, "td-crane"), await seedCoach(client, "td-warden", { admin: true })];
  const teamId = await seedTeam(client, coach.id);
  const deleted = await removeAsAdmin(teamId, boss);
  assert.deepEqual([deleted.status, deleted.body], [200, { ok: true, ownerId: coach.id }]);
  assert.deepEqual(verdict(await removeAsAdmin(teamId, boss)), [404, "TEAM_NOT_FOUND"]);
}));
