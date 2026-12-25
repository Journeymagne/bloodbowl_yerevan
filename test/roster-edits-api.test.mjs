import assert from "node:assert/strict";
import test from "node:test";

import { callApi, loggingErrors, seedCoach, seedTeam, sessionFor, teamRow, withApiDatabase } from "./helpers/api-db.mjs";
import { coaches, startedFriendly, teams } from "./helpers/match-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

// The administration's history of a team's edits (migration 026): a row for every write a person makes to a roster, in
// the write's own transaction, and `GET /api/admin/teams/:id/edits`, which reads them newest first.

const db = { skip: scratchSkip };
const PAST = "2026-01-01 10:00:00.123";

async function league(client) {
  const owner = await seedCoach(client, "orc_boss"), boss = await seedCoach(client, "boss", { admin: true });
  return { owner, boss, id: await seedTeam(client, owner.id) };
}
const history = (id, token, query = "") => callApi("GET", `/api/admin/teams/${id}/edits${query}`, { token });
const linesOf = async (id, token) => (await history(id, token)).body.edits;

/** The team as the site holds it, changed by `change` and saved; the answer. */
async function saveWith(client, id, user, change, { admin = false } = {}) {
  const row = await teamRow(client, id);
  const body = { name: row.name, baseTeamSlug: row.base_team_slug, logoData: row.logo_data, roster: row.roster, revision: row.revision };
  change(body);
  return callApi("PATCH", `/api/${admin ? "admin/" : ""}teams/${id}`, { token: user.token, body });
}

test("a coach's save and an administrator's are each one row: who, how, and what changed", db, () => withApiDatabase(async ({ client }) => {
  const { owner, boss, id } = await league(client);
  assert.deepEqual((await history(id, boss.token)).body.edits, [], "the history starts empty");

  assert.equal((await saveWith(client, id, owner, (body) => { body.roster.players[0].spp = { touchdowns: 2 }; body.name = "Tigers"; })).status, 200);
  assert.equal((await saveWith(client, id, boss, (body) => { body.roster.bribes = 1; }, { admin: true })).status, 200);

  const answer = await history(id, boss.token);
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.edits.map(({ author, byAdmin }) => [author, byAdmin]), [["boss", true], ["orc_boss", false]]);
  assert.deepEqual(answer.body.edits[0].changes, [{ field: "bribes", from: 0, to: 1 }]);
  const [name, spp, ...rest] = answer.body.edits[1].changes;
  assert.deepEqual([name, { ...spp, player: spp.player.id }, rest],
    [{ field: "name", from: "Lions", to: "Tigers" }, { player: "p0", field: "spp", key: "touchdowns", from: 0, to: 2 }, []]);
  assert.equal(answer.body.next, null);
  assert.ok(Date.parse(answer.body.since) <= Date.parse(answer.body.edits[1].createdAt), "since when it is kept");
  assert.deepEqual(Object.keys(answer.body.edits[0]).sort(), ["author", "byAdmin", "changes", "createdAt", "id"]);
}));

test("a save that changes nothing, a stale one and a refused one leave no row", db, () => withApiDatabase(async ({ client }) => {
  const { owner, boss, id } = await league(client);
  assert.equal((await saveWith(client, id, owner, () => {})).status, 200, "a 2.x roster read anew is no edit");
  assert.equal((await saveWith(client, id, owner, (body) => { body.roster.bribes = 1; body.revision -= 1; })).status, 409);
  assert.equal((await saveWith(client, id, owner, (body) => { body.roster.treasury = -5; })).status, 422);
  assert.deepEqual(await linesOf(id, boss.token), []);
}));

test("the row is the write's: one that cannot be written takes the save back with it", db, () => withApiDatabase(async ({ client }) => {
  const { owner, id } = await league(client);
  await client.query("ALTER TABLE team_roster_edits ADD CONSTRAINT nothing CHECK (false)");
  const { result } = await loggingErrors(() => saveWith(client, id, owner, (body) => { body.roster.bribes = 1; }));
  assert.equal(result.status, 500);
  assert.equal((await teamRow(client, id)).roster.bribes, undefined);
}));

test("a death, its undo, an entry by hand and an administrator's fix of the treasury are in it too", db, () => withApiDatabase(async ({ client }) => {
  const { owner, boss, id } = await league(client);
  const revision = async () => (await teamRow(client, id)).revision;
  const died = await callApi("POST", `/api/teams/${id}/players/p3/death`, { token: owner.token, body: { cause: "Fell", revision: await revision() } });
  assert.equal(died.status, 201);
  assert.equal((await callApi("DELETE", `/api/admin/teams/${id}/fallen/${died.body.fallen.id}`, { token: boss.token })).status, 200);
  assert.equal((await callApi("POST", `/api/teams/${id}/treasury`, { token: owner.token, body: { delta: 30, reason: "sponsor", revision: await revision() } })).status, 201);
  assert.equal((await callApi("POST", `/api/admin/teams/${id}/treasury`, { token: boss.token, body: { treasury: 90, note: "count", revision: await revision() } })).status, 200);
  const lines = await linesOf(id, boss.token);
  assert.deepEqual(lines.map(({ author, byAdmin, changes }) => [author, byAdmin, changes.length, changes[0].field, changes[0].player?.id ?? changes[0].to]), [
    ["boss", true, 1, "treasury", 90],
    ["orc_boss", false, 1, "treasury", 130],
    ["boss", true, 1, "returned", "p3"],
    ["orc_boss", false, 1, "died", "p3"],
  ]);
}));

test("a roster stored oddly takes the writes it took before, and they are in the history", db, () => withApiDatabase(async ({ client }) => {
  const { owner, boss, id } = await league(client);
  for (const slug of ["teams/human", "teams/gone"]) {
    await client.query("UPDATE saved_teams SET base_team_slug = $2, roster = jsonb_set(roster, '{players,0,extraSkills}', '\"Block\"') WHERE id = $1", [id, slug]);
    const { revision } = await teamRow(client, id);
    assert.equal((await callApi("POST", `/api/teams/${id}/treasury`, { token: owner.token, body: { delta: 5, reason: "sponsor", revision } })).status, 201, slug);
    assert.equal((await callApi("POST", `/api/teams/${id}/players/${slug.endsWith("gone") ? "p6" : "p5"}/death`, { token: owner.token, body: { cause: "Fell", revision: revision + 1 } })).status, 201, slug);
  }
  assert.deepEqual((await linesOf(id, boss.token)).map(({ changes }) => changes.map(({ field }) => field)), [["died"], ["treasury"], ["died"], ["treasury"]]);
}));

test("an edit of a player's SPP during a match is in the history at once, each step from what the last one left", db, () => withApiDatabase(async ({ client }) => {
  await startedFriendly(client);
  const boss = await seedCoach(client, "boss", { admin: true }), token = await sessionFor(client, coaches.home.id);
  const { roster: { players: [{ id: playerId }] } } = await teamRow(client, teams.home);
  const tap = (delta) => callApi("POST", `/api/teams/${teams.home}/events`, { token, body: { playerId, counter: "completions", delta } });
  assert.deepEqual([(await tap(1)).status, (await tap(1)).status, (await tap(-1)).status, (await tap(-1)).status, (await tap(-1)).status], [201, 201, 201, 201, 409]);
  const steps = (await linesOf(teams.home, boss.token)).map(({ changes: [{ field, key, from, to }] }) => [field, key, from, to]);
  assert.deepEqual(steps, [["spp", "completions", 1, 0], ["spp", "completions", 2, 1], ["spp", "completions", 1, 2], ["spp", "completions", 0, 1]]);
}));

test("only an administrator reads it, and only of a team that is there", db, () => withApiDatabase(async ({ client }) => {
  const { owner, boss, id } = await league(client);
  const refusal = async (...asked) => { const { status, body } = await history(...asked); return [status, body.error.code]; };
  assert.deepEqual(await refusal(id), [401, "NOT_AUTHORIZED"]);
  assert.deepEqual(await refusal(id, owner.token), [403, "ADMIN_REQUIRED"], "the owner either");
  assert.deepEqual(await refusal("00000000-0000-4000-8000-000000000000", boss.token), [404, "TEAM_NOT_FOUND"]);
  assert.deepEqual(await refusal(id, boss.token, "?before=nonsense"), [400, "FIELD_INVALID"]);
}));

test("pages: rows of one moment are neither skipped nor repeated, and the last page says so", db, () => withApiDatabase(async ({ client }) => {
  const { owner, boss, id } = await league(client);
  await client.query(`INSERT INTO team_roster_edits (saved_team_id, actor_user_id, by_admin, changes, created_at)
    SELECT $1, $2, false, jsonb_build_array(jsonb_build_object('field', 'bribes', 'from', n, 'to', n + 1)), $3::timestamptz + (n / 3) * interval '1 microsecond'
      FROM generate_series(0, 6) AS n`, [id, owner.id, PAST]);
  const seen = [];
  let next = "", pages = 0;
  do {
    const { body } = await history(id, boss.token, `?limit=2&before=${encodeURIComponent(next)}`);
    seen.push(...body.edits.map(({ changes }) => changes[0].from));
    next = body.next;
    pages += 1;
  } while (next);
  assert.deepEqual([pages, [...seen].sort()], [4, [0, 1, 2, 3, 4, 5, 6]]);
  assert.deepEqual(seen.map((n) => Math.floor(n / 3)), [2, 1, 1, 1, 0, 0, 0], "newest first");
}));

test("an author who is deleted leaves the row, without a name; a team that is deleted takes its rows along", db, () => withApiDatabase(async ({ client }) => {
  const { owner, boss, id } = await league(client);
  const other = await seedCoach(client, "other", { admin: true });
  await saveWith(client, id, other, (body) => { body.roster.bribes = 1; }, { admin: true });
  await client.query("DELETE FROM users WHERE id = $1", [other.id]);
  assert.deepEqual((await linesOf(id, boss.token)).map(({ author, byAdmin }) => [author, byAdmin]), [[null, true]]);
  assert.equal((await callApi("DELETE", `/api/teams/${id}`, { token: owner.token })).status, 200);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM team_roster_edits")).rows[0].n, 0);
}));
