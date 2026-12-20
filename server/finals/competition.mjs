import { withTransaction } from "../db/transaction.mjs";
import { httpError } from "../http/errors.mjs";
import { assertNoPairingHistory } from "../season/history.mjs";
import { scoreLeagueResult, shuffleEntries } from "../season/scoring.mjs";
import { bracketStages, minFinalsRounds } from "../../src/domain/finals-format.mjs";
import { TECHNICAL_REASONS } from "../../src/domain/league-rules.mjs";
import { scoreShootout } from "../../src/domain/post-match/shootout.mjs";
import { drawRound, standings } from "./draw.mjs";
import { setOpponent } from "./opponent.mjs";
import { actions, loadDraw, qualification } from "./store.mjs";
import { auditTeam, swap, late, restore, insertEntrant } from "./attendance.mjs";
import { audit, checkpointManual, closeLiveMatch, requireReason, rollback, reopen } from "./operations.mjs";

const invalid = () => httpError(400, "FINALS_INVALID");
const locked = () => httpError(409, "FINALS_LOCKED");
const validLimit = (value, size) => Number.isInteger(value) && value >= minFinalsRounds(size) && value <= 99;

async function generate(client, f, entries, matches) {
  const number = f.current_round + 1;
  const { fixtures, rematches } = drawRound(number, entries, matches, f.playoff_size);
  const taken = new Set();
  const { rows } = await client.query(
    `INSERT INTO finals_rounds (finals_id,round_number,rematches)
    VALUES ($1,$2,$3) RETURNING id`,
    [f.id, number, rematches],
  );
  for (const [index, { slot, home, away }] of fixtures.entries()) {
    if (!home || (slot && !away) || home === away || taken.has(home) || taken.has(away)) throw locked();
    taken.add(home);
    if (away) taken.add(away);
    await client.query(
      `INSERT INTO season_pairings(match_kind,finals_round_id,finals_slot,table_number,home_entry_id,away_entry_id)
      VALUES ('finals',$1,$2,$3,$4,$5)`,
      [rows[0].id, slot, index + 1, home, away],
    );
  }
}

export function createFinals({ entryIds, swissRounds }, actor) {
  if (
    !Array.isArray(entryIds) ||
    new Set(entryIds).size !== entryIds.length
  )
    throw invalid();
  return withTransaction(async (client) => {
    const season = (await client.query("SELECT * FROM seasons WHERE status='active' FOR UPDATE")).rows[0];
    if (!season || (await client.query("SELECT 1 FROM finals WHERE season_id=$1", [season.id])).rowCount) throw locked();
    if (!season.playoff_places) throw locked();
    if (swissRounds === undefined) swissRounds = season.finals_rounds;
    if (!validLimit(swissRounds, season.playoff_places) || entryIds.length < season.playoff_places) throw invalid();
    const { ready, ordered } = await qualification(client, season);
    if (!ready) throw locked();
    const selected = ordered.filter((e) => entryIds.includes(e.id));
    if (selected.length !== entryIds.length) throw invalid();
    const f = (
      await client.query(
        `INSERT INTO finals(season_id,name,swiss_rounds,playoff_size)
      VALUES ($1,$2,$3,$4) RETURNING *`,
        [season.id, season.name + " · Finals", swissRounds, season.playoff_places],
      )
    ).rows[0];
    await client.query("UPDATE seasons SET finals_rounds=$2 WHERE id=$1", [season.id, swissRounds]);
    const lots = shuffleEntries(selected.map((_, i) => i + 1));
    const entries = selected.map((e, i) => ({ ...e, seed: i + 1, lot: lots[i] }));
    for (const e of entries) await insertEntrant(client, f, e);
    await generate(client, f, entries, []);
    await audit(client, f, actor, "create", 1, { count: entries.length, rounds: swissRounds });
    return f.id;
  });
}

function resultOf(body) {
  const { mode, winner, technicalReason, rolls = [] } = body;
  if (!Array.isArray(rolls)) throw invalid();
  if (mode === "technical") {
    if (!["home", "away"].includes(winner) || !TECHNICAL_REASONS.includes(technicalReason) || rolls.length) throw invalid();
    return scoreLeagueResult({ resultType: "technical", winner, technicalReason });
  }
  let { homeTouchdowns, awayTouchdowns, homeCasualties, awayCasualties } = body;
  const valid = (n) => Number.isInteger(n) && n >= 0 && n <= 99;
  if (mode !== "played" || ![homeTouchdowns, awayTouchdowns, homeCasualties, awayCasualties].every(valid)) throw invalid();
  let shootout = null;
  if (homeTouchdowns === awayTouchdowns) {
    try {
      shootout = scoreShootout(rolls);
    } catch {
      throw invalid();
    }
    if (!shootout.winner) throw invalid();
    if (shootout.winner === "home") homeTouchdowns++;
    else awayTouchdowns++;
  } else if (rolls.length) throw invalid();
  return { ...scoreLeagueResult({ homeTouchdowns, awayTouchdowns, homeCasualties, awayCasualties }), shootout };
}

function score(td, other, cas, otherCas, shootout) {
  return `${td}–${other} · CAS ${cas}–${otherCas}` +
    (shootout ? ` · BO7 ${shootout.homeWins}–${shootout.awayWins}` : "");
}

async function record(client, p, body, force = false) {
  if ((!p?.away_entry_id && !p?.finals_proxy) || p.round_status !== "started") throw locked();
  const live = p.post_match_status !== "not_started" || p.preparation_status === "in_progress";
  if (force && (!live || p.result_status === "confirmed" || p.post_match_status === "completed")) throw locked();
  if (!force && live) throw httpError(409, "POST_RESULT_LOCKED");
  const s = resultOf(body);
  if (force) await closeLiveMatch(client, p);
  else await checkpointManual(client, p);
  await client.query(
    `UPDATE season_pairings SET home_touchdowns=$2,away_touchdowns=$3,home_casualties=$4,away_casualties=$5,
      home_points=$6,away_points=$7,result_type=$8,technical_reason=$9,shootout=$10,
      result_status='confirmed',confirmed_at=now(),updated_at=now() WHERE id=$1`,
    [
      p.id,
      s.homeTouchdowns,
      s.awayTouchdowns,
      s.homeCasualties,
      s.awayCasualties,
      s.homePoints,
      s.awayPoints,
      s.resultType,
      s.technicalReason,
      s.shootout,
    ],
  );
  return {
    pairingId: p.id,
    previousTechnicalReason: p.technical_reason ?? undefined,
    previousRolls: p.shootout?.rolls,
    rolls: s.shootout?.rolls,
    score: score(s.homeTouchdowns, s.awayTouchdowns, s.homeCasualties, s.awayCasualties, s.shootout),
    previousScore: p.result_status === "confirmed"
      ? score(p.home_touchdowns, p.away_touchdowns, p.home_casualties, p.away_casualties, p.shootout) : undefined,
    technicalReason: s.technicalReason,
  };
}

async function forfeit(client, p, entryId) {
  await record(client, p, {
    mode: "technical",
    technicalReason: "other",
    winner: p.home_entry_id === entryId ? "away" : "home",
  });
}

async function start(client, f, { rounds, matches, entries }) {
  const next = rounds.at(-1);
  if (next?.status !== "draft" || next.round_number !== f.current_round + 1) throw locked();
  await client.query("UPDATE finals_rounds SET status='completed' WHERE finals_id=$1 AND status='started'", [f.id]);
  const state = entries.map(({ id, lot, withdrawn_at }) => ({ id, lot, withdrawn_at }));
  await client.query("UPDATE finals_rounds SET status='started',entry_state=$2 WHERE id=$1", [next.id, JSON.stringify(state)]);
  await client.query("UPDATE finals SET status='running',current_round=$2 WHERE id=$1", [f.id, next.round_number]);
  const withdrawn = new Set(entries.filter((e) => e.withdrawn_at).map((e) => e.id));
  for (const p of matches.filter((m) => m.finals_round_id === next.id)) {
    if (!p.away_entry_id && !p.finals_proxy) {
      await checkpointManual(client, p);
      await client.query(
        `UPDATE season_pairings SET home_points=3,home_touchdowns=1,home_casualties=0,
        away_points=0,away_touchdowns=0,away_casualties=0,finals_bye_mvps='{}',
        result_status='confirmed',confirmed_at=now(),updated_at=now() WHERE id=$1`,
        [p.id],
      );
    } else if (withdrawn.has(p.home_entry_id) || withdrawn.has(p.away_entry_id)) {
      await forfeit(
        client,
        { ...p, round_status: "started" },
        withdrawn.has(p.home_entry_id) ? p.home_entry_id : p.away_entry_id,
      );
    }
  }
}

async function withdraw(client, f, { matches, entries }, id) {
  const { winners } = standings(entries, matches, null, f.playoff_size);
  const active = entries.filter((e) => !e.withdrawn_at);
  if (!active.some((e) => e.id === id) || active.length <= 3 || ["S1", "S2"].some((slot) => winners.get(slot) === id))
    throw locked();
  // A withdrawal cannot leave the next fixture without either contender.
  const next = bracketStages(f.playoff_size)[f.current_round];
  for (const [a, b] of Object.values(next?.sources ?? {})) {
    const pair = [winners.get(a), winners.get(b)];
    if (pair.includes(id) && entries.some((e) => pair.includes(e.id) && e.withdrawn_at))
      throw locked();
  }
  const p = matches.find((m) => m.round_status === "started" && [m.home_entry_id, m.away_entry_id].includes(id));
  if ((p?.away_entry_id || p?.finals_proxy) && p.result_status !== "confirmed") await forfeit(client, p, id);
  await client.query("UPDATE finals_entries SET withdrawn_at=now() WHERE finals_id=$1 AND entry_id=$2", [f.id, id]);
}

async function discard(client, f, { rounds, matches }) {
  const draft = rounds.at(-1);
  if (draft?.status !== "draft") throw locked();
  for (const p of matches.filter((p) => p.finals_round_id === draft.id)) await assertNoPairingHistory(p, client);
  await client.query("DELETE FROM season_pairings WHERE finals_round_id=$1", [draft.id]);
  await client.query("DELETE FROM finals_rounds WHERE id=$1", [draft.id]);
  if (f.current_round === 0) await client.query("DELETE FROM finals WHERE id=$1", [f.id]);
}

async function finish(client, f, { entries, matches }, bronze) {
  const { swiss, bronzeTies, winners } = standings(entries, matches, null, f.playoff_size);
  if (!swiss.length || !winners.has("F") || (bronzeTies.length && !bronzeTies.includes(bronze))) throw locked();
  await client.query("UPDATE finals_rounds SET status='completed' WHERE finals_id=$1", [f.id]);
  const winner = bronzeTies.length ? bronze : swiss[0].entryId;
  await client.query("UPDATE finals SET status='completed',bronze_entry_id=$2 WHERE id=$1", [f.id, winner]);
  return winner;
}

export function changeFinals(id, action, body, actor) {
  return withTransaction(async (client) => {
    if (action === "limit") await client.query("SELECT id FROM seasons WHERE id=(SELECT season_id FROM finals WHERE id=$1) FOR UPDATE", [id]);
    const f = (await client.query("SELECT * FROM finals WHERE id=$1 FOR UPDATE", [id])).rows[0];
    if (!f) throw httpError(404, "FINALS_NOT_FOUND");
    if (f.status === "completed" && action !== "reopen") throw locked();
    if (body.revision !== f.revision) throw httpError(409, "FINALS_CHANGED");
    const data = await loadDraw(client, f, true);
    const flags = actions(f, data);
    const team = (entryId) => auditTeam(data.entries.find(e => e.id === entryId), data.entries);
    const number = action === "generate" ? f.current_round + 1 : data.rounds.at(-1)?.round_number;
    let details = {};
    if (action === "limit") {
      if (!validLimit(body.swissRounds, f.playoff_size) || body.swissRounds < data.rounds.length) throw invalid();
      await client.query("UPDATE finals SET swiss_rounds=$2 WHERE id=$1", [id, body.swissRounds]);
      await client.query("UPDATE seasons SET finals_rounds=$2 WHERE id=$1", [f.season_id, body.swissRounds]);
      details = { before: f.swiss_rounds, after: body.swissRounds };
    } else if (action === "start") await start(client, f, data);
    else if (action === "discard") await discard(client, f, data);
    else if (action === "generate" && flags.canGenerate) await generate(client, f, data.entries, data.matches);
    else if (action === "finish" && flags.canFinish) {
      details = { team: team(await finish(client, f, data, body.bronzeEntryId)) };
    } else if (action === "withdraw" && !flags.canDiscard) {
      await withdraw(client, f, data, body.entryId);
      details = { team: team(body.entryId) };
    } else if (action === "opponent" && flags.canSwap) details = await setOpponent(client, data, body);
    else if (action === "swap" && flags.canSwap) details = await swap(client, f, data, body);
    else if (action === "late" && flags.canEnroll) details = await late(client, f, data, body);
    else if (action === "restore" && flags.canEnroll) details = await restore(client, f, data, body);
    else if (action === "rollback" && flags.canRollback) {
      const reason = requireReason(body);
      details = { reason, ...await rollback(client, f, data, actor) };
    } else if (action === "reopen" && flags.canReopen) {
      details = { reason: requireReason(body) };
      await reopen(client, f);
    } else if (["result", "force"].includes(action) && !flags.canDiscard) {
      const match = data.matches.find((p) => p.id === body.pairingId);
      if (!match || data.entries.some((e) => e.withdrawn_at && [match.home_entry_id, match.away_entry_id].includes(e.id)))
        throw locked();
      details = {
        team: team(match.home_entry_id), table: match.table_number,
        ...(match.finals_proxy ? { proxy: true } : match.away_entry_id ? { opponent: team(match.away_entry_id) } : {}),
        reason: action === "force" ? requireReason(body) : undefined,
        ...await record(client, match, body, action === "force"),
      };
    } else throw locked();
    await audit(client, f, actor, action, number, details);
    if (action === "discard" && !f.current_round) return null;
    await client.query("UPDATE finals SET revision=revision+1 WHERE id=$1", [id]);
    return id;
  });
}
