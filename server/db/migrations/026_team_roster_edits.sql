-- 026_team_roster_edits.sql — who changed what in a team, write by write.
--
-- The roster itself stays in `saved_teams.roster`: that is the source of truth, and this table only says how it came
-- to be. Nothing here reads or rewrites the blob, and nothing is refused because of it.
--
-- It is not backfilled: it starts empty, and the history begins at the `applied_at` of this migration in
-- `schema_migrations`, as the treasury's does (010).
--
-- One row is one write by a person — a save of the roster, a player's death or its undo, a hand entry of the treasury —
-- put in by the server in that write's own transaction (server/api/roster-edits.mjs). `changes` is the list
-- src/domain/roster/changes.mjs makes of the roster before and after. `by_admin` is the administration's route, which
-- an account deleted since (`actor_user_id` NULL) would otherwise no longer tell.

CREATE TABLE team_roster_edits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  saved_team_id uuid NOT NULL REFERENCES saved_teams(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  by_admin boolean NOT NULL,
  changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'array'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX team_roster_edits_team_idx ON team_roster_edits (saved_team_id, created_at DESC, id DESC);
