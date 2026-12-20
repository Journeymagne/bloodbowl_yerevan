import test from "node:test";
import assert from "node:assert/strict";
import { callApi, seedCoach, seedTeam, withApiDatabase } from "./helpers/api-db.mjs";
import { gamesPlayedBefore } from "../server/season/post-match.mjs";
import { loadPreparationFixture } from "../server/season/preparation-store.mjs";
import { withTransaction } from "../server/db/transaction.mjs";
import { scratchSkip, withForcedOverlap } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
const get = (token, id = "") => callApi("GET", "/api/finals" + (id ? "/" + id : ""), { token });
const send = (token, path, body) => callApi("POST", "/api/finals" + path, { token, body });
const played = { mode: "played", homeTouchdowns: 2, awayTouchdowns: 0, homeCasualties: 0, awayCasualties: 0 };
const rolls = [
  [1, 1],
  [2, 3],
  [6, 1],
  [6, 2],
  [3, 2],
  [4, 1],
].map(([home, away]) => ({ home, away }));

async function setup(client, count) {
  const { token } = await seedCoach(client, "commissioner", { admin: true });
  const season = (await callApi("GET", "/api/season")).body.season;
  const coaches = [];
  for (let n = 1; n <= count; n++) {
    const coach = await seedCoach(client, "coach" + String(n).padStart(2, "0"));
    const team = await seedTeam(client, coach.id, { name: "Club " + n });
    await client.query("INSERT INTO season_entries(season_id,user_id,saved_team_id) VALUES ($1,$2,$3)", [
      season.id,
      coach.id,
      team,
    ]);
    coaches.push(coach);
  }
  const entryIds = (await get(token)).body.candidates.map((e) => e.id);
  const create = (swissRounds = 3) => send(token, "", { swissRounds, entryIds });
  const change = (f, action, data) => send(token, "/" + f.id + "/" + action, { revision: f.revision, ...data });
  async function act(f, action, data) {
    const answer = await change(f, action, data);
    assert.equal(answer.status, 200, JSON.stringify(answer.body.error));
    return answer.body.finals;
  }
  return { token, coaches, entryIds, create, change, act };
}

test("A Swiss BYE awards two MVPs to the owner's roster once and rolls them back with the round", db, () =>
  withApiDatabase(async ({ client }) => {
    const { token, coaches, create, act, change } = await setup(client, 9);
    let f = await act((await create()).body.finals, "start");
    const bye = () => f.rounds[0].pairings.find(p => !p.awayEntryId);
    const teamId = f.entries.find(e => e.id === bye().homeEntryId).team.id;
    const { user_id } = (await client.query("SELECT user_id FROM saved_teams WHERE id=$1", [teamId])).rows[0];
    const owner = coaches.find(coach => coach.id === user_id).token;
    const path = "/api/teams/" + teamId;
    const read = async () => (await callApi("GET", path, { token: owner })).body.team;
    const history = async () => (await callApi("GET", path + "/players/p0/history", { token: owner })).body.history;
    const first = bye().id;
    const post = (revision, mvps, who = owner, id = first) =>
      callApi("POST", path + "/finals-bye/" + id, { token: who, body: { revision, mvps } });
    const before = await read();
    const { revision } = before;
    const both = ["p0", "p0"];
    assert.deepEqual(before.finalsByes.map(b => [b.id, b.round]), [[first, 1]]);
    assert.equal((await post(revision, both, token)).status, 404);
    assert.equal((await post(revision, both, owner, f.rounds[0].pairings.find(p => p.awayEntryId).id)).status, 409);
    assert.equal((await post(revision - 1, both)).body.error.code, "TEAM_SAVED_ELSEWHERE");
    for (const ids of [[], ["p0"], [...both, "p0"], ["p0", "gone"], ["p1", null]]) {
      assert.equal((await post(revision, ids)).status, 422);
    }
    assert.deepEqual(await read(), before);
    const raced = await Promise.all([post(revision, both), post(revision, both)]);
    assert.deepEqual(raced.map(r => r.status).sort(), [200, 409]);
    const claimed = await read();
    assert.equal(claimed.finalsByes, undefined);
    assert.equal(claimed.revision, revision + 1);
    assert.deepEqual(claimed.roster.players[0].spp, { mvps: 2 });
    assert.equal((await history()).byeMvps, 2);
    assert.equal((await history()).matches.length, 0);
    assert.equal((await post(claimed.revision, both)).status, 409);

    f = await act(f, "rollback", { reason: "wrong draw" });
    const restored = await read();
    assert.deepEqual(restored.roster, before.roster);
    assert.equal(restored.finalsByes, undefined);
    assert.equal((await history()).byeMvps, undefined);
    assert.equal((await post(restored.revision, both)).status, 409);
    f = await act(f, "start");
    await client.query("UPDATE saved_teams SET revision=revision+1 WHERE id=$1", [teamId]);
    const split = await post((await read()).revision, ["p0", "p1"], owner, bye().id);
    assert.equal(split.status, 200);
    assert.deepEqual(split.body.team.roster.players.slice(0, 2).map(p => p.spp.mvps), [1, 1]);
    assert.equal((await change(f, "rollback", { reason: "changed roster" })).body.error.code, "FINALS_TEAM_CHANGED");
  }),
);

test("Rolling back an entire round preserves its evidence, reverses standings, returns a clean draft and records the actor", db, () =>
  withApiDatabase(async ({client}) => {
    const {token, coaches, create, act, change} = await setup(client, 9);
    let f = await act((await create()).body.finals, "start");
    const first = f.rounds[0].pairings[0];
    f = await act(f, "result", { ...played, pairingId:first.id });
    const undo = { reason: "wrong pairing" };
    const path = "/" + f.id + "/rollback";
    assert.equal((await send(coaches[0].token, path, {revision: f.revision, ...undo})).status, 403);
    assert.equal((await change(f, "rollback", {reason:"  "})).status, 400);
    const [one, two] = await Promise.all([change(f,"rollback",undo), change(f,"rollback",undo)]);
    assert.deepEqual([one.status,two.status].sort(), [200,409]);
    const bundle = (await get(token)).body;
    f = bundle.finals;
    assert.equal(f.status,"draft");
    assert.equal(f.currentRound,0);
    assert.equal(f.rounds[0].status,"draft");
    assert.ok(f.rounds[0].pairings.every(p=>p.resultStatus==="pending" && p.homePoints==null));
    assert.notEqual(f.rounds[0].pairings[0].id,first.id);
    assert.equal(f.swiss[0].points,0);
    assert.equal((await get()).body.finals,null);
    assert.equal((await get()).body.audit,undefined);
    assert.equal((await callApi("GET", "/api/games/"+first.id, {token:coaches[0].token})).status,404);
    assert.equal((await client.query("SELECT home_touchdowns FROM season_pairings WHERE id=$1",[first.id])).rows[0].home_touchdowns,2);
    assert.equal(bundle.audit[0].actor,"commissioner");
    assert.equal(bundle.audit[0].details.reason,undo.reason);
    assert.deepEqual(bundle.audit.map(e=>e.action),["rollback","result","start","create"]);
    f = await act(f, "start");
    assert.equal(f.swiss[0].points,3);
    f = await act(f, "rollback", undo);
    assert.equal(await act(f, "discard"),null);
    assert.equal((await get(token)).body.audit[0].action,"discard");
    assert.equal((await create()).status,201);
  }),
);

test("A subsequent roster change cancels the entire rollback transaction", db, () =>
  withApiDatabase(async ({client}) => {
    const {token, create, act, change} = await setup(client, 8);
    let f = await act((await create()).body.finals,"start");
    for (const p of f.rounds[0].pairings) f=await act(f,"result",{pairingId:p.id,...played});
    const old = (await get(token)).body;
    await client.query("UPDATE saved_teams SET revision=revision+1 WHERE id=$1",[f.entries[6].team.id]);
    const failed = await change(f, "rollback", { reason:"try" });
    assert.equal(failed.status,409);
    assert.equal(failed.body.error.code,"FINALS_TEAM_CHANGED");
    const now = (await get(token)).body;
    assert.deepEqual(now.finals,old.finals);
    assert.deepEqual(now.audit,old.audit);
  }),
);

test("Forced closure freezes the unfinished checklist, ignores taps and validates BO7 before applying a result", db, () =>
  withApiDatabase(async ({ client }) => {
    const { token, create, act, change } = await setup(client, 8);
    let f = await act((await create()).body.finals, "start");
    const p = f.rounds[0].pairings[0];
    const team = f.entries.find(e => e.id === p.homeEntryId).team.id;
    const decision = { ...played, pairingId: p.id, homeTouchdowns: 0, reason: " Coach left ", actor: "fake", rolls };
    assert.equal((await change(f, "force", decision)).status, 409);
    await client.query("UPDATE season_pairings SET preparation_status='in_progress' WHERE id=$1", [p.id]);
    await client.query("INSERT INTO match_post_games(pairing_id,state) VALUES ($1,$2)", [p.id,{status:"draft",revision:4}]);
    await client.query(`INSERT INTO match_events(saved_team_id,pairing_id,player_id,counter,delta)
      VALUES ($1,$2,'runner','touchdowns',1)`, [team,p.id]);
    const before = (await client.query("SELECT id,roster,revision FROM saved_teams ORDER BY id")).rows;
    assert.equal((await change(f, "result", decision)).status, 409);
    assert.equal((await change(f, "force", {...decision, reason: "x".repeat(501)})).status, 400);
    assert.equal((await change(f, "force", {...decision, rolls: []})).status, 400);
    const result = await change(f, "force", decision);
    assert.equal(result.status, 200);
    f = result.body.finals;
    const match = f.rounds[0].pairings[0];
    assert.deepEqual([match.homeTouchdowns,match.shootout.homeWins,match.postMatchStatus],[1,4,"not_started"]);
    assert.deepEqual((await client.query("SELECT id,roster,revision FROM saved_teams ORDER BY id")).rows, before);
    assert.equal((await client.query("SELECT * FROM match_events WHERE settled_at IS NULL")).rowCount, 0);
    assert.equal((await client.query("SELECT state FROM match_post_games")).rows[0].state.previousStatus,"draft");
    const audit = result.body.audit[0];
    assert.deepEqual([audit.actor,audit.action,audit.details.reason],["commissioner","force","Coach left"]);
    assert.equal((await get()).body.audit,undefined);
    await assert.rejects(withTransaction(c => loadPreparationFixture(c, p.id, {is_admin:true})), {code:"RESULT_ALREADY_CONFIRMED"});
    assert.equal((await change(f, "force", decision)).status,409);
    f = await act(f, "result", {...played, pairingId:p.id});
    const correction = (await get(token)).body.audit[0].details;
    assert.match(correction.previousScore, /BO7 4–1/);
    assert.equal(correction.pairingId, p.id);
    assert.deepEqual(correction.previousRolls, rolls);
    await act(f, "rollback", {reason:"replay"});
    await assert.rejects(withTransaction(c => loadPreparationFixture(c, p.id, {is_admin:true})), {code:"GAME_NOT_FOUND"});
  }),
);

test("Rollback restores attendance, including late entries, retirements and Swiss lots", db, () =>
  withApiDatabase(async ({client}) => {
    const {token,entryIds,act} = await setup(client,11);
    let f = await act((await send(token, "", {entryIds:entryIds.slice(0,9)})).body.finals,"start");
    const lots = async () => (await client.query("SELECT entry_id,lot FROM finals_entries ORDER BY seed")).rows;
    const original = await lots();
    f = await act(f,"late",{entryId:entryIds[9]});
    f = await act(f,"late",{entryId:entryIds[10]});
    f = await act(f,"withdraw",{entryId:entryIds[3]});
    f = await act(f,"rollback",{reason:"wrong player"});
    assert.deepEqual(await lots(),original);
    assert.ok(f.entries.every(e => !e.withdrawnAt));
    f = await act(f,"start");
    assert.equal((await get(token)).body.lateCandidates.length,2);
    assert.equal(f.rounds[0].pairings.filter(p => p.resultStatus === "confirmed").length,1);
  }),
);

test("Finals has its own draw, playoff drops retain TD and points, Swiss can outlast the final", db, () =>
  withApiDatabase(async ({ client }) => {
    const { token, coaches, entryIds, create, change, act } = await setup(client, 12);
    const season = (await callApi("GET", "/api/season")).body;
    assert.equal((await callApi("GET", "/api/finals?admin=1")).status, 401);
    assert.equal((await callApi("GET", "/api/finals?admin=1", { token: coaches[0].token })).status, 403);
    assert.equal((await send(coaches[0].token, "", { entryIds })).status, 403);
    assert.equal((await create(2)).status, 400);
    const answer = await create();
    assert.equal(answer.status, 201);
    let f = answer.body.finals;
    assert.equal((await create()).status, 409);
    assert.equal((await get()).body.finals, null);
    assert.equal((await callApi("POST", "/api/season/admin/rounds/generate", { token })).status, 409);
    assert.equal(f.rounds[0].pairings.length, 6);
    const first = f.rounds[0].pairings[0];
    assert.deepEqual([first.homeEntryId, first.awayEntryId], [entryIds[0], entryIds[7]]);
    const double = await Promise.all([change(f, "start"), change(f, "start")]);
    assert.deepEqual(double.map((a) => a.status).sort(), [200, 409]);
    f = double.find((a) => a.status === 200).body.finals;
    assert.equal((await change(f, "generate")).status, 409);
    assert.equal((await callApi("PATCH", "/api/games/" + first.id, { token, body: played })).status, 409);
    const tied = { ...played, pairingId: first.id, homeTouchdowns: 0 };
    assert.equal((await change(f, "result", tied)).status, 400);
    assert.equal((await change(f, "result", { ...tied, rolls: [...rolls, rolls[0]] })).status, 400);
    f = await act(f, "result", { ...tied, rolls });
    const q = f.rounds[0].pairings[0];
    assert.deepEqual([q.homeTouchdowns, q.awayTouchdowns, q.shootout.homeWins, q.homePoints], [1, 0, 4, 4]);
    f = await act(f, "limit", { swissRounds: 5 });
    for (let r = 1; r <= 5; r++) {
      if (r > 1) {
        f = await act(f, "generate");
        assert.equal((await get()).body.finals.rounds.length, r - 1);
        if (r === 2) {
          f = await act(f, "discard");
          assert.equal(f.rounds.length, 1);
          f = await act(f, "generate");
        }
        f = await act(f, "start");
      }
      const pairs = f.rounds.at(-1).pairings;
      assert.equal(pairs.filter((p) => p.slot).length, [4, 2, 1, 0, 0][r - 1]);
      assert.equal(new Set(pairs.flatMap((p) => [p.homeEntryId, p.awayEntryId])).size, r <= 3 ? 12 : 10);
      for (const p of pairs.filter((p) => p.resultStatus !== "confirmed")) {
        const upset = p.slot === "S1" ? { homeTouchdowns: 1, awayTouchdowns: 2 } : {};
        f = await act(f, "result", { pairingId: p.id, ...played, ...upset });
      }
      if (r === 2) {
        const drop = f.swiss.find((e) => e.entryId === entryIds[0]);
        assert.deepEqual([drop.games, drop.points, drop.touchdowns, drop.byes, drop.droppedFrom], [2, 4, 2, 0, "SF"]);
      }
    }
    assert.equal((await change(f, "limit", { swissRounds: 4 })).status, 400);
    assert.equal(f.canFinish, true);
    assert.equal(f.swiss.length, 10);
    const bronze = f.bronzeTies.at(-1) ?? f.swiss[0].entryId;
    if (f.bronzeTies.length) assert.equal((await change(f, "finish")).status, 409);
    f = await act(f, "finish", { bronzeEntryId: bronze });
    assert.equal(f.status, "completed");
    assert.deepEqual(
      f.ranking.slice(0, 3).map((e) => e.entryId),
      [entryIds[3], entryIds[1], bronze],
    );
    assert.equal(f.ranking.length, 12);
    const guest = (await get(null, f.id)).body;
    assert.equal(guest.archive[0].id, f.id);
    assert.equal(JSON.stringify(guest).includes("telegram"), false);
    assert.deepEqual((await callApi("GET", "/api/season")).body.standings, season.standings);
    assert.equal((await change(f, "discard")).status, 409);
    const reason = "wrong score";
    assert.equal((await change(f, "rollback", {reason})).status,409);
    assert.equal((await change(f, "reopen", {reason:""})).status,400);
    f = await act(f, "reopen", {reason});
    assert.equal(f.status,"running");
    assert.equal(f.canFinish,true);
    assert.equal(f.ranking.length,2);
    assert.equal((await change(f,"reopen",{reason})).status,409);
    for (const n of [5,4,3]) {
      f = await act(f,"rollback",{reason});
      assert.equal(f.currentRound,n-1);
      assert.ok(f.rounds.at(-1).pairings.every(p => p.homePoints == null));
      assert.equal((await change(f, "rollback",{reason})).status,409);
      f = await act(f,"discard");
    }
    assert.equal(f.ranking.length,0);
    assert.equal(f.rounds.length,2);
    assert.equal(f.canGenerate,true);
  }),
);

test("Finals draft cancellation, odd fields, BYE, withdrawal, correction and a protected history", db, () =>
  withApiDatabase(async ({ client }) => {
    const { create, act, change, entryIds, coaches } = await setup(client, 9);
    let f = (await create()).body.finals;
    assert.equal(await act(f, "discard"), null);
    f = await act((await create()).body.finals, "start");
    const bye = f.rounds[0].pairings.find((p) => !p.awayEntryId);
    assert.equal(bye.homePoints, 3);
    const teamId = f.entries.find(e => e.id === bye.homeEntryId).team.id;
    const before = await gamesPlayedBefore(client, [teamId], f.rounds[0].pairings[0].id);
    assert.equal(before[teamId], 0, "a bye must not use up rookie protection");
    const games = await callApi("GET", "/api/games", { token: coaches[8].token });
    assert.equal(games.status, 200);
    assert.equal(
      games.body.games.some((game) => game.id === bye.id),
      false,
      "a bye needs no checklist",
    );
    f = await act(f, "withdraw", { entryId: entryIds[7] });
    assert.equal(f.rounds[0].pairings[0].resultType, "technical");
    for (const p of f.rounds[0].pairings.slice(1, 4)) f = await act(f, "result", { pairingId: p.id, ...played });
    f = await act(f, "generate");
    assert.equal(f.rounds[1].pairings.length, 4);
    assert.equal((await change(f, "result", { pairingId: f.rounds[0].pairings[2].id, ...played })).status, 409);
    assert.equal(
      f.rounds[1].pairings.some((p) => [p.homeEntryId, p.awayEntryId].includes(entryIds[7])),
      false,
    );
  }),
);

test("A preparation waiting for an administrative score sees the newly confirmed result", db, () =>
  withApiDatabase(async ({client, url}) => {
    const { create, act } = await setup(client, 8);
    const f = await act((await create()).body.finals, "start");
    const pair = f.rounds[0].pairings[0];
    const user = f.entries[0].user;
    const lock = [`UPDATE season_pairings SET result_status='confirmed',home_touchdowns=2,away_touchdowns=0,
      home_casualties=0,away_casualties=0,home_points=4,away_points=0 WHERE id=$1`, [pair.id]];
    const [waiting] = await withForcedOverlap(url, {lock, waiting:1}, [
      () => withTransaction(db => loadPreparationFixture(db, pair.id, user)),
    ]);
    assert.equal(waiting.status, "fulfilled", waiting.reason?.message);
    assert.equal(waiting.value.result_status, "confirmed");
  }),
);

test("Only the eight present teams play. Season results seed them, never break a Swiss tie or count for bronze", db, () =>
  withApiDatabase(async ({ client }) => {
    const { token, entryIds, act, change } = await setup(client, 9);
    const season = (await callApi("GET", "/api/season")).body.season;
    const round = (
      await client.query("INSERT INTO season_rounds(season_id,round_number,status) VALUES ($1,1,'completed') RETURNING id", [
        season.id,
      ])
    ).rows[0];
    await client.query(
      `INSERT INTO season_pairings(round_id,table_number,home_entry_id,away_entry_id,
    home_touchdowns,away_touchdowns,home_casualties,away_casualties,home_points,away_points,result_status)
    VALUES ($1,1,$2,$3,6,0,7,0,5,0,'confirmed')`,
      [round.id, entryIds[8], entryIds[0]],
    );
    const attendance = entryIds.filter((_, i) => i !== 2).reverse();
    let f = (await send(token, "", { entryIds: attendance })).body.finals;
    assert.equal(f.entries[0].id, entryIds[8]);
    assert.equal(
      f.entries.some((entry) => entry.id === entryIds[2]),
      false,
    );
    assert.equal(f.swiss.length, 0);
    for (const r of [1, 2, 3]) {
      if (r > 1) f = await act(f, "generate");
      f = await act(f, "start");
      assert.equal(f.swiss.length, [0, 4, 6][r - 1]);
      for (const pairing of f.rounds.at(-1).pairings) {
        f = await act(f, "result", { ...played, pairingId: pairing.id });
      }
    }
    assert.deepEqual([f.ranking[0].points, f.ranking[0].touchdowns, f.ranking[0].casualties], [12, 6, 0]);
    // Every home team won 2–0. Depending on the draw, two or three non-finalists won twice.
    const games = f.rounds.flatMap(round => round.pairings);
    const final = games.find(game => game.slot === "F");
    const tied = attendance.filter(id => id !== final.homeEntryId && id !== final.awayEntryId
      && games.filter(game => game.homeEntryId === id).length === 2);
    assert.ok(tied.length >= 2);
    assert.deepEqual([...f.bronzeTies].sort(), tied.sort());
    assert.equal((await change(f, "finish")).status, 409);
    assert.equal((await change(f, "finish", { bronzeEntryId: f.ranking[0].entryId })).status, 409);
    const bronze = f.bronzeTies[1];
    f = await act(f, "finish", { bronzeEntryId: bronze });
    assert.equal(f.swiss[0].entryId, bronze);
    assert.equal(f.ranking[2].entryId, bronze);
  }),
);
