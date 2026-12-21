import assert from "node:assert/strict";
import test from "node:test";
import { withApiDatabase, callApi } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";
import { seedSeason } from "./helpers/season-cases.mjs";

function fixture({id,coaches,teams}) {
  const get = async (suffix="",i=0) => {
    const r=await callApi("GET","/api/seasons?id="+id+suffix,{token:coaches[i]?.token});
    assert.equal(r.status,200,JSON.stringify(r.body.error));
    return r.body;
  };
  const club = async i => (await get("&mode=club&team="+teams[i].id,i)).club;
  async function act(type,i=null,fields={},status=200,as=i??0) {
    const revision=i!==null?(await club(i)).revision:type==="open"?undefined:(await get()).revision;
    const body={type,seasonId:id,teamId:teams[i]?.id,revision,...fields};
    const r=await callApi("POST","/api/seasons",{token:coaches[as].token,body});
    assert.equal(r.status,status,type+" "+JSON.stringify(r.body.error));
    return r.body;
  }
  async function finish() {
    for(let i=0;i<teams.length;i++) await act("ready",i);
    await act("close");
  }
  return {id,get,club,act,finish,teams,coaches};
}

test("closing player corrections require ownership, admin rights and the current editable revision", {skip:scratchSkip},
  ()=>withApiDatabase(async ({client})=>{
    const a=fixture(await seedSeason(client));
    await a.act("open");
    const initial=await a.club(1);
    const edit={playerId:"p0",form:{number:"42",name:"New name"}};
    const fix={playerId:"p0",form:{admin:{price:"65",add:["Guard"],remove:[]},stats:{ma:1}}};
    await a.act("grad-edit",1,edit,409,2);
    await a.act("grad-edit",1,{...edit,form:{...edit.form,captain:false}},409);
    await a.act("grad-edit",1,{...edit,form:{...edit.form,stats:{ma:2}}},409);
    await a.act("grad-edit",1,{...edit,form:{...edit.form,number:"2"}},409);
    await a.act("grad-edit",1,{...edit,playerId:"missing"},409);
    await a.act("grad-fix",1,fix,409);
    await a.act("grad-fix",1,{...fix,form:{...fix.form,stats:{ma:44}}},409,0);
    await a.act("grad-fix",1,{...fix,form:{admin:{price:"-2",add:[],remove:[]}}},409,0);
    assert.deepEqual(await a.club(1),initial);
    await a.act("grad-edit",1,edit);
    await a.act("grad-fix",1,{...fix,revision:initial.revision},409,0);
    await a.act("grad-fix",1,fix,200,0);
    const revised=await a.club(1);
    const p=revised.roster.players[0];
    assert.equal(p.name,"New name");
    assert.equal(p.isCaptain,true);
    assert.deepEqual(p.spp,initial.roster.players[0].spp);
    assert.deepEqual(revised.progress,initial.progress);
    assert.equal(revised.roster.treasury,initial.roster.treasury);
    assert.equal(p.statMods.ma,1);
    assert.equal(p.adminEdit.value,65);
    await a.act("ready",1);
    await a.act("grad-edit",1,{...edit,form:{name:"Changed",number:"44"}},409);
    await a.act("grad-fix",1,{...fix,form:{...fix.form,stats:{st:1}}},409,0);
    await a.act("unlock",1);
    await a.act("grad-edit",1,{...edit,form:{...edit.form,captain:false}},200,0);
    assert.equal(Boolean((await a.club(1)).roster.players[0].isCaptain),false);
    assert.ok((await a.get()).history.some(e=>e.action==="grad-fix"&&e.details.player==="p0"));
  }));

test("closing gates, one final upgrade, paused through a season and registered once with a stable career", {skip:scratchSkip},
  ()=>withApiDatabase(async ({client})=>{
    const a=fixture(await seedSeason(client));
    const teamId=a.teams[1].id;
    const rosterPhase=async (expected)=>{
      for (const [index, path] of [[1,"/api/teams/"],[0,"/api/admin/teams/"]]) {
        const response=await callApi("GET",path+teamId,{token:a.coaches[index].token});
        assert.equal(response.status,200);
        assert.equal(response.body.team.heldPhase,expected);
        assert.equal(response.body.team.heldSeasonId,expected ? a.id : undefined);
      }
    };
    await rosterPhase(undefined);
    await a.act("open",null,{},409,1);
    await a.act("open");
    await rosterPhase("grading");
    await a.act("close",null,{},409);
    await a.act("ready",1,{},409,2);
    await a.act("award",null,{teamId,title:"Best defence",playerId:"p0"});
    await a.act("grad-take",1,{playerId:"p0",advancementType:"primary",grant:{skill:"Block"}});
    const edit={playerId:"p0",form:{name:"Renamed",number:"42"}};
    const fix={playerId:"p0",form:{admin:{price:"65",add:["Guard"],remove:["Block"]},stats:{ma:1}}};
    await a.act("grad-edit",1,edit);
    await a.act("grad-fix",1,fix,200,0);
    await a.act("deposit",1,{amount:15});
    await a.act("ready",1);
    await rosterPhase("ready");
    await a.act("deposit",1,{amount:5},409);
    await a.act("unlock",1);
    await a.finish();
    await rosterPhase("frozen");
    const original=await a.club(1);
    assert.equal(original.status,"frozen");
    assert.equal(original.wallet.balance,95);
    await a.act("rd-start",1,{},409);
    const readArchive=async i=>(await a.get("&mode=archive",i)).teams.find(c=>c.teamId===teamId);
    const before=await readArchive(1);
    assert.equal(before.before.players[0].advancements.length,before.end.players[0].advancements.length+1);
    assert.equal(before.after,null);
    assert.equal(before.end.players[0].name,"Aram");
    const edited = roster => {
      const p=roster.players.find(player=>player.id==="p0");
      assert.equal(p.name,"Renamed");
      assert.equal(Number(p.number),42);
      assert.equal(p.statMods.ma,1);
      assert.deepEqual(p.adminEdit,{value:65,add:["Guard"],remove:["Block"]});
      assert.equal(p.archive.value,65);
    };
    edited(before.before);
    await a.act("grad-edit",1,{...edit,form:{name:"Late",number:"44"}},409);
    await a.act("grad-fix",1,{...fix,form:{...fix.form,stats:{st:1}}},409,0);
    assert.equal((await readArchive(-1)).before.treasury,undefined);
    assert.equal((await a.get("&mode=archive")).awards[0].title,"Best defence");
    await a.act("new-season",null,{name:"Skipped",regularRounds:1});
    const b=fixture(await seedSeason(client));
    await b.act("open");
    await b.finish();
    const {id:target}=await b.act("new-season",null,{name:"Return",regularRounds:10,playoffPlaces:16,
      finalsRounds:5,lateRegistration:false});
    const {season}= (await callApi("GET","/api/season")).body;
    assert.equal(season.name,"Return");
    assert.deepEqual([season.regularRounds,season.playoffPlaces,season.finalsRounds,season.lateRegistration],[10,16,5,false]);
    assert.equal(season.registrationOpen,true);
    assert.deepEqual((await a.club(1)).roster,original.roster);
    const bypass=await callApi("POST","/api/season/commit",{token:a.coaches[1].token,body:{teamId}});
    assert.equal(bypass.status,409);
    const transfer=(type,fields={},status=200)=>a.act("rd-"+type,1,{target,...fields},status);
    await transfer("start");
    await transfer("next");
    await transfer("roll-all");
    await transfer("roll-all",{},409);
    await transfer("next");
    await transfer("safe",{amount:20});
    await transfer("keep-all");
    await transfer("lock");
    await transfer("next");
    await transfer("next");
    const token=b.coaches[0].token;
    const next=await callApi("POST","/api/season/admin/rounds",{token,body:{}});
    assert.equal(next.status,201);
    assert.equal(next.body.season.registrationOpen,false);
    await transfer("register",{},409);
    const reopened=await callApi("PATCH","/api/season/admin/settings",{token,body:{lateRegistration:true}});
    assert.equal(reopened.body.season.registrationOpen,true);
    await transfer("register");
    await rosterPhase(undefined);
    await transfer("register",{},409);
    const returned=await a.club(1);
    assert.equal(returned.status,"done");
    assert.equal(returned.wallet.balance,75);
    const after=await readArchive(1);
    assert.deepEqual(after.before,before.before);
    assert.deepEqual(after.end,before.end);
    edited(after.after);
    assert.equal(after.after.players[0].completedContracts,1);
    const entries=(await client.query("SELECT season_id FROM season_entries WHERE saved_team_id=$1",[teamId])).rows;
    assert.deepEqual(new Set(entries.map(r=>r.season_id)),new Set([a.id,target]));
  }));

test("unfinished healing survives a missed registration, old deadlines cannot lock coaches out and a stale tab cannot spend twice", {skip:scratchSkip},
  ()=>withApiDatabase(async ({client})=>{
    const a=fixture(await seedSeason(client));
    await a.act("open");
    await a.act("cancel");
    await a.act("open",null,{settings:{deadline:"2000-01-01T00:00:00Z"}});
    assert.equal(Object.hasOwn((await a.get()).settings,"deadline"),false);
    await a.act("ready",1);
    await a.act("unlock",1);
    await a.act("prize",1,{amount:80,reason:"Fair play"},200,0);
    await a.act("deadline",null,{deadline:"2000-01-01T00:00:00Z"},409);
    const {revision}=await a.club(1);
    await a.act("deposit",1,{amount:30,revision});
    await a.act("deposit",1,{amount:60,revision},409);
    await a.finish();
    const {id:target}=await a.act("new-season",null,{name:"Registration",regularRounds:1});
    await a.act("rd-start",0,{target});
    await a.act("rd-next",0,{target});
    await a.act("rd-roll-all",0,{target});
    const rolled=await a.club(0);
    assert.equal(rolled.trophy,true);
    assert.ok(rolled.draft.heal.every(d=>d.value>0));
    const b=fixture(await seedSeason(client));
    await a.act("rd-next",0,{target},409);
    await b.act("open");
    await b.finish();
    const c=await b.act("new-season",null,{name:"Next registration"});
    await a.act("rd-next",0,{target:c.id},409);
    await a.act("rd-resume",0,{target:c.id});
    const resumed=await a.club(0);
    assert.equal(resumed.trophy,false);
    assert.deepEqual(resumed.draft.heal,rolled.draft.heal);
    await a.act("rd-next",0,{target:c.id});
    assert.equal((await a.club(0)).draft.team.startingRerolls,0);
    await a.act("retire",1);
    await a.act("rd-start",1,{target:c.id},409);
    assert.equal((await a.club(1)).wallet.balance,110);
  }));
