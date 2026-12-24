/**
 * An id that is not one names nothing. In a path it is no route (404 ROUTE_NOT_FOUND), as the team and
 * administration routes already have it; in a body it is the thing that was not found. Neither is the
 * database's to refuse: what it refuses is answered as a server error and written to the log.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { callApi, seedCoach, seedTeam, withApiDatabase } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
/** Two spellings the routes used to take for an id: too short to be one, and one character short of one. */
const NOT_IDS = ["abc-123", "00000000-0000-4000-8000-00000000000"];
const verdict = (answer) => [answer.status, answer.body?.error?.code];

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

test("an id in a path that is not one is no route, for a visitor, a coach and an administrator", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "mi-coach");
  const boss = await seedCoach(client, "mi-boss", { admin: true });
  const teamId = await seedTeam(client, coach.id);
  const [asCoach, asBoss] = [{ token: coach.token }, { token: boss.token }];
  const routes = (id) => [
    ["GET", `/api/team-logos/${id}`, {}],
    ["GET", `/api/games/${id}`, asCoach],
    ["PATCH", `/api/games/${id}`, { ...asBoss, body: {} }],
    ["POST", `/api/games/${id}/propose`, { ...asCoach, body: { homeTouchdowns: 1, awayTouchdowns: 0 } }],
    ["POST", `/api/games/${id}/confirm`, { ...asCoach, body: {} }],
    ["POST", `/api/games/${id}/reject`, { ...asCoach, body: {} }],
    ["GET", `/api/games/${id}/preparation`, asCoach],
    ["PATCH", `/api/games/${id}/preparation`, { ...asCoach, body: { action: { type: "ready" } } }],
    ["POST", `/api/games/${id}/start`, { ...asCoach, body: {} }],
    ["GET", `/api/players/${id}`, asCoach],
    ["GET", `/api/players/${id}/teams/${teamId}`, asCoach],
    ["GET", `/api/players/${coach.id}/teams/${id}`, asCoach],
    ["PATCH", `/api/season/fixture/${id}`, { ...asCoach, body: { homeTouchdowns: 1, awayTouchdowns: 0 } }],
    ["DELETE", `/api/season/admin/entries/${id}`, asBoss],
    ["DELETE", `/api/season/admin/rounds/${id}`, asBoss],
    ["POST", `/api/season/admin/rounds/${id}/start`, { ...asBoss, body: {} }],
    ["POST", `/api/season/admin/rounds/${id}/pairings`, { ...asBoss, body: {} }],
    ["PATCH", `/api/season/admin/pairings/${id}`, { ...asBoss, body: {} }],
    ["DELETE", `/api/season/admin/pairings/${id}`, asBoss],
    ["PATCH", `/api/season/admin/pairings/${id}/technical-reason`, { ...asBoss, body: {} }],
  ];
  const logged = await countingErrors(async () => {
    for (const id of NOT_IDS) {
      for (const [method, path, options] of routes(id)) {
        assert.deepEqual(verdict(await callApi(method, path, options)), [404, "ROUTE_NOT_FOUND"], `${method} ${path}`);
      }
    }
  });
  assert.equal(logged, 0, "nothing was written to the log");
}));

test("an id in a body that is not one is the team or the entry that was not found", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "mi-lion");
  const boss = await seedCoach(client, "mi-regent", { admin: true });
  const [asCoach, asBoss] = [{ token: coach.token }, { token: boss.token }];
  const round = (await callApi("POST", "/api/season/admin/rounds", { ...asBoss, body: {} })).body.rounds[0];
  const table = (await callApi("POST", `/api/season/admin/rounds/${round.id}/pairings`, { ...asBoss, body: {} })).body.rounds[0].pairings[0];
  assert.ok(round.id && table.id, "a round with one empty table to write to");
  const logged = await countingErrors(async () => {
    for (const notId of [...NOT_IDS, {}, [1, 2], 7]) {
      const said = JSON.stringify(notId);
      assert.deepEqual(verdict(await callApi("POST", "/api/season/commit", { ...asCoach, body: { teamId: notId } })), [404, "SAVED_TEAM_NOT_FOUND"], `commit ${said}`);
      assert.deepEqual(verdict(await callApi("POST", "/api/season/admin/entries", { ...asBoss, body: { teamId: notId } })), [404, "SAVED_TEAM_NOT_FOUND"], `entries ${said}`);
      assert.deepEqual(verdict(await callApi("POST", `/api/season/admin/rounds/${round.id}/pairings`, { ...asBoss, body: { homeEntryId: notId } })),
        [404, "ENTRY_NOT_FOUND"], `a new table ${said}`);
      assert.deepEqual(verdict(await callApi("POST", `/api/season/admin/rounds/${round.id}/pairings`, { ...asBoss, body: { awayEntryId: notId } })),
        [404, "ENTRY_NOT_FOUND"], `a new table, away ${said}`);
      assert.deepEqual(verdict(await callApi("PATCH", `/api/season/admin/pairings/${table.id}`, { ...asBoss, body: { homeEntryId: notId } })),
        [404, "ENTRY_NOT_FOUND"], `the table ${said}`);
      assert.deepEqual(verdict(await callApi("PATCH", `/api/games/${table.id}`, { ...asBoss, body: { awayEntryId: notId } })),
        [404, "ENTRY_NOT_FOUND"], `the game ${said}`);
    }
  });
  assert.equal(logged, 0, "nothing was written to the log");
  const after = (await callApi("GET", "/api/season", asBoss)).body.rounds[0].pairings;
  assert.deepEqual(after.map(({ id, homeEntryId, awayEntryId }) => [id, homeEntryId, awayEntryId]), [[table.id, null, null]], "and nothing was written to the round");
}));

test("an id that is one and names nothing is still answered as before", db, () => withApiDatabase(async ({ client }) => {
  const coach = await seedCoach(client, "mi-owl");
  const boss = await seedCoach(client, "mi-heron", { admin: true });
  const nobody = "00000000-0000-4000-8000-000000000000";
  assert.deepEqual(verdict(await callApi("GET", `/api/games/${nobody}`, { token: coach.token })), [404, "GAME_NOT_FOUND"]);
  assert.deepEqual(verdict(await callApi("GET", `/api/games/${nobody.toUpperCase()}`, { token: coach.token })), [404, "GAME_NOT_FOUND"], "in capitals too");
  assert.deepEqual(verdict(await callApi("GET", `/api/players/${nobody}`, { token: coach.token })), [404, "PLAYER_NOT_FOUND"]);
  assert.equal((await callApi("GET", `/api/team-logos/${nobody}`)).status, 404);
  assert.deepEqual(verdict(await callApi("POST", "/api/season/commit", { token: coach.token, body: { teamId: nobody } })), [404, "SAVED_TEAM_NOT_FOUND"]);
  assert.deepEqual(verdict(await callApi("DELETE", `/api/season/admin/pairings/${nobody}`, { token: boss.token })), [404, "PAIRING_NOT_FOUND"]);
}));
