import { teamConflict, teamForUser } from "../api/team-access.mjs";
import { readPublicTeam } from "../api/team-queries.mjs";
import { httpError } from "../http/errors.mjs";
import { refuseWhilePlaying } from "../season/live-match.mjs";
import { storedPlayerId } from "../../src/domain/roster/players.mjs";
import { MAX_SPP_COUNTER } from "../../src/domain/roster/validate.mjs";

// Only the owner's single-team read needs the pending awards. Read them in the
// same snapshot as the roster so a claim cannot appear on both sides of it.
export const PENDING_FINALS_BYES = `(
  SELECT json_agg(json_build_object('id',id,'name',season_name,'round',round_number)
                  ORDER BY season_created_at,round_number)
    FROM match_pairing_context
   WHERE home_team_id=saved_teams.id AND home_user_id=saved_teams.user_id
     AND finals_id IS NOT NULL AND finals_bye_mvps='{}'
) AS pending_byes`;

function awardMvps(roster, mvps) {
  const invalid = () => httpError(422, "POST_MVP");
  if (!Array.isArray(mvps) || mvps.length !== 2) throw invalid();
  const players = structuredClone(roster.players ?? []);
  for (const id of mvps) {
    if (typeof id !== "string" || !id) throw invalid();
    const matches = players.filter(player => storedPlayerId(player) === id);
    if (matches.length !== 1) throw invalid();
    const player = matches[0];
    const count = Number(player.spp?.mvps ?? 0);
    if (!Number.isInteger(count) || count < 0 || count >= MAX_SPP_COUNTER) throw invalid();
    player.spp = { ...player.spp, mvps: count + 1 };
  }
  return { ...roster, players };
}

// Pairing first, then team, as in kickoff and round rollback. After a wait,
// PostgreSQL rechecks the pending / non-void conditions on the locked row.
export async function claimBye(client, teamId, pairingId, user, body) {
  const pairing = await client.query(
    `SELECT p.id FROM season_pairings p JOIN season_entries e ON e.id=p.home_entry_id
      JOIN finals_rounds r ON r.id=p.finals_round_id
      WHERE p.id=$1 AND e.saved_team_id=$2 AND e.user_id=$3 AND r.finals_id IS NOT NULL
        AND p.preparation_status IS DISTINCT FROM 'voided' AND p.finals_bye_mvps='{}'
      FOR UPDATE OF p`, [pairingId, teamId, user.id],
  );
  const team = await teamForUser(client, teamId, user, { lock: true });
  if (!pairing.rowCount) throw httpError(409, "FINALS_BYE_UNAVAILABLE");
  if (team.revision !== body?.revision) throw await teamConflict(client, team);
  await refuseWhilePlaying(client, teamId);
  const roster = awardMvps(team.roster, body.mvps);
  await client.query("UPDATE saved_teams SET roster=$2,revision=revision+1,updated_at=now() WHERE id=$1", [team.id, roster]);
  await client.query("UPDATE season_pairings SET finals_bye_mvps=$2,updated_at=now() WHERE id=$1", [pairingId, body.mvps]);

  // A later round may already have been rolled back, advancing the expected
  // revision. Preserve any unrelated edit as a hard stop for this rollback.
  const updated = await client.query(
    `UPDATE finals_roster_checkpoints c SET after_roster=t.roster,after_revision=t.revision,
        extra=(c.extra-'expectedRevision') || jsonb_build_object('manual',false,'changed',
          COALESCE((c.extra->>'changed')::boolean,false) OR c.after_roster<>$3::jsonb
          OR COALESCE((c.extra->>'expectedRevision')::int,c.after_revision)<>$4)
      FROM saved_teams t WHERE t.id=$1 AND c.saved_team_id=t.id AND c.pairing_id=$2`,
    [team.id, pairingId, team.roster, team.revision],
  );
  if (!updated.rowCount) throw httpError(409, "FINALS_ROLLBACK_UNSAFE");
  return readPublicTeam(client, team.id);
}
