-- A season supplies seeds. Finals have their own clock, entrants and draw.
CREATE TABLE finals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id uuid NOT NULL UNIQUE REFERENCES seasons(id) ON DELETE RESTRICT,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','running','completed')),
  swiss_rounds integer NOT NULL CHECK (swiss_rounds BETWEEN 3 AND 99),
  current_round integer NOT NULL DEFAULT 0 CHECK (current_round BETWEEN 0 AND swiss_rounds),
  revision integer NOT NULL DEFAULT 1,
  bronze_entry_id uuid REFERENCES season_entries(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE finals_entries (
  finals_id uuid NOT NULL REFERENCES finals(id) ON DELETE CASCADE,
  entry_id uuid NOT NULL REFERENCES season_entries(id) ON DELETE RESTRICT,
  seed integer NOT NULL CHECK (seed>0),
  -- Independent lot for equal Swiss records, including the first draw.
  lot integer NOT NULL,
  snapshot jsonb NOT NULL,
  withdrawn_at timestamptz,
  PRIMARY KEY (finals_id,entry_id),
  UNIQUE (finals_id,seed),
  UNIQUE (finals_id,lot)
);

CREATE TABLE finals_rounds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  finals_id uuid NOT NULL REFERENCES finals(id) ON DELETE RESTRICT,
  round_number integer NOT NULL CHECK (round_number BETWEEN 1 AND 99),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','started','completed')),
  rematches integer NOT NULL DEFAULT 0,
  UNIQUE (finals_id,round_number)
);

ALTER TABLE season_pairings
  DROP CONSTRAINT season_pairings_match_kind_check,
  DROP CONSTRAINT pairing_match_context,
  ADD COLUMN finals_round_id uuid REFERENCES finals_rounds(id) ON DELETE RESTRICT,
  ADD COLUMN finals_slot text CHECK (finals_slot IN ('Q1','Q2','Q3','Q4','S1','S2','F')),
  ADD COLUMN shootout jsonb,
  ADD UNIQUE (finals_round_id,table_number),
  ADD UNIQUE (finals_round_id,finals_slot),
  ADD CONSTRAINT pairing_match_context CHECK (
    (match_kind='friendly' AND round_id IS NULL AND home_entry_id IS NULL AND away_entry_id IS NULL
      AND friendly_home_user_id IS NOT NULL AND friendly_away_user_id IS NOT NULL
      AND friendly_home_team_id IS NOT NULL AND friendly_away_team_id IS NOT NULL
      AND friendly_home_user_id <> friendly_away_user_id AND friendly_home_team_id <> friendly_away_team_id)
    OR (friendly_home_user_id IS NULL AND friendly_away_user_id IS NULL
      AND friendly_home_team_id IS NULL AND friendly_away_team_id IS NULL AND (
        (match_kind='league' AND round_id IS NOT NULL) OR
        (match_kind='finals' AND round_id IS NULL AND home_entry_id IS NOT NULL
          AND (away_entry_id IS NULL OR home_entry_id <> away_entry_id))
      ))
  ),
  ADD CONSTRAINT finals_match_context CHECK (
    (match_kind <> 'finals' AND finals_round_id IS NULL AND finals_slot IS NULL AND shootout IS NULL)
    OR (match_kind='finals' AND finals_round_id IS NOT NULL
      AND (finals_slot IS NULL OR away_entry_id IS NOT NULL)
      AND (result_status <> 'confirmed' OR away_entry_id IS NULL OR
        (home_touchdowns IS NOT NULL AND away_touchdowns IS NOT NULL AND home_touchdowns <> away_touchdowns)))
  );

-- Keep the regular results and qualification snapshot consistent even when an
-- admin is saving a correction or a coach is entering a team in another tab.
CREATE FUNCTION guard_finals_season() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sid uuid;
BEGIN
  IF TG_TABLE_NAME = 'season_pairings' THEN
    IF COALESCE(NEW.round_id,OLD.round_id) IS NULL THEN RETURN COALESCE(NEW,OLD); END IF;
    SELECT season_id INTO sid FROM season_rounds WHERE id=COALESCE(NEW.round_id,OLD.round_id);
  ELSE
    sid := COALESCE(NEW.season_id,OLD.season_id);
  END IF;
  PERFORM id FROM seasons WHERE id=sid FOR KEY SHARE;
  IF EXISTS (SELECT 1 FROM finals WHERE season_id=sid) THEN
    RAISE EXCEPTION 'Season locked for Finals' USING ERRCODE='FNL01';
  END IF;
  RETURN COALESCE(NEW,OLD);
END $$;
CREATE TRIGGER guard_regular_entries BEFORE INSERT OR UPDATE OR DELETE ON season_entries
  FOR EACH ROW EXECUTE FUNCTION guard_finals_season();
CREATE TRIGGER guard_regular_rounds BEFORE INSERT OR UPDATE OR DELETE ON season_rounds
  FOR EACH ROW EXECUTE FUNCTION guard_finals_season();
CREATE TRIGGER guard_regular_pairings BEFORE INSERT OR UPDATE OR DELETE ON season_pairings
  FOR EACH ROW EXECUTE FUNCTION guard_finals_season();

-- Keep all match workflows on the same pairing id. Finals only resolve via
-- finals_rounds, so a regular-season join cannot count these games.
DROP VIEW match_pairing_context;
CREATE VIEW match_pairing_context AS
SELECT p.*, CASE WHEN p.match_kind='friendly' THEN 'started' ELSE COALESCE(fr.status,r.status) END AS round_status,
  COALESCE(fr.round_number,r.round_number) AS round_number, s.id AS season_id,
  COALESCE(f.name,s.name) AS season_name, s.status AS season_status,
  COALESCE(f.current_round,s.current_round) AS season_current_round,
  COALESCE(f.created_at,s.created_at) AS season_created_at, f.id AS finals_id, f.status AS finals_status,
  COALESCE(he.user_id,p.friendly_home_user_id) AS home_user_id, hu.login AS home_user_login,
  COALESCE(ae.user_id,p.friendly_away_user_id) AS away_user_id, au.login AS away_user_login,
  ht.id AS home_team_id, ht.name AS home_team_name, ht.base_team_slug AS home_team_slug,
  at.id AS away_team_id, at.name AS away_team_name, at.base_team_slug AS away_team_slug,
  (ht.logo_data IS NOT NULL AND ht.logo_data <> '') AS home_team_has_logo,
  (at.logo_data IS NOT NULL AND at.logo_data <> '') AS away_team_has_logo
FROM season_pairings p
LEFT JOIN finals_rounds fr ON fr.id=p.finals_round_id
LEFT JOIN finals f ON f.id=fr.finals_id
LEFT JOIN season_rounds r ON r.id=p.round_id
LEFT JOIN seasons s ON s.id=COALESCE(r.season_id,f.season_id)
LEFT JOIN season_entries he ON he.id=p.home_entry_id
LEFT JOIN season_entries ae ON ae.id=p.away_entry_id
LEFT JOIN users hu ON hu.id=COALESCE(he.user_id,p.friendly_home_user_id)
LEFT JOIN users au ON au.id=COALESCE(ae.user_id,p.friendly_away_user_id)
LEFT JOIN saved_teams ht ON ht.id=COALESCE(he.saved_team_id,p.friendly_home_team_id)
LEFT JOIN saved_teams at ON at.id=COALESCE(ae.saved_team_id,p.friendly_away_team_id);
