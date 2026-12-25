/**
 * The history of a team's edits (migration 026): written with each of them, read by the administration.
 *
 * `recordRosterEdit` is the one place that inserts `team_roster_edits` rows. Call it inside the transaction that writes
 * the roster, once the write is made: a refused or stale write leaves no row, and a row never outlives its write. What
 * the site writes on its own — a match's preparation, a finished match and its undo, a finals bye, the season's closing — is no edit, and has
 * records of its own.
 *
 * The pages are the treasury history's (`readHistoryRows`, team-ledger.mjs): newest first, by the row's own time and id.
 */
import { rosterChanges } from "../../src/domain/roster/changes.mjs";
import { normalizeDraft, teamBySlug } from "../domain/roster.mjs";
import { historySince, readHistoryRows } from "./team-ledger.mjs";

const PAGE_SQL = `
  SELECT edits.id, users.login, edits.by_admin, edits.changes, edits.created_at, edits.created_at::text AS at
    FROM team_roster_edits edits LEFT JOIN users ON users.id = edits.actor_user_id
   WHERE edits.saved_team_id = $1 AND ($2::timestamptz IS NULL OR (edits.created_at, edits.id) < ($2::timestamptz, $3::uuid))
   ORDER BY edits.created_at DESC, edits.id DESC
   LIMIT $4 + 1`;

/**
 * One row for one write, or none when it changed nothing.
 *
 * @param {{ query: Function }} client a pg client inside the write's transaction
 * @param {object} edit
 * @param {{ id: string, name: string, base_team_slug: string, logo_data?: string|null, roster: object }} edit.team the
 *   team's row as it was before the write, locked
 * @param {{ name?: string, base_team_slug?: string, logo_data?: string|null, roster: object }} edit.after what the write
 *   set; a column it leaves out stayed as it was
 * @param {{ id?: string|null, admin?: boolean }} edit.actor who wrote it, and whether on the administration's route
 * @param {{ left?: string, joined?: string }} [edit.words] as `rosterChanges` takes them: a death and its undo
 */
export async function recordRosterEdit(client, { team, after, actor, words }) {
  const side = (row) => ({ name: row.name, race: teamBySlug(row.base_team_slug), slug: row.base_team_slug, logo: row.logo_data, roster: normalizeDraft(row.roster ?? {}) });
  let changes;
  try {
    changes = rosterChanges(side(team), side({ ...team, ...after }), words);
  } catch (error) {
    // The history describes a write and never refuses one: a roster it cannot read is said to have changed.
    console.error(`the edit of team ${team.id} could not be described`, error);
    changes = [{ field: "undescribed" }];
  }
  if (!changes.length) return;
  await client.query(
    "INSERT INTO team_roster_edits (saved_team_id, actor_user_id, by_admin, changes) VALUES ($1, $2, $3, $4)",
    [team.id, actor.id ?? null, Boolean(actor.admin), JSON.stringify(changes)],
  );
}

/**
 * One page of a team's edits, newest first, and since when they are kept.
 *
 * @param {{ query: Function }} db @param {string} teamId
 * @param {{ before?: {at: string, id: string}|null, limit?: number }} [page] as `historyPageOf` reads it
 * @returns {Promise<{ edits: object[], next: string|null, since: Date|null }>} each edit `{ id, author, byAdmin, changes,
 *   createdAt }`; `author` is a login, null when the account is no more
 */
export async function readRosterEdits(db, teamId, page) {
  const { rows, next } = await readHistoryRows(db, PAGE_SQL, teamId, page);
  const edits = rows.map((row) => ({ id: row.id, author: row.login, byAdmin: row.by_admin, changes: row.changes, createdAt: row.created_at }));
  return { edits, next, since: await historySince(db, "026_team_roster_edits.sql") };
}
