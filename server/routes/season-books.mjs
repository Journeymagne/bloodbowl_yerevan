import { currentUser } from "../auth/session.mjs";
import { httpError, readJson, sendJson } from "../http/responses.mjs";
import { withTransaction } from "../db/transaction.mjs";
import { matchReference } from "../domain/match-reference.mjs";
import { closingChecks, check, defaults, manageBook, nextSeason, openBook } from "../season/closing.mjs";
import { coachAccount, fundNew, holdsTrophy, lastClosed, registration, updateClub, workingRoster } from "../season/transfers.mjs";

const uuid = value => typeof value==="string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const owns = (r,user) => !!user && (user.is_admin || r.owner_id===user.id);
const identify = r => ({ teamId:r.team_id,userId:r.owner_id,name:r.name,login:r.login,baseTeamSlug:r.slug,
  withdrawn:r.phase==="withdrawn",prize:r.prize,status:r.phase,revision:r.revision,target:r.target });

function archiveTeam(r,user) {
  const roster = value => {
    if (!value || owns(r,user)) return value;
    const {treasury,coachesSafe,...visible}=value;
    return visible;
  };
  return {...identify(r),logo:r.logo,start:roster(r.opening),end:roster(r.ending),
    before:roster(r.before_draft),after:roster(r.after_draft)};
}

async function dashboard(db,user,target) {
  const seasons=(await db.query(`SELECT s.id,s.name,s.status,s.current_round AS round,b.opened_at AS opened,b.closed_at AS closed,
    (SELECT count(*)::int FROM season_entries WHERE season_id=s.id AND withdrawn_at IS NULL) AS teams,
    (SELECT count(*)::int FROM match_pairing_context WHERE season_id=s.id AND result_status='confirmed') AS games,
    (SELECT jsonb_agg(c.name ORDER BY p.idx) FROM jsonb_array_elements_text(b.snapshot->'podium') WITH ORDINALITY p(id,idx)
      JOIN season_clubs c ON c.season_id=s.id AND c.team_id=p.id::uuid) AS podium
    FROM seasons s LEFT JOIN season_books b ON b.season_id=s.id ORDER BY s.created_at DESC`)).rows;
  if (!user) return {seasons};
  const clubs=(await db.query(`SELECT c.season_id,c.team_id,c.name,c.login,c.phase,c.owner_id,s.name AS source
    FROM season_clubs c JOIN seasons s ON c.season_id=s.id
    WHERE ($2 OR c.owner_id=$1) AND c.phase NOT IN ('withdrawn','done','retired')
    ORDER BY s.created_at DESC,c.name`,[user.id,user.is_admin])).rows;
  const drafts=(await db.query(`SELECT id,name FROM saved_teams t WHERE user_id=$1 AND stage='draft' AND NOT club_held(id)
    AND NOT EXISTS(SELECT FROM season_entries WHERE saved_team_id=t.id)
    AND NOT EXISTS(SELECT FROM coach_funds WHERE team_id=t.id AND kind='new')`,[user.id])).rows;
  return {seasons,clubs,drafts,wallet:await coachAccount(db,user.id,target?.id)};
}

async function career(db,id,user) {
  const rows=(await db.query(`SELECT c.*,b.snapshot->'players' AS players,b.snapshot->'awards' AS medals,s.name AS season
    FROM season_clubs c JOIN seasons s ON s.id=c.season_id JOIN season_books b ON b.season_id=s.id
    WHERE c.team_id=$1 AND b.closed_at IS NOT NULL ORDER BY s.created_at`,[id])).rows;
  return rows.map(r=>({season:r.season,id:r.season_id,team:archiveTeam(r,user),
    players:r.players.filter(p=>p.teamId===id),medals:r.medals.filter(p=>p.teamId===id)}));
}

async function read(db,user,params) {
  const admin=!!user?.is_admin, target=await registration(db);
  const base={admin,target,userId:user?.id};
  const sid=params.get("id"), team=params.get("team"), mode=params.get("mode");
  if (!sid) return {...base,...await dashboard(db,user,target)};
  if (!uuid(sid)||team&&!uuid(team)) throw httpError(404,"ROUTE_NOT_FOUND");
  if (["career","club"].includes(mode) && !team) throw httpError(404,"ROUTE_NOT_FOUND");
  if (mode==="career") return {...base,career:await career(db,team,user)};
  const s=(await db.query("SELECT * FROM seasons WHERE id=$1",[sid])).rows[0];
  if (!s) throw httpError(404,"ROUTE_NOT_FOUND");
  const book=(await db.query("SELECT * FROM season_books WHERE season_id=$1",[sid])).rows[0];
  const {deadline, ...settings}=book?.settings??defaults;
  const main={...base,id:s.id,name:s.name,settings,closedAt:book?.closed_at,revision:book?.revision};
  if (!book) {
    check(admin && s.status==="active" && !mode,"SEASON_LOCKED");
    const {checks,teams}=await closingChecks(db,sid);
    return {...main,checks,teams:teams.filter(r=>!r.withdrawn_at).map(r=>({teamId:r.id,name:r.name,login:r.login}))};
  }
  if (mode==="club") {
    const r=(await db.query("SELECT * FROM season_clubs WHERE season_id=$1 AND team_id=$2",[sid,team])).rows[0];
    check(r&&owns(r,user),"SEASON_LOCKED");
    const wallet=await coachAccount(db,r.owner_id,target?.id,team);
    return {...main,club:{...identify(r),source:sid,progress:r.progress,draft:r.draft,roster:workingRoster(r),
      deposit:r.deposit,wallet,available:wallet.available,trophy:holdsTrophy(book,r,await lastClosed(db))}};
  }
  const rows=(await db.query("SELECT * FROM season_clubs WHERE season_id=$1 ORDER BY name",[sid])).rows;
  if (mode==="archive") {
    check(book.closed_at,"SEASON_LOCKED");
    return {...main,snapshot:book.snapshot,teams:rows.map(r=>archiveTeam(r,user)),awards:book.awards};
  }
  const teams=rows.map(r=>({...identify(r),players:r.roster.players.map(({id,name,number})=>({id,name,number})),
    stats:book.snapshot.stats[r.team_id],stage:r.draft?.stage}));
  const history=admin?(await db.query(`SELECT j.team_id,j.action,j.created_at,j.details,u.login FROM season_journal j
      LEFT JOIN users u ON u.id=j.actor WHERE season_id=$1 AND j.action<>'deadline' ORDER BY j.id DESC`,[sid])).rows:[];
  return {...main,teams,history,awards:book.awards,medals:book.snapshot.awards,podium:book.snapshot.podium};
}

async function mutate(db,user,a) {
  const s=(await db.query("SELECT * FROM seasons WHERE id=$1 FOR UPDATE",[a.seasonId])).rows[0];
  check(s);
  if (a.type==="new-season") return {id:await nextSeason(db,s,user,a)};
  if (a.type==="fund") {
    await fundNew(db,user,s.id,a);
    return {id:s.id};
  }
  const book=(await db.query("SELECT * FROM season_books WHERE season_id=$1 FOR UPDATE",[s.id])).rows[0];
  const data=await matchReference();
  if (a.type==="open") {
    check(!book,"SEASON_CHANGED");
    await openBook(db,s,user,a,data);
  } else {
    check(book,"SEASON_CHANGED");
    if (["close","award","remove-award","cancel"].includes(a.type)) await manageBook(db,book,user,a);
    else await updateClub(db,book,user,a,data);
    await db.query("UPDATE season_books SET revision=revision+1 WHERE season_id=$1",[s.id]);
  }
  return {id:s.id};
}

export async function handleSeasonBooks(request,response,url) {
  if (url.pathname!=="/api/seasons") return false;
  const user=await currentUser(request);
  if (request.method==="GET") {
    sendJson(response,200,await withTransaction(db=>read(db,user,url.searchParams),{readOnly:true}));
    return true;
  }
  if (request.method!=="POST") return false;
  if (!user) throw httpError(401,"NOT_AUTHORIZED");
  const a=await readJson(request);
  if (!uuid(a?.seasonId)||typeof a.type!=="string"||a.teamId&&!uuid(a.teamId)) throw httpError(400,"SEASON_ACTION");
  try {
    sendJson(response,200,await withTransaction(db=>mutate(db,user,a)));
  } catch (e) {
    if (e.code==="23505") throw httpError(409,"SEASON_CHANGED");
    if (!e.status && /^(?:RD_|ADVANCE_|DICE_|GRAD_)/.test(e.code)) throw httpError(409,e.code);
    throw e;
  }
  return true;
}
