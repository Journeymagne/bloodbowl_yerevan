import { applyFix, editPlayer } from "../../src/domain/roster/edits.mjs";
import { refuseSharedPlayerId } from "../domain/roster.mjs";
import { redraftStep } from "../../src/domain/redraft.mjs";
import { serverDie } from "../api/dice-rolls.mjs";
import { finalAdvance } from "./final-advance.mjs";
import { amount, audit, check, seasonLabel, saveTeam } from "./closing.mjs";
import { freezeRoster } from "./archive.mjs";
import { refuseWhilePlaying } from "./live-match.mjs";

export function workingRoster(row) {
  return {...row.roster, treasury:Number(row.roster.treasury||0)+row.prize-row.deposit,
    coachesSafe:Number(row.roster.coachesSafe||0)+row.deposit};
}

export async function registration(db,lock=false) {
  const result=await db.query(`SELECT s.id,s.name FROM seasons s WHERE registration_open(s)
    ${lock?"FOR UPDATE":""}`);
  return result.rows[0]??null;
}

export async function coachAccount(db,owner,target,except=null) {
  const history=(await db.query(`SELECT f.season_id,s.name AS season,t.name AS team,f.kind,f.amount,f.created_at
    FROM coach_funds f JOIN seasons s ON s.id=f.season_id JOIN saved_teams t ON t.id=f.team_id
    WHERE owner_id=$1 ORDER BY f.id DESC`,[owner])).rows;
  const balance=history.reduce((n,f)=>n+f.amount,0);
  const spent=history.filter(f=>f.season_id===target&&f.amount<0).reduce((n,f)=>n-f.amount,0);
  const reserved=Number((await db.query(`SELECT coalesce(sum((draft->>'safe')::numeric),0) AS reserved
    FROM season_clubs WHERE owner_id=$1 AND phase='drafting' AND team_id IS DISTINCT FROM $2`,
    [owner,except])).rows[0].reserved);
  const available=target?Math.max(0,Math.floor(Math.min(balance,300-spent)-reserved)):0;
  return {history,balance,spent,reserved,available};
}

async function debit(db,row,target,kind,value) {
  await db.query("INSERT INTO coach_funds(owner_id,season_id,team_id,kind,amount) VALUES($1,$2,$3,$4,$5)",
    [row.owner_id,target,row.team_id,kind,-value]);
}

// Permit a coach starting over with a fresh draft to draw on a former team's safe.
export async function fundNew(db,actor,target,a) {
  const season=await registration(db,true);
  check(season?.id===target,"SEASON_REGISTRATION");
  await db.query("SELECT id FROM users WHERE id=$1 FOR UPDATE",[actor.id]);
  const r=(await db.query(`SELECT * FROM saved_teams t WHERE id=$1 AND user_id=$2 AND stage='draft'
    AND NOT club_held(t.id) AND NOT EXISTS(SELECT FROM season_entries WHERE saved_team_id=t.id)
    AND NOT EXISTS(SELECT FROM coach_funds WHERE team_id=t.id AND kind='new') FOR UPDATE`,[a.teamId,actor.id])).rows[0];
  check(r && a.amount>0);
  await refuseWhilePlaying(db,r.id);
  const value=amount(a.amount,(await coachAccount(db,actor.id,target)).available);
  await debit(db,{owner_id:actor.id,team_id:r.id},target,"new",value);
  await saveTeam(db,r.id,{...r.roster,treasury:Number(r.roster.treasury||0)+value});
  await audit(db,target,actor,"fund",r.id,{value});
}

// Only the closing copy is writable. The book and club are locked and the
// revision was checked by updateClub before this point.
function editFinalPlayer(r, a, actor, data) {
  const { playerId, form } = a;
  check(typeof playerId === "string" && r.roster.players.some(p => p.id === playerId));
  refuseSharedPlayerId(r.roster, playerId);
  check(form && typeof form === "object" && !Array.isArray(form));
  if (a.type === "grad-edit") {
    const keys = actor.is_admin ? ["name", "number", "captain"] : ["name", "number"];
    check(Object.keys(form).every(key => keys.includes(key)));
    check(typeof form.name === "string" && !form.name.includes("\0") && typeof form.number === "string");
    check(form.captain === undefined || typeof form.captain === "boolean");
    const result = editPlayer(r.roster, playerId, form);
    check(result.applied && result.changed);
    return;
  }
  check(actor.is_admin, "SEASON_LOCKED");
  const race = data.teams.find(team => team.slug === r.slug);
  check(race && typeof form.admin?.price === "string");
  check(Object.keys(form).every(key => ["niggling","lasting","stats","contracts","favoured","dropSkills","admin"].includes(key)));
  const result = applyFix(race, r.roster, playerId, form);
  check(result.applied && result.changed);
}

async function grading(db,book,r,a,actor,data,extra) {
  check(!book.closed_at && ["grading","ready"].includes(r.phase),"SEASON_LOCKED");
  if (a.type==="unlock") {
    check(r.phase==="ready");
    r.phase="grading";r.before_draft=null;
    return;
  }
  check(r.phase==="grading");
  if (a.type==="grad-edit" || a.type==="grad-fix") {
    editFinalPlayer(r,a,actor,data);
    extra.player=a.playerId;
  } else if (a.type==="prize") {
    check(actor.is_admin);
    extra.reason=seasonLabel(a.reason);
    r.prize=extra.prize=amount(a.amount);
    r.deposit=Math.min(r.deposit,r.prize);
  } else if (a.type==="deposit") {
    r.deposit=extra.deposit=amount(a.amount,r.prize);
  } else if (a.type==="ready") {
    r.phase="ready";
    r.before_draft=freezeRoster(workingRoster(r),r.slug,data);
  } else {
    check(a.type.startsWith("grad-"));
    const race=data.teams.find(team=>team.slug===r.slug);
    const result=await finalAdvance({db,teamId:r.team_id,roster:r.roster,race,skillGroups:data.skillGroups,
      action:a,actor,progress:r.progress,rng:serverDie});
    r.roster=result.roster;r.progress=result.progress;
    extra.player=a.playerId;
    extra.result=a.type==="grad-roll"?r.progress.waiting[0]:r.progress.taken.at(-1);
  }
}

export function holdsTrophy(book,r,last) {
  return book.settings.trophy && book.snapshot.podium[0]===r.team_id && book.season_id===last;
}

export async function lastClosed(db) {
  return (await db.query("SELECT season_id FROM season_books WHERE closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 1")).rows[0]?.season_id;
}

async function transfer(db,book,r,a,actor,data,extra) {
  check(book.closed_at && ["frozen","drafting"].includes(r.phase),"SEASON_LOCKED");
  if (a.type==="retire") {
    r.phase="retired";r.target=null;
    return;
  }
  const target=await registration(db,true);
  check(target && target.id===a.target && target.id!==r.season_id,"SEASON_REGISTRATION");
  check(!(await db.query("SELECT FROM season_entries WHERE season_id=$1 AND user_id=$2 AND withdrawn_at IS NULL",
    [target.id,r.owner_id])).rowCount,"ENTRY_ALREADY_COMMITTED");
  await db.query("SELECT id FROM users WHERE id=$1 FOR UPDATE",[r.owner_id]);
  const {available}=await coachAccount(db,r.owner_id,target.id,r.team_id);
  const trophy=holdsTrophy(book,r,await lastClosed(db));
  const race=data.teams.find(team=>team.slug===r.slug);
  if (r.target && r.target!==target.id) {
    check(a.type==="rd-resume","SEASON_REGISTRATION");
    check(r.draft.safe<=available,"RD_SAFE");
    if (r.draft.stage==="summary") r.draft.stage="build";
    if (r.draft.team && r.draft.seasonTrophy && !trophy)
      r.draft.team.startingRerolls=Math.max(0,r.draft.team.startingRerolls-1);
    r.draft.seasonTrophy=trophy;r.target=target.id;
    return;
  }
  check((r.phase==="frozen")===(a.type==="rd-start"));
  r.target=target.id;
  const result=redraftStep({roster:{...workingRoster(r),coachesSafe:0},race,skillGroups:data.skillGroups,action:a,
    draft:r.draft,available,trophy,rng:serverDie});
  r.draft=result.draft;r.draft.seasonTrophy=trophy;r.phase="drafting";
  extra.stage=r.draft.stage;extra.target=target.id;
  if (a.type.startsWith("rd-roll")) extra.rolls=r.draft[r.draft.stage];
  if (!result.roster) return;
  check(a.type==="rd-register" && result.spent<=available);
  r.phase="done";
  const roster={...result.roster,coachesSafe:0};
  r.after_draft=freezeRoster(roster,r.slug,data);
  await debit(db,r,target.id,"redraft",result.spent);
  await saveTeam(db,r.team_id,roster);
}

export async function updateClub(db,book,actor,a,data) {
  const sid=book.season_id;
  const r=(await db.query("SELECT * FROM season_clubs WHERE season_id=$1 AND team_id=$2 FOR UPDATE",[sid,a.teamId])).rows[0];
  check(r && (actor.is_admin||r.owner_id===actor.id),"SEASON_LOCKED");
  check(a.revision===r.revision,"SEASON_CHANGED");
  const extra={};
  if (a.type.startsWith("rd-") || a.type==="retire") await transfer(db,book,r,a,actor,data,extra);
  else await grading(db,book,r,a,actor,data,extra);
  await db.query(`UPDATE season_clubs SET revision=revision+1,phase=$3,prize=$4,deposit=$5,roster=$6,progress=$7,
    before_draft=$8,draft=$9,after_draft=$10,target=$11 WHERE season_id=$1 AND team_id=$2`,
    [sid,r.team_id,r.phase,r.prize,r.deposit,r.roster,r.progress,r.before_draft,r.draft,r.after_draft,r.target]);
  if (a.type==="rd-register") {
    await db.query("INSERT INTO season_entries(season_id,user_id,saved_team_id) VALUES($1,$2,$3)",[r.target,r.owner_id,r.team_id]);
  }
  await audit(db,sid,actor,a.type,r.team_id,extra);
}
