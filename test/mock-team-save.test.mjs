import assert from "node:assert/strict";
import test from "node:test";

import { treasuryRoutes } from "../scripts/mock/treasury.mjs";

/*
 * The mock API's save of a team (scripts/mock/treasury.mjs) holds a coach's save to what the server holds it to
 * (`writeSavedTeam`; test/team-save-rules.test.mjs): it names the revision it was made on, and it keeps the team's race.
 */

const ROSTER = { teamSlug: "teams/human", players: [], treasury: 100 };
const body = (extra = {}) => ({ name: "Mock Lions", baseTeamSlug: "teams/human", roster: ROSTER, ...extra });
const codeOf = ({ status, payload }) => [status, payload.error?.code, payload.error?.params];

/** A mock holding one team at revision 3, and its save. */
function freshMock() {
  const teams = [{ id: "t9", name: "Mock Lions", baseTeamSlug: "teams/human", logoData: null, stage: "draft", revision: 3, roster: ROSTER }];
  const answer = treasuryRoutes({ teams, readBody: async (request) => request.body });
  return { team: teams[0], save: (sent) => answer({ method: "PATCH", url: "/api/teams/t9", body: sent }, "/api/teams/t9") };
}

test("the mock's save of a team names the revision it was made on", async () => {
  const { team, save } = freshMock();
  for (const revision of [undefined, null, "3", 3.5]) {
    const sent = revision === undefined ? body() : body({ revision });
    assert.deepEqual(codeOf(await save(sent)), [400, "FIELD_INVALID", { field: "revision" }], `revision ${JSON.stringify(revision)}`);
  }
  assert.equal(team.revision, 3, "nothing is saved");
  assert.deepEqual(codeOf(await save(body({ revision: 2 }))), [409, "TEAM_SAVED_ELSEWHERE", {}]);
  const saved = await save(body({ revision: 3 }));
  assert.deepEqual([saved.status, saved.payload.team.revision], [200, 4]);
});

test("the mock's save of a team keeps its race", async () => {
  const { team, save } = freshMock();
  assert.deepEqual(codeOf(await save(body({ revision: 3, baseTeamSlug: "teams/amazon" }))), [409, "TEAM_RACE_FIXED", {}]);
  assert.deepEqual([team.revision, team.baseTeamSlug], [3, "teams/human"], "nothing is saved");
  assert.deepEqual(codeOf(await save(body({ revision: 2, baseTeamSlug: "teams/amazon" }))), [409, "TEAM_SAVED_ELSEWHERE", {}], "a copy out of date hears that first");
});
