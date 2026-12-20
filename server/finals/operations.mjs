import { httpError } from "../http/errors.mjs";
import { restoreRoundRosters, settleFinalsEdits } from "./roster-undo.mjs";

export function requireReason(body) {
  const reason = typeof body.reason === "string" && body.reason.trim();
  if (!reason || reason.length > 500) throw httpError(400, "FINALS_REASON");
  return reason;
}

export async function audit(client, f, actor, action, number, details) {
  await client.query(
    `INSERT INTO finals_audit(season_id,finals_id,actor_id,actor,action,round_number,details)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [f.season_id, f.id, actor?.id, actor?.login ?? "system", action, number, details],
  );
}

async function lockTeams(client, p) {
  return (await client.query(
    `SELECT t.id FROM saved_teams t JOIN season_entries e ON e.saved_team_id=t.id
      WHERE e.id IN ($1,$2) ORDER BY t.id FOR UPDATE OF t`,
    [p.home_entry_id, p.away_entry_id],
  )).rows;
}

// Capture the baseline before a coach claims any BYE awards. Preserve it
// even if a later score correction arrives after a team has changed.
export async function checkpointManual(client, p, teams) {
  teams ??= await lockTeams(client, p);
  await client.query(
    `INSERT INTO finals_roster_checkpoints
      (pairing_id,saved_team_id,before_roster,before_revision,after_roster,after_revision,extra)
      SELECT $1,id,roster,revision,roster,revision,'{"manual":true}' FROM saved_teams
      WHERE id=ANY($2::uuid[]) AND NOT EXISTS (SELECT 1 FROM match_treasury_spends m
        WHERE m.pairing_id=$1 AND m.saved_team_id=saved_teams.id)
      ON CONFLICT DO NOTHING`,
    [p.id, teams.map(team => team.id)],
  );
}

async function closeEvents(client, ids) {
  await client.query("UPDATE match_events SET settled_at=now() WHERE pairing_id=ANY($1::uuid[]) AND settled_at IS NULL", [ids]);
}

export async function closeLiveMatch(client, p) {
  const teams = await lockTeams(client, p);
  await client.query(
    `UPDATE match_post_games SET state=state || jsonb_build_object('status','adjudicated',
       'previousStatus',state->>'status','revision',COALESCE((state->>'revision')::int,0)+1),
       updated_at=now() WHERE pairing_id=$1`,
    [p.id],
  );
  await closeEvents(client, [p.id]);
  await client.query("UPDATE season_pairings SET preparation_status='adjudicated' WHERE id=$1", [p.id]);
  for (const team of teams) await settleFinalsEdits(client, p.id, team.id);
  // Imported live games can have neither a kickoff spend nor a checkpoint.
  await checkpointManual(client, p, teams);
}

async function restoreAttendance(client, id, state) {
  if (!state) throw httpError(409, "FINALS_ROLLBACK_UNSAFE");
  // A late entrant wasn't in the draw and can sign up again. Season entries
  // and the teams referenced by the archived matches stay intact.
  await client.query("DELETE FROM finals_entries WHERE finals_id=$1 AND NOT entry_id=ANY($2::uuid[])",
    [id, state.map(e => e.id)]);
  await client.query("UPDATE finals_entries SET lot=-lot WHERE finals_id=$1", [id]);
  const result = await client.query(
    `UPDATE finals_entries e SET lot=s.lot,withdrawn_at=s.withdrawn_at
      FROM jsonb_to_recordset($2) AS s(id uuid,lot integer,withdrawn_at timestamptz)
      WHERE e.finals_id=$1 AND e.entry_id=s.id`,
    [id, JSON.stringify(state)],
  );
  if (result.rowCount !== state.length) throw httpError(409, "FINALS_ROLLBACK_UNSAFE");
}

export async function rollback(client, f, data, actor) {
  const round = data.rounds.at(-1);
  if (round?.status !== "started" || round.round_number !== f.current_round) throw httpError(409, "FINALS_LOCKED");
  const matches = data.matches.filter(p => p.finals_round_id === round.id);
  await restoreRoundRosters(client, matches, actor?.id);
  await closeEvents(client, matches.map(p => p.id));
  await client.query("UPDATE season_pairings SET preparation_status='voided',updated_at=now() WHERE finals_round_id=$1", [round.id]);
  await client.query(
    `UPDATE finals_rounds SET retired_finals_id=finals_id,finals_id=NULL,voided_at=now(),status='completed' WHERE id=$1`,
    [round.id],
  );
  await restoreAttendance(client, f.id, round.entry_state);
  await client.query(
    `UPDATE finals SET current_round=current_round-1,bronze_entry_id=NULL,
      status=CASE WHEN current_round=1 THEN 'draft' ELSE 'running' END WHERE id=$1`,
    [f.id],
  );
  await client.query("UPDATE finals_rounds SET status='started' WHERE finals_id=$1 AND round_number=$2",
    [f.id, f.current_round - 1]);

  // Fresh IDs keep stale browser tabs and old post-match requests away from the replay.
  const draft = (await client.query(
    `INSERT INTO finals_rounds(finals_id,round_number,rematches) VALUES ($1,$2,$3) RETURNING id`,
    [f.id, round.round_number, round.rematches],
  )).rows[0];
  await client.query(
    `INSERT INTO season_pairings(match_kind,finals_round_id,finals_slot,table_number,home_entry_id,away_entry_id,finals_proxy)
      SELECT 'finals',$2,finals_slot,table_number,home_entry_id,away_entry_id,finals_proxy
      FROM season_pairings WHERE finals_round_id=$1`,
    [round.id, draft.id],
  );
  return { count: matches.length };
}

export async function reopen(client, f) {
  await client.query("UPDATE finals SET status='running', bronze_entry_id=NULL WHERE id=$1", [f.id]);
  await client.query("UPDATE finals_rounds SET status='started' WHERE finals_id=$1 AND round_number=$2",
    [f.id, f.current_round]);
}
