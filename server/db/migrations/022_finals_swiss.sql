-- A proxy is a playable Swiss table with just one registered side.
-- BYE rewards are attached to the specific match, never to a seat in the draw.
-- NULL leaves historical results untouched, {} is a pending pair of MVPs.
ALTER TABLE season_pairings
  ADD COLUMN finals_proxy boolean NOT NULL DEFAULT false,
  ADD COLUMN finals_bye_mvps text[],
  ADD CONSTRAINT finals_proxy_table CHECK (
    NOT finals_proxy OR (match_kind='finals' AND finals_slot IS NULL AND away_entry_id IS NULL
      AND (result_status <> 'confirmed' OR (home_touchdowns IS NOT NULL AND away_touchdowns IS NOT NULL
        AND home_touchdowns <> away_touchdowns)))
  ),
  ADD CONSTRAINT finals_bye_award CHECK (
    finals_bye_mvps IS NULL OR (match_kind='finals' AND finals_slot IS NULL AND away_entry_id IS NULL
      AND NOT finals_proxy AND result_status='confirmed' AND cardinality(finals_bye_mvps) IN (0,2))
  );

CREATE OR REPLACE VIEW match_pairing_context AS
  SELECT h.*, p.finals_proxy, p.finals_bye_mvps
  FROM match_pairing_history h JOIN season_pairings p ON p.id=h.id
  WHERE h.preparation_status IS DISTINCT FROM 'voided';
