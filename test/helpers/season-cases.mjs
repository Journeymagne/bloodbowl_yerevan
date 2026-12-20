import { callApi, seedCoach, seedTeam } from "./api-db.mjs";
import { matchReference } from "../../server/domain/match-reference.mjs";
import { scoreLeagueResult } from "../../server/season/scoring.mjs";
import { hirePlayer, newBuild } from "../../src/domain/roster/build.mjs";
import { rosterForStorage } from "../../src/domain/roster/schema.mjs";
import { selectedRosterPlayers } from "../../src/domain/roster/players.mjs";
import { playerProfile } from "../../src/domain/match/roster.mjs";
import { calculateRosterCosts } from "../../src/domain/roster/costs.mjs";

const names = ["Ararat Falcons", "Canyon Bears", "Amber Wolves", "Lori Stags",
  "Sevan Storm", "Mountain Lynx", "Shirak Foxes", "Apricot Knights",
  "Gyumri Kings", "Vanadzor Owls", "Garni Rams", "Dvin Lions",
  "Areni Vipers", "Meghri Hawks", "Dilijan Oaks", "Jermuk Giants"];

function openingTeam(race, name) {
  const draft = newBuild(race, { name });
  for (const row of [0, 0, 0, 0, 0, 1, 2, 3, 4, 4]) hirePlayer(race, draft, row);
  draft.players.forEach((player, i) => {
    player.id = "p" + i;
    player.name = ["Aram", "Tigran", "Davit", "Arsen", "Gor", "Artur", "Ruben", "Vahan", "Hayk", "Levon"][i];
  });
  draft.players[0].isCaptain = true;
  draft.players[0].spp = { bonus: 10 };
  return rosterForStorage({ ...draft, treasury: 45, coachesSafe: 80, apothecary: 1, startingRerolls: 1, dedicatedFans: 3 });
}

async function recordSide(db, race, pairing, side, team, score) {
  const before = team.roster;
  const after = structuredClone(before);
  const players = selectedRosterPlayers(race, before).map(playerProfile);
  const snapshot = { players, ctv: { total: calculateRosterCosts(race, before).total }, fanFactor: 6, purchases: [] };
  after.treasury = 95;
  after.players[0].spp.touchdowns = score;
  Object.assign(after.players[1], { skipNextGame: true, absence: { code: "niggling" }, nigglingInjuries: 1, niglingInjury: true });
  Object.assign(after.players[2], { temporarilyRetired: true, skipNextGame: true, absence: { code: "lasting", stat: "ma" },
    statMods: { ma: -1 }, injuryStatMods: { ma: -1 } });
  after.players[3].acquiredHatreds = [{ id: "grudge", keyword: "Orc", roll: 5, source: "table", pairingId: pairing }];
  Object.assign(after.players[4], { spp: { mvps: 2 }, advancements: [{ type: "primary", grants: { skill: "Block" } }],
    extraSkills: [{ name: "Block", access: "primary" }] });
  await db.query("INSERT INTO match_roster_snapshots(pairing_id,side,saved_team_id,snapshot) VALUES($1,$2,$3,$4)",
    [pairing, side, team.id, snapshot]);
  await db.query("INSERT INTO match_post_applications(pairing_id,side,saved_team_id,before_roster,after_roster) VALUES($1,$2,$3,$4,$5)",
    [pairing, side, team.id, before, after]);
  await db.query("UPDATE saved_teams SET roster=$2,revision=revision+1 WHERE id=$1", [team.id, after]);
  team.roster = after;
}

async function playFinals(token, entryIds) {
  let finals;
  async function change(action, body = {}) {
    const path = finals ? "/api/finals/" + finals.id + "/" + action : "/api/finals";
    const response = await callApi("POST", path, { token, body: { revision: finals?.revision, ...body } });
    if (!response.body.finals) throw new Error(action + " " + JSON.stringify(response.body.error));
    finals = response.body.finals;
  }
  await change("create", { entryIds, swissRounds: 3 });
  for (let round = 0; round < 3; round++) {
    if (round) await change("generate");
    await change("start");
    for (const match of finals.rounds[round].pairings) {
      const home = entryIds.indexOf(match.homeEntryId) < entryIds.indexOf(match.awayEntryId);
      await change("result", { pairingId: match.id, mode: "played", homeTouchdowns: home ? 2 : 0,
        awayTouchdowns: home ? 0 : 2, homeCasualties: 0, awayCasualties: 0 });
    }
  }
  await change("finish", { bronzeEntryId: finals.bronzeTies[0] ?? finals.swiss[0].entryId });
}

/** Use an empty migrated test DB (also the server pool's DB) or an empty new season.
 * The first coach is the commissioner and wins Finals. No open transaction across API calls. */
export async function seedSeason(db, {count:teamCount=8, finals=true} = {}) {
  const race = (await matchReference()).teams.find(t => t.slug === "teams/human");
  const count = (await db.query("SELECT count(*)::int AS n FROM seasons WHERE status='archived'")).rows[0].n + 1;
  const current = (await db.query("SELECT id,current_round FROM seasons WHERE status='active'")).rows[0];
  if (current && (current.current_round || (await db.query("SELECT FROM season_entries WHERE season_id=$1", [current.id])).rowCount)) {
    throw new Error("seedSeason needs an empty active season");
  }
  const id = current?.id ?? (await db.query("INSERT INTO seasons(name) VALUES($1) RETURNING id", ["Season " + count])).rows[0].id;
  const coaches = [], teams = [], entryIds = [];
  for (const [index, name] of names.slice(0,teamCount).entries()) {
    const admin = index === 0;
    const coach = await seedCoach(db, "season" + count + "coach" + (index + 1), { admin });
    coaches.push({ ...coach, is_admin: admin });
    const roster = openingTeam(race, name);
    const teamId = await seedTeam(db, coach.id, { name, slug: race.slug, roster });
    teams.push({ id: teamId, name, roster });
    entryIds.push((await db.query("INSERT INTO season_entries(season_id,user_id,saved_team_id) VALUES($1,$2,$3) RETURNING id",
      [id, coach.id, teamId])).rows[0].id);
  }
  const round = (await db.query("INSERT INTO season_rounds(season_id,round_number,status) VALUES($1,1,'started') RETURNING id", [id])).rows[0].id;
  await db.query("UPDATE seasons SET current_round=1 WHERE id=$1", [id]);
  for (let i = 0; i < teams.length / 2; i++) {
    const away = teams.length - 1 - i;
    const score = scoreLeagueResult({ homeTouchdowns: teamCount / 2 - i, awayTouchdowns: 0, homeCasualties: 0, awayCasualties: 0 });
    const pairing = (await db.query(`INSERT INTO season_pairings(round_id,table_number,home_entry_id,away_entry_id,home_touchdowns,
      away_touchdowns,home_casualties,away_casualties,home_points,away_points,result_status,confirmed_at)
      VALUES($1,$2,$3,$4,$5,0,0,0,$6,$7,'confirmed',now()) RETURNING id`,
      [round, i + 1, entryIds[i], entryIds[away], score.homeTouchdowns, score.homePoints, score.awayPoints])).rows[0].id;
    await recordSide(db, race, pairing, "home", teams[i], score.homeTouchdowns);
    await recordSide(db, race, pairing, "away", teams[away], 0);
  }
  if (finals) await playFinals(coaches[0].token, entryIds);
  return { id, coaches, teams, entryIds };
}
