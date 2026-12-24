/**
 * Two things a coach's save of a team is held to whatever the roster says: it names the copy of the team
 * it was made from, and it keeps the team's race. An administrator's save is the repair path and is held
 * to neither.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { callApi, seedCoach, seedTeam, teamRow, withApiDatabase } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
const PLAYERS = [{ id: "a", rowIndex: 0 }];
const body = (extra = {}, slug = "teams/human") => ({ name: "Lions", baseTeamSlug: slug, roster: { teamSlug: slug, treasury: 100, players: PLAYERS }, ...extra });
const refusal = (answer) => [answer.status, answer.body.error?.code, answer.body.error?.params];
const asCoach = (id, coach, sent) => callApi("PATCH", `/api/teams/${id}`, { token: coach.token, body: sent });
const asAdmin = (id, boss, sent) => callApi("PATCH", `/api/admin/teams/${id}`, { token: boss.token, body: sent });
/** What a save would change of the row. */
const written = async (client, id) => {
  const row = await teamRow(client, id);
  return [row.revision, row.base_team_slug, row.roster, row.updated_at.getTime()];
};

test("a coach's save names the copy of the team it was made from: without a revision nothing is written", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "ts-lion");
  const id = await seedTeam(client, coach.id, { roster: { players: PLAYERS } });
  const before = await written(client, id);
  for (const revision of [undefined, null, "1", 1.5, true, {}]) {
    const sent = revision === undefined ? body() : body({ revision });
    assert.deepEqual(refusal(await asCoach(id, coach, sent)), [400, "FIELD_INVALID", { field: "revision" }], `revision ${JSON.stringify(revision)}`);
  }
  assert.deepEqual(await written(client, id), before);
  const saved = await asCoach(id, coach, body({ revision: 1 }));
  assert.deepEqual([saved.status, saved.body.team.revision], [200, 2], "with the revision the team has, it is saved");
  const stale = await asCoach(id, coach, body({ revision: 1 }));
  assert.deepEqual([stale.status, stale.body.error.code, stale.body.team.revision], [409, "TEAM_SAVED_ELSEWHERE", 2], "and with an older one, refused with the team as it stands");
}));

test("an administrator's save needs no revision, as before", db, () => withApiDatabase(async ({ client }) => {
  const [coach, boss] = [await seedCoach(client, "ts-wolf"), await seedCoach(client, "ts-regent", { admin: true })];
  const id = await seedTeam(client, coach.id, { roster: { players: PLAYERS } });
  const saved = await asAdmin(id, boss, body());
  assert.deepEqual([saved.status, saved.body.team.revision], [200, 2]);
}));

test("a coach's save keeps the team's race, and an administrator's may change it", db, () => withApiDatabase(async ({ client }) => {
  const [coach, boss] = [await seedCoach(client, "ts-fox"), await seedCoach(client, "ts-warden", { admin: true })];
  const id = await seedTeam(client, coach.id, { roster: { players: PLAYERS } });
  const before = await written(client, id);
  assert.deepEqual(refusal(await asCoach(id, coach, body({ revision: 1 }, "teams/amazon"))), [409, "TEAM_RACE_FIXED", {}]);
  assert.deepEqual(await written(client, id), before, "nothing is written");
  const stale = await asCoach(id, coach, body({ revision: 7 }, "teams/amazon"));
  assert.deepEqual([stale.status, stale.body.error.code], [409, "TEAM_SAVED_ELSEWHERE"], "a copy that is out of date hears that first");
  assert.equal((await asCoach(id, coach, body({ revision: 1 }))).status, 200, "the same race is a save like any other");
  const changed = await asAdmin(id, boss, body({ revision: 2 }, "teams/amazon"));
  assert.deepEqual([changed.status, changed.body.team.baseTeamSlug], [200, "teams/amazon"], "the repair path");
}));
