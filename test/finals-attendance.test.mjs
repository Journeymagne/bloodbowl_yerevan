import test from "node:test";
import assert from "node:assert/strict";
import { callApi, seedCoach, seedTeam, withApiDatabase } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
const sides = (p) => [p.homeEntryId, p.awayEntryId];
const table = (f, entryId) => f.rounds.at(-1).pairings.find((p) => sides(p).includes(entryId));

async function setup(client, count, reserves = 0) {
  const { token } = await seedCoach(client, "admin", { admin: true });
  const { season } = (await callApi("GET", "/api/season")).body;
  const ids = [];
  for (let n = 0; n < count + reserves; n++) {
    const coach = await seedCoach(client, "coach" + String(n).padStart(2, "0"));
    const team = await seedTeam(client, coach.id, { name: "Club " + n });
    const { rows } = await client.query(
      "INSERT INTO season_entries(season_id,user_id,saved_team_id) VALUES ($1,$2,$3) RETURNING id",
      [season.id, coach.id, team],
    );
    ids.push(rows[0].id);
  }
  // Reserve the highest seeds so their season rank would otherwise put them in the playoffs.
  if (reserves) await client.query("UPDATE season_entries SET withdrawn_at=now() WHERE id=$1", [ids[0]]);
  const body = { entryIds: ids.slice(reserves) };
  const created = await callApi("POST", "/api/finals", { token, body });
  assert.equal(created.status, 201);
  const change = (f, action, data) =>
    callApi("POST", "/api/finals/" + f.id + "/" + action, { token, body: { revision: f.revision, ...data } });
  async function act(f, action, data) {
    const answer = await change(f, action, data);
    assert.equal(answer.status, 200, JSON.stringify(answer.body.error));
    return answer.body.finals;
  }
  async function settle(f) {
    for (const p of f.rounds.at(-1).pairings) {
      if (p.resultStatus === "confirmed") continue;
      f = await act(f, "result", {
        pairingId: p.id, mode: "played", homeTouchdowns: 2, awayTouchdowns: 0, homeCasualties: 0, awayCasualties: 0,
      });
    }
    return f;
  }
  return { draft: created.body.finals, ids, act, change, settle, token };
}

test("Draft swaps exchange two quarter-finalists or Swiss opponents, including the BYE", db, () =>
  withApiDatabase(async ({ client }) => {
    const { draft, act, change, token } = await setup(client, 11);
    const [q1, q2, , , swiss, bye] = draft.rounds[0].pairings;
    const quarters = { entryId: q1.homeEntryId, otherEntryId: q2.awayEntryId };
    let f = await act(draft, "swap", quarters);
    assert.deepEqual(sides(f.rounds[0].pairings[0]), [q2.awayEntryId, q1.awayEntryId]);
    assert.deepEqual(sides(f.rounds[0].pairings[1]), [q2.homeEntryId, q1.homeEntryId]);
    assert.deepEqual(f.entries, draft.entries);
    const { details } = (await callApi("GET", "/api/finals", { token })).body.audit[0];
    assert.deepEqual([details.team, details.otherTeam, details.table, details.otherTable], ["Club 0", "Club 4", 1, 2]);
    for (const otherEntryId of [null, swiss.homeEntryId, swiss.awayEntryId, q1.homeEntryId]) {
      assert.equal((await change(f, "swap", { entryId: swiss.homeEntryId, otherEntryId })).status, 400);
    }
    const exchange = { entryId: swiss.awayEntryId, otherEntryId: bye.homeEntryId };
    f = await act(f, "swap", exchange);
    assert.deepEqual(sides(table(f, swiss.homeEntryId)), [swiss.homeEntryId, bye.homeEntryId]);
    assert.deepEqual(sides(table(f, swiss.awayEntryId)), [swiss.awayEntryId, null]);
    f = await act(f, "start");
    assert.equal(table(f, swiss.awayEntryId).homePoints, 3);
    assert.equal((await change(f, "swap", exchange)).status, 409);
  }),
);

test("A Swiss swap recounts rematches and leaves previous scores and the semifinal bracket intact", db, () =>
  withApiDatabase(async ({ client }) => {
    const { draft, act, change, settle } = await setup(client, 10);
    const first = await settle(await act(draft, "start"));
    const [a, b] = sides(first.rounds[0].pairings.at(-1));
    let f = await act(first, "generate");
    assert.equal(f.rounds[1].rematches, 0);
    const exchange = { entryId: sides(table(f, a)).find((id) => id !== a), otherEntryId: b };
    f = await act(f, "swap", exchange);
    assert.ok(sides(table(f, a)).includes(b));
    assert.equal(f.rounds[1].rematches, 1);
    f = await act(f, "swap", exchange);
    assert.equal(f.rounds[1].rematches, 0);
    assert.deepEqual(f.rounds[0], first.rounds[0]);
    const [s1, s2] = f.rounds[1].pairings;
    assert.equal((await change(f, "swap", { entryId: s1.homeEntryId, otherEntryId: s2.homeEntryId })).status, 400);
    await client.query("UPDATE season_pairings SET home_touchdowns=0 WHERE id=$1", [table(f, b).id]);
    assert.equal((await change(f, "swap", exchange)).status, 409);
  }),
);

test("Late entries start at zero in the next Swiss draw, preserving existing seeds, lot order and games", db, () =>
  withApiDatabase(async ({ client }) => {
    const { draft, ids, token, act, change, settle } = await setup(client, 8, 3);
    const [withdrawn, entryId, reserve] = ids;
    const first = await act(draft, "start");
    const lots = async () => (await client.query("SELECT entry_id,lot FROM finals_entries ORDER BY lot")).rows;
    const initial = await lots();
    const admin = (await callApi("GET", "/api/finals", { token })).body;
    assert.deepEqual(admin.lateCandidates.map((e) => e.id).sort(), [entryId, reserve].sort());
    assert.equal("telegram" in admin.lateCandidates[0].user, false);
    assert.equal((await callApi("GET", "/api/finals")).body.lateCandidates, undefined);
    let f = await act(first, "late", { entryId });
    assert.deepEqual(f.rounds, first.rounds);
    assert.deepEqual(f.entries.slice(0, 8), first.entries);
    assert.equal(f.entries.at(-1).seed, 9);
    assert.equal(f.entries.at(-1).team.name, "Club 1");
    assert.deepEqual([f.swiss[0].entryId, f.swiss[0].games, f.swiss[0].points], [entryId, 0, 0]);
    const after = await lots();
    assert.ok(after.every((e) => e.lot > 0));
    assert.deepEqual(after.map((e) => e.entry_id).filter((id) => id !== entryId), initial.map((e) => e.entry_id));
    for (const id of [entryId, withdrawn]) assert.equal((await change(f, "late", { entryId: id })).status, 400);
    f = await act(await settle(f), "generate");
    assert.equal(table(f, entryId).slot, null);
    assert.equal((await change(f, "late", { entryId: reserve })).status, 409);
    f = await act(await settle(await act(f, "start")), "generate");
    f = await act(f, "start");
    assert.equal((await change(f, "late", { entryId: reserve })).status, 409);
  }),
);

test("Reinstatement preserves forfeits and respects the quarter-final winner's unplayed semifinal", db, () =>
  withApiDatabase(async ({ client }) => {
    const { draft, act, change, settle } = await setup(client, 8);
    let f = await act(draft, "start");
    const [q1, q2, q3] = f.rounds[0].pairings;
    const loser = { entryId: q1.awayEntryId };
    const winner = { entryId: q2.homeEntryId };
    const retiree = { entryId: q3.homeEntryId };
    f = await settle(await act(f, "withdraw", loser));
    assert.equal(f.rounds[0].pairings[0].resultType, "technical");
    f = await act(await act(f, "withdraw", winner), "withdraw", retiree);
    const before = f.rounds;
    f = await act(await act(f, "restore", loser), "restore", winner);
    assert.deepEqual(f.rounds, before);
    assert.equal(f.entries.find((e) => e.id === loser.entryId).withdrawnAt, null);
    assert.equal(f.swiss.find((e) => e.entryId === loser.entryId).games, 1);
    assert.equal((await change(f, "restore", winner)).status, 400);
    f = await act(f, "generate");
    assert.equal(table(f, loser.entryId).slot, null);
    assert.equal(table(f, winner.entryId).slot, "S1");
    assert.equal((await change(f, "restore", retiree)).status, 409);
    f = await act(f, "start");
    assert.equal(table(f, winner.entryId).resultStatus, "pending");
    const forfeit = table(f, retiree.entryId);
    assert.equal(forfeit.resultType, "technical");
    f = await act(f, "restore", retiree);
    assert.deepEqual(table(f, retiree.entryId), forfeit);
    f = await act(await settle(f), "generate");
    assert.equal(table(f, retiree.entryId).slot, null);
  }),
);
