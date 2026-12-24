/**
 * Reading a saved team, with the one thing the row itself does not say.
 *
 * Whether a team is playing in the current season lives in season_entries,
 * not in saved_teams — so every screen that has ever needed to know has had to
 * ask separately, or has simply not known. The roster editor is the one that
 * has not known: step 7.7 added a confirmation before changing a team's race,
 * which wipes the squad, but could not refuse it outright for a team already
 * in a season, because it had no way to tell.
 *
 * One fragment rather than three copies of the same EXISTS, so the coach's
 * list, a single team and the admin view cannot start disagreeing about it.
 */

import { publicSavedTeam } from "./serializers.mjs";

/** Selects every column of saved_teams plus `in_active_season`. */
export const SAVED_TEAM_COLUMNS = `
  saved_teams.*,
  EXISTS (
    SELECT 1
      FROM season_entries
      JOIN seasons ON seasons.id = season_entries.season_id
     WHERE season_entries.saved_team_id = saved_teams.id
       AND season_entries.withdrawn_at IS NULL
       AND seasons.status = 'active'
  ) AS in_active_season
`;

// season_single_hold allows at most one unfinished club per team.
export const COACH_TEAM_COLUMNS = `${SAVED_TEAM_COLUMNS},
  (SELECT jsonb_build_object('heldSeasonId',season_id,'heldPhase',phase) FROM season_clubs WHERE team_id = saved_teams.id AND phase NOT IN ('done','withdrawn')) AS season_hold`;

export function coachTeam(row) {
  return { ...publicSavedTeam(row), ...row.season_hold };
}

/**
 * One team as every answer about a team gives it: `publicSavedTeam` of `SAVED_TEAM_COLUMNS`, the
 * shape `GET /api/teams/:id` has, `inActiveSeason` included. On the client of a transaction that has
 * just written the team, it is the team as written. Null when there is no such team.
 *
 * @param {{query: Function}} db a pg pool, or the client of a transaction
 * @param {string} id
 * @returns {Promise<object|null>}
 */
export async function readPublicTeam(db, id) {
  const { rows } = await db.query(`SELECT ${SAVED_TEAM_COLUMNS} FROM saved_teams WHERE id = $1`, [id]);
  return publicSavedTeam(rows[0]);
}

/**
 * Has this team ever played in a season?
 *
 * The question the delete routes ask before refusing, and the same one the
 * RESTRICT constraint behind them enforces. Any season, not just the current
 * one: a finished season's results stop being true the moment a team in them
 * disappears.
 *
 * @param {import("pg").Pool} pool
 * @param {string} teamId
 * @returns {Promise<boolean>}
 */
export async function hasSeasonHistory(pool, teamId) {
  const result = await pool.query(
    "SELECT 1 FROM season_entries WHERE saved_team_id = $1 LIMIT 1",
    [teamId],
  );
  return result.rowCount > 0;
}

export async function hasFriendlyGames(pool, teamId) {
  const result = await pool.query(`SELECT 1 FROM season_pairings WHERE match_kind='friendly'
    AND (friendly_home_team_id=$1 OR friendly_away_team_id=$1) LIMIT 1`, [teamId]);
  return result.rowCount > 0;
}

/**
 * Whether Coach's Safe has a transfer recorded for the team (`coach_funds`): its money came from there, or
 * went there. The record names the team, so the team stays.
 */
export async function hasCoachFunds(pool, teamId) {
  const result = await pool.query("SELECT 1 FROM coach_funds WHERE team_id = $1 LIMIT 1", [teamId]);
  return result.rowCount > 0;
}

export async function userHasFriendlyGames(pool, userId) {
  const result = await pool.query(`SELECT 1 FROM season_pairings WHERE match_kind='friendly'
    AND (friendly_home_user_id=$1 OR friendly_away_user_id=$1) LIMIT 1`, [userId]);
  return result.rowCount > 0;
}
