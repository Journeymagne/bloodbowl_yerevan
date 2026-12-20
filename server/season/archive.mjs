import { createRequire } from "node:module";
import { publicSeasonPairing } from "../api/serializers.mjs";
import { standings as finalsStandings } from "../finals/draw.mjs";
import { loadDraw } from "../finals/store.mjs";
import { seasonTable } from "../../src/data/season-table.mjs";
import { seasonPoints, standingsOrder } from "../../src/domain/league-rules.mjs";
import { playerProfile } from "../../src/domain/match/roster.mjs";
import { calculateRosterCosts } from "../../src/domain/roster/costs.mjs";
import { normalizeDraft, rosterForStorage } from "../../src/domain/roster/schema.mjs";
import { normalizeSppCounters, rosterPlayerView } from "../../src/domain/roster/players.mjs";
import { playerAvailableSpp, playerSppTotal, sppCounterWeights } from "../../src/domain/roster/progression.mjs";
import { playerHistory } from "../../src/domain/post-match/history.mjs";
import { earnedCounters } from "../../src/domain/post-match/statistics.mjs";
import { publicEvent } from "./match-events-store.mjs";
import { computeSeasonStandings } from "./scoring.mjs";
import { loadSeasonEntryRows, loadSeasonPairingRows } from "./store.mjs";

const version = createRequire(import.meta.url)("../../package.json").version;
const reference = (data, slug) => data.teams.find(team => team.slug === slug);

// Archive the actual display values at the time of each transition. A later
// change in the price list or base skills must not change the comparison.
export function freezeRoster(roster, baseTeamSlug, data) {
  if (!roster) return null;
  const draft = rosterForStorage(normalizeDraft(structuredClone(roster)));
  const team = reference(data, baseTeamSlug);
  if (!team) return { ...draft, archiveTV: null };
  const players = draft.players.map((player, index) => {
    const view = rosterPlayerView(team, player, index);
    if (!view) return player;
    const { stats, skills, value } = playerProfile(view);
    const archive = { stats, skills, value, position: view.row.position,
      spp: playerSppTotal(team, view), available: playerAvailableSpp(team, view) };
    return { ...player, name: view.name, number: view.number, archive };
  });
  const tv = players.every(player => player.archive) ? calculateRosterCosts(team, draft).total : null;
  return { ...draft, players, archiveTV: tv, archiveRace: team.title };
}

function table(rows) {
  return rows.map(({ team, ...row }) => ({
    ...row, team: { id: team.id, name: team.name, baseTeamSlug: team.baseTeamSlug },
  }));
}

async function readFinals(db, seasonId) {
  const [f] = (await db.query("SELECT * FROM finals WHERE season_id=$1 AND status='completed'", [seasonId])).rows;
  if (!f) return { finals: null, matches: [] };
  const { entries, matches } = await loadDraw(db, f, false, false);
  const { swiss, ranking } = finalsStandings(entries, matches, f.bronze_entry_id, f.playoff_size);
  const entrants = entries.map(e => ({
    teamId: e.saved_team_id, seed: e.seed, withdrawnAt: e.withdrawn_at,
  }));
  const finals = { id: f.id, name: f.name, entrants, playoffSize: f.playoff_size, swissRounds: f.swiss_rounds,
    swiss: table(swiss), ranking: table(ranking) };
  return { finals, matches };
}

// Never serialize a stored state or a whole kickoff snapshot. Both hold a
// private team roster and financial data. Only select the public fields here.
async function readDetails(db, ids) {
  const { rows } = await db.query(`
    SELECT s.pairing_id, s.side, s.snapshot->'players' AS players,
           s.snapshot->'purchases' AS purchases, s.snapshot->'ctv'->'total' AS ctv,
           s.snapshot->'fanFactor' AS fans,
           g.state->s.side->'injuries' AS injuries, g.state->s.side->'gamesPlayed' AS games,
           g.state->s.side->'mvps' AS mvps, g.state->s.side->'statistics' AS statistics,
           g.state->s.side->'operations' AS operations, g.state->'result' AS result,
           s.snapshot->'effects'->'prayers' AS prayers,
           a.before_roster->'players' AS before, a.after_roster->'players' AS after
      FROM match_roster_snapshots s
      LEFT JOIN match_post_games g ON g.pairing_id=s.pairing_id AND g.state->>'status'='completed'
      LEFT JOIN match_post_applications a ON a.pairing_id=s.pairing_id AND a.saved_team_id=s.saved_team_id
     WHERE s.pairing_id=ANY($1::uuid[])`, [ids]);
  const details = new Map(rows.map(row => [row.pairing_id + row.side, row]));
  const events = await db.query(`
    SELECT e.id,e.player_id,e.saved_team_id,e.pairing_id,e.counter,e.delta,e.injury,e.created_at,
           e.settled_at,row_to_json(ge) AS getting_even
      FROM match_events e LEFT JOIN match_getting_even ge ON ge.injury_event_id=e.id
     WHERE e.pairing_id=ANY($1::uuid[]) AND e.settled_at IS NOT NULL ORDER BY e.created_at,e.id`, [ids]);
  const history = new Map();
  for (const event of events.rows) {
    const key = event.pairing_id + event.saved_team_id;
    if (!history.has(key)) history.set(key, []);
    history.get(key).push(publicEvent(event));
  }
  return { details, history };
}

async function readFallen(db, ids, season, entries, data) {
  const { rows } = await db.query(`
    SELECT saved_team_id,player,cause,pairing_id,died_at FROM team_fallen_players
     WHERE pairing_id=ANY($1::uuid[]) OR
       (pairing_id IS NULL AND saved_team_id=ANY($2::uuid[]) AND died_at BETWEEN $3 AND now())
     ORDER BY died_at,id`, [ids, entries.map(e => e.saved_team_id), season.created_at]);
  const teams = new Map(entries.map(e => [e.saved_team_id, reference(data, e.base_team_slug)]));
  return rows.map(({ saved_team_id: teamId, player, cause, pairing_id, died_at }) => ({
    teamId, playerId: player.id, number: player.number, name: player.name, cause,
    position: player.position ?? teams.get(teamId)?.team?.roster?.[player.rowIndex]?.position,
    pairingId: pairing_id, diedAt: died_at,
  }));
}

function playerLine(player, input, row, team) {
  const { id, name, number, skills, stats, value, kind, temporary } = player;
  const [result] = playerHistory(id, [input]).matches;
  // A player sold or killed in the post-match is missing from the resulting
  // roster. Reuse the settlement rules (concession, MVP and prayer bonuses).
  let counters = result.counters ?? normalizeSppCounters(row.statistics?.[id]);
  if (result.source !== "applied" && row.result && row.statistics && row.mvps) {
    const side = { statistics: row.statistics, mvps: row.mvps,
      snapshot: { players: row.players, effects: { prayers: row.prayers } } };
    counters = earnedCounters({ result: row.result, [row.side]: side }, row.side, id);
  }
  const keptId = temporary && row.operations?.find(op => op.type === "keep" && op.playerId === id)?.id;
  const spp = kind === "star" ? 0 : playerSppTotal(team, { spp: counters });
  return { id, name, number, skills, stats, value, position: player.row?.position ?? player.position,
    kind, temporary, keptId, counters, spp, injury: result.injury };
}

function matchSide(pair, side, entries, { details, history }, data) {
  const entry = entries.get(pair[side + "_entry_id"]);
  if (!entry) return null;
  const teamId = entry.saved_team_id;
  const row = details.get(pair.id + side);
  if (!row) return { teamId };
  const adjudicated = pair.preparation_status === "adjudicated";
  const events = adjudicated ? [] : history.get(pair.id + teamId) ?? [];
  const input = { pairingId: pair.id, snapshot: row, events, gamesPlayed: row.games,
    post: row.injuries ? { injuries: row.injuries, gamesPlayed: row.games } : null,
    application: row.after ? { before: { players: row.before }, after: { players: row.after } } : null };
  const team = reference(data, entry.base_team_slug) ?? {};
  const players = row.players.map(player => playerLine(player, input, row, team));
  const purchases = (row.purchases ?? []).map(({ title, quantity, cost }) => ({ title, quantity, cost }));
  return { teamId, players, purchases, events, ctv: row.ctv, fans: row.fans, mode: row.result?.mode, adjudicated };
}

function matchRecord(row, entries, details, data) {
  const { id, roundNumber, tableNumber, resultStatus, resultType, technicalReason, confirmedAt, proxy,
    homePoints, awayPoints, homeTouchdowns, awayTouchdowns, homeCasualties, awayCasualties } = publicSeasonPairing(row);
  return { id, roundNumber, tableNumber, resultStatus, resultType, technicalReason, confirmedAt, proxy,
    homePoints, awayPoints, homeTouchdowns, awayTouchdowns, homeCasualties, awayCasualties,
    finals: row.match_kind === "finals", slot: row.finals_slot, shootout: row.shootout,
    byeMvps: row.finals_bye_mvps, home: matchSide(row, "home", entries, details, data),
    away: matchSide(row, "away", entries, details, data) };
}

function prizeStats(entries, matches, settings) {
  const stats = Object.fromEntries(entries.map(e => [e.saved_team_id, { played: 0, wins: 0, draws: 0 }]));
  for (const match of matches) {
    if ((match.finals && !settings.includeFinals) || (match.resultType === "technical" && !settings.includeTechnical)) continue;
    if (match.resultStatus !== "confirmed" || !match.home || !(match.away || match.proxy)) continue;
    for (const [side, opponent] of [["home", "away"], ["away", "home"]]) {
      if (!match[side]) continue;
      const own = stats[match[side].teamId];
      own.played++;
      if (match[side + "Touchdowns"] > match[opponent + "Touchdowns"]) own.wins++;
      if (match.homeTouchdowns === match.awayTouchdowns) own.draws++;
    }
  }
  return stats;
}

// BYE awards attach to a roster id even when that player was never on a match
// sheet. Temporary slots (e.g. journeyman-1) are reused by unrelated players.
function playerStats(matches, names) {
  const players = new Map();
  function record(teamId, playerId, name) {
    const key = teamId + playerId;
    if (!players.has(key)) players.set(key, {
      teamId, playerId, name: names.get(key) || name || playerId, games: 0, spp: 0, ...normalizeSppCounters(),
    });
    return players.get(key);
  }
  for (const match of matches) {
    for (const side of [match.home, match.away]) {
      if (!side || side.adjudicated) continue;
      for (const player of side.players ?? []) {
        if ((player.temporary && !player.keptId) || player.kind === "star") continue;
        const line = record(side.teamId, player.keptId || player.id, player.name);
        if (match.resultType !== "technical") line.games++;
        for (const [key, count] of Object.entries(player.counters)) line[key] += count;
        line.spp += player.spp;
      }
    }
    for (const id of match.byeMvps ?? []) {
      const line = record(match.home.teamId, id);
      line.mvps++;
      line.spp += sppCounterWeights({}).mvps;
    }
  }
  return [...players.values()].sort((a, b) => b.spp - a.spp || a.name.localeCompare(b.name));
}

function awards(players) {
  return ["spp", "touchdowns", "casualties", "completions", "interceptions", "mvps", "knockouts"].flatMap(category => {
    const value = Math.max(0, ...players.map(player => player[category]));
    return value ? players.filter(player => player[category] === value)
      .map(({ teamId, playerId, name }) => ({ category, value, teamId, playerId, name })) : [];
  });
}

export async function snapshotSeason(db, season, data, settings = {}) {
  const entries = await loadSeasonEntryRows(season.id, db);
  const byId = new Map(entries.map(e => [e.id, e]));
  const league = (await loadSeasonPairingRows(season.id, db)).filter(r =>
    r.match_kind === "league" && ["started", "completed"].includes(r.round_status));
  const records = computeSeasonStandings(entries, league, { includeContacts: false });
  const standings = table(seasonTable({ standings: records,
    rounds: [{ status: "started", pairings: league.map(publicSeasonPairing) }] }));
  standings.forEach((row, i) => { row.byes = records[i].byes; });
  const { finals, matches: playoffs } = await readFinals(db, season.id);
  const podium = (finals?.ranking ?? standings.filter(row => !row.withdrawn)).slice(0, 3).map(row => row.team.id);
  const rows = [...league, ...playoffs].filter(row => row.home_entry_id || row.away_entry_id);
  const ids = rows.map(row => row.id);
  const details = await readDetails(db, ids);
  const matches = rows.map(row => matchRecord(row, byId, details, data));
  const fallen = await readFallen(db, ids, season, entries, data);
  const names = new Map(fallen.map(p => [p.teamId + p.playerId, p.name]));
  const { rows: teams } = await db.query("SELECT id,roster->'players' AS players FROM saved_teams WHERE id=ANY($1::uuid[])",
    [entries.map(e => e.saved_team_id)]);
  for (const team of teams) for (const p of team.players ?? []) names.set(team.id + p.id, p.name);
  const players = playerStats(matches, names);
  return { rules: { version, seasonPoints, standingsOrder, playoffPlaces: season.playoff_places, regularRounds: season.regular_rounds, lateRegistration: season.late_registration },
    standings, finals, podium, matches, stats: prizeStats(entries, matches, settings), fallen,
    players, awards: awards(players) };
}
