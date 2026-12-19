-- Voided matches retain their original round, evidence and team references.
-- Only active rounds participate in draws and the per-tournament unique key.
ALTER TABLE finals_rounds
  ALTER COLUMN finals_id DROP NOT NULL,
  ADD COLUMN retired_finals_id uuid,
  ADD COLUMN voided_at timestamptz,
  ADD COLUMN entry_state jsonb,
  ADD CONSTRAINT finals_round_owner CHECK (
    (finals_id IS NOT NULL AND retired_finals_id IS NULL AND voided_at IS NULL) OR
    (finals_id IS NULL AND retired_finals_id IS NOT NULL AND voided_at IS NOT NULL)
  );

ALTER VIEW match_pairing_context RENAME TO match_pairing_history;
CREATE VIEW match_pairing_context AS
  SELECT * FROM match_pairing_history WHERE preparation_status IS DISTINCT FROM 'voided';

CREATE TABLE finals_roster_checkpoints (
  pairing_id uuid NOT NULL REFERENCES season_pairings(id) ON DELETE RESTRICT,
  saved_team_id uuid NOT NULL REFERENCES saved_teams(id) ON DELETE RESTRICT,
  before_roster jsonb NOT NULL,
  before_revision integer NOT NULL,
  after_roster jsonb NOT NULL,
  after_revision integer NOT NULL,
  extra jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY(pairing_id,saved_team_id)
);
CREATE INDEX finals_team_checkpoints ON finals_roster_checkpoints(saved_team_id);

-- Existing rounds predate late enrollment and reinstatement. Preserve the
-- withdrawals which happened before this draw. Drafts forbid withdrawal.
UPDATE finals_rounds r SET entry_state=(
  SELECT jsonb_agg(jsonb_build_object('id',entry_id,'lot',lot,'withdrawn_at',
    CASE WHEN withdrawn_at <= (SELECT min(created_at) FROM season_pairings WHERE finals_round_id=r.id)
         THEN withdrawn_at END))
    FROM finals_entries e WHERE e.finals_id=r.finals_id
) WHERE status<>'draft';

-- Previous manual results had no roster write. Never accept a team edited
-- after confirmation as the original baseline for a rollback.
INSERT INTO finals_roster_checkpoints
  (pairing_id,saved_team_id,before_roster,before_revision,after_roster,after_revision,extra)
  SELECT p.id,t.id,t.roster,t.revision,t.roster,t.revision,
    jsonb_build_object('manual',true,'changed',p.confirmed_at IS NULL OR t.updated_at>p.confirmed_at)
  FROM season_pairings p JOIN season_entries e ON e.id IN (p.home_entry_id,p.away_entry_id)
  JOIN saved_teams t ON t.id=e.saved_team_id
  WHERE p.match_kind='finals' AND p.result_status='confirmed'
    AND NOT EXISTS (SELECT 1 FROM match_treasury_spends m WHERE m.pairing_id=p.id)
    AND NOT EXISTS (SELECT 1 FROM match_post_applications a WHERE a.pairing_id=p.id);

-- Preserve the actor and tournament identity even after discarding a first draft.
CREATE TABLE finals_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  season_id uuid NOT NULL,
  finals_id uuid NOT NULL,
  actor_id uuid,
  actor text NOT NULL,
  action text NOT NULL,
  round_number integer NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz DEFAULT clock_timestamp() NOT NULL
);
CREATE INDEX finals_season_audit ON finals_audit(season_id,id DESC);
