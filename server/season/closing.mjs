import { normalizeDraft, rosterForStorage } from "../../src/domain/roster/schema.mjs";
import { httpError } from "../http/responses.mjs";
import { freezeRoster, snapshotSeason } from "./archive.mjs";
import { finalAdvanceProgress } from "./final-advance.mjs";

import { seasonFormat } from "./format.mjs";

export const defaults = { base:600, cap:900, safe:300, fee:20, played:10, win:20, draw:10, gold:100,
  silver:60, bronze:30, trophy:true, includeFinals:false, includeTechnical:false };

export function check(ok, code = "SEASON_ACTION") {
  if (!ok) throw httpError(409,code);
}

export function amount(value, max=100000) {
  check(Number.isSafeInteger(value) && value>=0 && value<=max);
  return value;
}

export function seasonLabel(value) {
  check(typeof value==="string" && value.trim().length && value.trim().length<=120);
  return value.trim();
}

export function settingsFor(input = {}) {
  const settings = { ...defaults };
  for (const k of ["played","win","draw","gold","silver","bronze"]) settings[k]=amount(input[k]??defaults[k]);
  for (const k of ["trophy","includeFinals","includeTechnical"]) settings[k]=(input[k]??defaults[k])===true;
  return settings;
}

export function prizeFor(snapshot,id,settings) {
  const place = snapshot.podium.indexOf(id);
  if (place>=0 && place<3) return settings[["gold","silver","bronze"][place]];
  const s=snapshot.stats[id];
  return s ? s.played*settings.played+s.wins*settings.win+s.draws*settings.draw : 0;
}

export async function audit(db,sid,actor,action,team=null,details={}) {
  await db.query("INSERT INTO season_journal(season_id,actor,action,team_id,details) VALUES ($1,$2,$3,$4,$5)",
    [sid,actor.id,action,team,details]);
}

export async function closingChecks(db,sid,lock=false) {
  const finals=(await db.query("SELECT status FROM finals WHERE season_id=$1"+(lock?" FOR UPDATE":""),[sid])).rows[0];
  const teams=(await db.query(`SELECT club.*,u.login,e.withdrawn_at,e.opening_roster,e.withdrawal_roster
    FROM season_entries e JOIN saved_teams club ON club.id=e.saved_team_id JOIN users u ON u.id=e.user_id
    WHERE e.season_id=$1 ORDER BY club.id ${lock?"FOR UPDATE OF club":""}`,[sid])).rows;
  const ids=teams.filter(club=>!club.withdrawn_at).map(club=>club.id);
  const pending=(await db.query(`SELECT m.id,m.home_team_name AS home,m.away_team_name AS away,m.match_kind AS kind
    FROM match_pairing_context m LEFT JOIN match_post_games g ON g.pairing_id=m.id
    WHERE (m.season_id=$1 OR (m.match_kind='friendly' AND (m.home_team_id=ANY($2) OR m.away_team_id=ANY($2))))
      AND ((m.result_status IS DISTINCT FROM 'confirmed' AND (m.away_team_id IS NOT NULL OR m.finals_proxy))
        OR g.state->>'status' NOT IN ('completed','adjudicated') OR cardinality(m.finals_bye_mvps)=0)`,[sid,ids])).rows;
  const draft=(await db.query("SELECT id FROM season_rounds WHERE season_id=$1 AND status='draft'",[sid])).rowCount;
  const [s] = (await db.query("SELECT * FROM seasons WHERE id=$1",[sid])).rows;
  const regularOnly=s.playoff_places===null;
  const complete=regularOnly ? !draft && !pending.length && !!(await db.query(
    "SELECT FROM season_rounds WHERE season_id=$1 AND status<>'draft' AND round_number>=COALESCE($2,1)",
    [sid,s.regular_rounds])).rowCount : finals?.status==="completed";
  return {teams, checks:{regularOnly,complete,pending,draft,ready:complete&&!draft&&!pending.length&&!!ids.length}};
}

export async function openBook(db,season,actor,action,data) {
  check(actor.is_admin && season.status==="active");
  const {teams,checks}=await closingChecks(db,season.id,true);
  check(checks.ready,"SEASON_PENDING");
  const settings=settingsFor(action.settings);
  const snapshot=await snapshotSeason(db,season,data,settings);
  await db.query("INSERT INTO season_books(season_id,settings,snapshot) VALUES($1,$2,$3)",[season.id,settings,snapshot]);
  for (const team of teams) {
    const first=team.opening_roster??(await db.query(`SELECT a.before_roster FROM match_post_applications a
      JOIN match_pairing_context m ON m.id=a.pairing_id WHERE a.saved_team_id=$1 AND m.season_id=$2 ORDER BY a.created_at LIMIT 1`,
      [team.id,season.id])).rows[0]?.before_roster;
    const freeze=r=>r?freezeRoster(r,team.base_team_slug,data):null;
    const roster=rosterForStorage(normalizeDraft(team.withdrawal_roster??team.roster));
    await db.query(`INSERT INTO season_clubs(season_id,team_id,owner_id,name,login,slug,logo,phase,opening,ending,roster,prize,progress)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [season.id,team.id,team.user_id,team.name,team.login,team.base_team_slug,team.logo_data,
        team.withdrawn_at?"withdrawn":"grading",freeze(first),freeze(roster),roster,
        team.withdrawn_at?0:prizeFor(snapshot,team.id,settings),team.withdrawn_at?{}:await finalAdvanceProgress(db,team.id)]);
  }
  await audit(db,season.id,actor,"open",null,settings);
}

export async function saveTeam(db,teamId,roster) {
  await db.query("SELECT set_config('gata.closing_team',$1,true)",[teamId]);
  await db.query(`UPDATE saved_teams SET roster=$2,revision=revision+1,updated_at=now() WHERE id=$1`,[teamId,roster]);
}

async function closeBook(db,book) {
  const rows=(await db.query("SELECT * FROM season_clubs WHERE season_id=$1 ORDER BY team_id FOR UPDATE",[book.season_id])).rows;
  check(rows.every(r=>["withdrawn","ready"].includes(r.phase)),"SEASON_PENDING");
  for (const r of rows.filter(r=>r.phase==="ready")) {
    const safe=Number(r.before_draft.coachesSafe||0);
    await db.query("INSERT INTO coach_funds(owner_id,season_id,team_id,kind,amount) VALUES($1,$2,$3,'close',$4)",
      [r.owner_id,book.season_id,r.team_id,safe]);
    await saveTeam(db,r.team_id,{...r.roster,treasury:r.before_draft.treasury,coachesSafe:0});
  }
  const args=[book.season_id];
  await db.query("UPDATE season_clubs SET phase='frozen',revision=revision+1 WHERE season_id=$1 AND phase='ready'",args);
  await db.query("UPDATE season_books SET closed_at=now() WHERE season_id=$1",args);
  await db.query("UPDATE seasons SET status='archived',updated_at=now() WHERE id=$1",args);
}

export async function manageBook(db,book,actor,a) {
  check(actor.is_admin && !book.closed_at && a.revision===book.revision,"SEASON_CHANGED");
  const sid=book.season_id;
  let details={};
  if (a.type==="close") await closeBook(db,book);
  else if (a.type==="award") {
    const club=(await db.query("SELECT * FROM season_clubs WHERE season_id=$1 AND team_id=$2",[sid,a.teamId])).rows[0];
    check(club && (!a.playerId || club.roster.players.some(player=>player.id===a.playerId)));
    details={title:seasonLabel(a.title),teamId:club.team_id,playerId:a.playerId||null};
    await db.query("UPDATE season_books SET awards=awards || jsonb_build_array($2::jsonb) WHERE season_id=$1",[sid,details]);
  } else if (a.type==="remove-award") {
    details={index:amount(a.index,book.awards.length-1)};
    await db.query("UPDATE season_books SET awards=awards - $2::integer WHERE season_id=$1",[sid,a.index]);
  } else if (a.type==="cancel") {
    check(!(await db.query("SELECT 1 FROM season_clubs WHERE season_id=$1 AND revision>1",[sid])).rowCount);
    await db.query("DELETE FROM season_books WHERE season_id=$1",[sid]);
  } else check(false);
  await audit(db,sid,actor,a.type,a.teamId,details);
}

export async function nextSeason(db,previous,actor,a) {
  check(actor.is_admin && previous.status==="archived");
  check(!(await db.query("SELECT 1 FROM seasons WHERE status='active'")).rowCount,"SEASON_CHANGED");
  const format=seasonFormat(a,{regular_rounds:10,playoff_places:8,finals_rounds:3,late_registration:true});
  if (!format.regularRounds) throw httpError(400,"FIELD_INVALID",{field:"regularRounds"});
  const next=(await db.query("INSERT INTO seasons(name,regular_rounds,playoff_places,finals_rounds,late_registration) VALUES($1,$2,$3,$4,$5) RETURNING id",
    [format.name,format.regularRounds,format.playoffPlaces,format.finalsRounds,format.lateRegistration])).rows[0];
  await audit(db,previous.id,actor,"new-season",null,{name:a.name,id:next.id});
  return next.id;
}
