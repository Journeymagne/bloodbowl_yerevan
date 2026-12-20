import { publicSeason, publicSeasonEntry, publicSeasonPairing, storedGameResultComplete } from "../api/serializers.mjs";
import { httpError } from "../http/errors.mjs";
import { withTransaction } from "../db/transaction.mjs";
import { loadSeasonEntryRows, loadSeasonPairingRows, loadSeasonRoundRows } from "../season/store.mjs";
import { computeSeasonStandings } from "../season/scoring.mjs";
import { lateCandidates } from "./attendance.mjs";
import { standings } from "./draw.mjs";

const entrant = (row) => ({ ...publicSeasonEntry(row, { includeContacts: false }), seed: row.seed });
const summary = (row) => ({ id: row.id, name: row.name, status: row.status });

export async function qualification(client, season) {
  const seasonId = season.id;
  const rounds = await loadSeasonRoundRows(seasonId, client);
  const matches = await loadSeasonPairingRows(seasonId, client);
  const ready = Boolean(season.playoff_places) &&
    (!season.regular_rounds || rounds.some(r => r.round_number === season.regular_rounds)) &&
    !rounds.some((r) => r.status === "draft") &&
    matches.every(
      (m) =>
        (!m.home_entry_id || !m.away_entry_id || storedGameResultComplete(m)) &&
        ["not_started", "completed"].includes(m.post_match_status),
    );
  const entries = await loadSeasonEntryRows(seasonId, client);
  const byId = new Map(entries.map((e) => [e.id, e]));
  const ordered = computeSeasonStandings(entries, matches, { includeContacts: false })
    .filter((row) => !row.withdrawnAt)
    .map((row, i) => ({ ...byId.get(row.entryId), seed: i + 1 }));
  return { ready, ordered };
}

// Lock the tournament before the pairs, then re-read their scores under those
// locks. Normal post-match settlement locks its pairing independently.
export async function loadDraw(client, finals, lock = false, admin = true) {
  const rows = await client.query("SELECT * FROM finals_entries WHERE finals_id=$1 ORDER BY seed", [finals.id]);
  const entries = rows.rows.map((row) => ({
    ...row.snapshot,
    id: row.entry_id,
    seed: row.seed,
    lot: row.lot,
    withdrawn_at: row.withdrawn_at,
  }));
  const rounds = (
    await client.query("SELECT * FROM finals_rounds WHERE finals_id=$1 ORDER BY round_number", [finals.id])
  ).rows.filter((r) => admin || r.status !== "draft");
  if (lock)
    await client.query(
      `SELECT p.id FROM season_pairings p JOIN finals_rounds r ON r.id=p.finals_round_id
    WHERE r.finals_id=$1 ORDER BY p.id FOR UPDATE OF p`,
      [finals.id],
    );
  const matches = (
    await client.query(
      `SELECT p.*,r.round_number,r.status AS round_status,
      COALESCE(NULLIF(g.state->>'status','adjudicated'),'not_started') AS post_match_status
    FROM season_pairings p JOIN finals_rounds r ON r.id=p.finals_round_id
    LEFT JOIN match_post_games g ON g.pairing_id=p.id
    WHERE r.id=ANY($1::uuid[]) ORDER BY r.round_number,p.table_number`,
      [rounds.map((r) => r.id)],
    )
  ).rows;
  return { entries, rounds, matches };
}

export function actions(f, { rounds, matches }) {
  const draft = rounds.at(-1)?.status === "draft";
  const settled =
    f.status === "running" &&
    !draft &&
    matches.every((p) =>
      p.away_entry_id || p.finals_proxy
        ? storedGameResultComplete(p) && ["not_started", "completed"].includes(p.post_match_status)
        : p.home_points != null,
    );
  return {
    canGenerate: settled && f.current_round < f.swiss_rounds,
    canFinish: settled && f.current_round === f.swiss_rounds,
    canDiscard: draft,
    canRollback: f.status === "running" && !draft && f.current_round > 0,
    canSwap: draft,
    canEnroll: f.status === "running" && !draft && f.current_round < f.swiss_rounds,
    canReopen: f.status === "completed",
  };
}

function pairing(p) {
  return {
    ...publicSeasonPairing({ ...p, round_id: p.finals_round_id }),
    slot: p.finals_slot,
    shootout: p.shootout,
    ...(p.away_entry_id || p.finals_proxy ? {} : { resultStatus: p.home_points == null ? "pending" : "confirmed" }),
  };
}

function present(f, data) {
  const { entries, rounds, matches } = data;
  const flags = actions(f, data);
  const { swiss, ranking, bronzeTies } = standings(entries, matches, f.bronze_entry_id, f.playoff_size);
  return {
    ...summary(f),
    currentRound: f.current_round,
    playoffSize: f.playoff_size,
    swissRounds: f.swiss_rounds,
    revision: f.revision,
    entries: entries.map(entrant),
    swiss,
    ranking,
    bronzeTies: flags.canFinish ? bronzeTies : [],
    ...flags,
    rounds: rounds.map((r) => ({
      id: r.id,
      roundNumber: r.round_number,
      status: r.status,
      rematches: r.rematches,
      pairings: matches.filter((m) => m.finals_round_id === r.id).map(pairing),
    })),
  };
}

export function finalsBundle(id, admin) {
  return withTransaction(
    async (client) => {
      const season = (await client.query("SELECT * FROM seasons WHERE status='active'")).rows[0];
      const archive = (
        await client.query(
          `SELECT id,name,status FROM finals WHERE status='completed'
           OR (season_id IS DISTINCT FROM $1::uuid AND ($2 OR status='running')) ORDER BY created_at DESC`,
          [season?.id, admin],
        )
      ).rows;
      const f = (
        await client.query(
          `SELECT * FROM finals WHERE ${id ? "id" : "season_id"}=$1
      AND ($2 OR status<>'draft')`,
          [id || season?.id, admin],
        )
      ).rows[0];
      if (id && !f) throw httpError(404, "FINALS_NOT_FOUND");
      const result = { season: season ? publicSeason(season) : null, archive, finals: null };
      if (f) result.finals = present(f, await loadDraw(client, f, false, admin));
      else if (admin && season) {
        const { ready, ordered } = await qualification(client, season);
        result.candidates = ordered.map(entrant);
        result.ready = ready;
      }
      if (admin) {
        result.audit = (await client.query(
          `SELECT action,actor,round_number AS "roundNumber",created_at AS "createdAt",details
            FROM finals_audit WHERE season_id=$1 ORDER BY id DESC`,
          [f?.season_id ?? season?.id],
        )).rows;
        result.lateCandidates = result.finals?.canEnroll ? await lateCandidates(client, f, result.finals.entries) : [];
      }
      return result;
    },
    { readOnly: true },
  );
}
