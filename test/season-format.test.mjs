import test from "node:test";
import assert from "node:assert/strict";
import { withApiDatabase, callApi, seedCoach, seedTeam } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";
import { seedSeason } from "./helpers/season-cases.mjs";

function scenario(name, size, run) {
  test(name, {skip:scratchSkip}, () => withApiDatabase(async ({client}) => {
    const s = await seedSeason(client,{count:Math.max(8,size),finals:false});
    const token = s.coaches[0].token;
    async function send(path, body, status=200, method="POST") {
      const r = await callApi(method,path,{token,body});
      assert.equal(r.status,status,path+" "+JSON.stringify(r.body.error));
      return r.body;
    }
    const patch = (body,status) => send("/api/season/admin/settings",body,status,"PATCH");
    await patch({name:" Spring ",regularRounds:1,playoffPlaces:size,finalsRounds:size?Math.log2(size):3});
    await run({s,client,send,patch});
  }));
}

scenario("a regular-season cap can move, but never past a draft, and late entry leaves results intact",8,
  async ({client,send,s,patch}) => {
    const draft = "/api/season/admin/rounds";
    for (const path of [draft,draft+"/generate"])
      assert.equal((await send(path,{},409)).error.code,"SEASON_ROUND_LIMIT");
    for (const body of [{name:" "},{regularRounds:0},{regularRounds:100},{lateRegistration:"yes"},{finalsRounds:2}])
      await patch(body,400);
    const data = await patch({regularRounds:10,lateRegistration:false});
    assert.equal(data.season.name,"Spring");
    assert.equal(data.season.registrationOpen,false);
    const coach = await seedCoach(client,"late");
    const teamId = await seedTeam(client,coach.id);
    const join = () => callApi("POST","/api/season/commit",{token:coach.token,body:{teamId}});
    assert.equal((await join()).body.error.code,"SEASON_REGISTRATION");
    await send("/api/finals",{entryIds:s.entryIds},409);
    assert.equal((await patch({lateRegistration:true})).season.registrationOpen,true);
    const entered = await join();
    assert.equal(entered.status,201);
    assert.deepEqual(entered.body.rounds,data.rounds);
    await send(draft+"/generate",{},201);
    await patch({regularRounds:1},409);
    assert.equal((await patch({regularRounds:2})).rounds.length,2);
  });

scenario("no bracket closes on regular standings and protects the results while coaches advance",null,
  async ({s,send,client,patch}) => {
    await send("/api/finals",{entryIds:s.entryIds},409);
    const open = {type:"open",seasonId:s.id};
    await patch({regularRounds:2});
    await send("/api/seasons",open,409);
    const {standings} = await patch({regularRounds:1});
    await send("/api/seasons",open);
    const [{snapshot}] = (await client.query("SELECT snapshot FROM season_books")).rows;
    assert.equal(snapshot.finals,null);
    assert.deepEqual(snapshot.podium,standings.slice(0,3).map(row=>row.team.id));
    const prizes = (await client.query("SELECT team_id,prize FROM season_clubs")).rows;
    assert.deepEqual(snapshot.podium.map(id=>prizes.find(p=>p.team_id===id).prize),[100,60,30]);
    await patch({regularRounds:3},409);
    await send("/api/season/admin/rounds",{},409);
  });

for (const [size, stages] of [[4,"SF"],[8,"QSF"],[16,"RQSF"]]) {
  scenario("play through the "+size+"-team bracket and archive the actual draw",size,
    async ({s,send,client,patch}) => {
      const create = entryIds => ({entryIds});
      await send("/api/finals",create(s.entryIds.slice(0,size-1)),400);
      let {finals:f} = await send("/api/finals",create(s.entryIds),201);
      const act = async (key,body={}) => {
        const reply = await send("/api/finals/"+f.id+"/"+key,{revision:f.revision,...body});
        f = reply.finals;
      };
      assert.equal(f.playoffSize,size);
      assert.equal(f.swissRounds,stages.length);
      await patch({playoffPlaces:null},409);
      await patch({finalsRounds:stages.length+1});
      f=(await callApi("GET","/api/finals",{token:s.coaches[0].token})).body.finals;
      assert.equal(f.swissRounds,stages.length+1);
      await act("limit",{swissRounds:stages.length});
      assert.equal((await callApi("GET","/api/season")).body.season.finalsRounds,stages.length);
      await patch({regularRounds:10},409);
      for (let i=0;i<stages.length;i++) {
        if (i) await act("generate");
        const pairs = f.rounds[i].pairings;
        const bracket = pairs.filter(p=>p.slot);
        assert.equal(bracket.length,size >> (i+1));
        assert.ok(bracket.every(p=>p.slot.startsWith(stages[i])));
        assert.equal(new Set(pairs.flatMap(p=>[p.homeEntryId,p.awayEntryId])).size,s.entryIds.length);
        if (!i) {
          const seed = id=>f.entries.find(e=>e.id===id).seed;
          for (const p of bracket) assert.equal(seed(p.homeEntryId)+seed(p.awayEntryId),size+1);
        }
        await act("start");
        for (const p of pairs) await act("result",{pairingId:p.id,mode:"played",
          homeTouchdowns:2,awayTouchdowns:0,homeCasualties:0,awayCasualties:0});
      }
      await act("finish",{bronzeEntryId:f.bronzeTies[0] ?? f.swiss[0].entryId});
      assert.equal(f.ranking.length,s.entryIds.length);
      await send("/api/seasons",{type:"open",seasonId:s.id});
      const [{snapshot}] = (await client.query("SELECT snapshot FROM season_books")).rows;
      assert.equal(snapshot.finals.playoffSize,size);
      assert.deepEqual(snapshot.podium,f.ranking.slice(0,3).map(row=>row.team.id));
    });
}
