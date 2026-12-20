-- Existing finals were always eight-team draws, whatever the standings highlighted.
ALTER TABLE finals ADD COLUMN playoff_size integer NOT NULL DEFAULT 8 CHECK (playoff_size IN (4,8,16)),
  DROP CONSTRAINT finals_swiss_rounds_check,
  ADD CONSTRAINT finals_swiss_rounds_check CHECK (swiss_rounds BETWEEN
    (CASE playoff_size WHEN 4 THEN 2 WHEN 16 THEN 4 ELSE 3 END) AND 99);
ALTER TABLE season_pairings DROP CONSTRAINT season_pairings_finals_slot_check,
  ADD CONSTRAINT season_pairings_finals_slot_check CHECK (finals_slot IN
    ('R1','R2','R3','R4','R5','R6','R7','R8','Q1','Q2','Q3','Q4','S1','S2','F'));

ALTER TABLE seasons ADD COLUMN regular_rounds integer CHECK (regular_rounds BETWEEN 1 AND 99),
  ADD COLUMN finals_rounds integer NOT NULL DEFAULT 3 CHECK (finals_rounds BETWEEN 2 AND 99),
  ADD COLUMN late_registration boolean NOT NULL DEFAULT true,
  ALTER COLUMN playoff_places SET DEFAULT 8;
UPDATE seasons s SET playoff_places=8, finals_rounds=f.swiss_rounds FROM finals f WHERE f.season_id=s.id;
UPDATE seasons SET playoff_places=8 WHERE status='active' AND (playoff_places IS NULL OR playoff_places NOT IN (4,8,16));
UPDATE seasons SET finals_rounds=4 WHERE status='active' AND playoff_places=16;

CREATE FUNCTION registration_open(s seasons) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT s.status='active' AND NOT EXISTS(SELECT FROM finals WHERE season_id=s.id)
    AND NOT EXISTS(SELECT FROM season_books WHERE season_id=s.id)
    AND NOT EXISTS(SELECT FROM season_rounds WHERE season_id=s.id
      AND (NOT s.late_registration OR (status<>'draft' AND round_number>=s.regular_rounds)))
$$;

CREATE OR REPLACE FUNCTION guard_finals_season() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sid uuid; season seasons;
BEGIN
  IF TG_TABLE_NAME = 'season_pairings' THEN
    IF COALESCE(NEW.round_id,OLD.round_id) IS NULL THEN RETURN COALESCE(NEW,OLD); END IF;
    SELECT season_id INTO sid FROM season_rounds WHERE id=COALESCE(NEW.round_id,OLD.round_id);
  ELSE
    sid := COALESCE(NEW.season_id,OLD.season_id);
  END IF;
  SELECT * INTO season FROM seasons WHERE id=sid FOR KEY SHARE;
  IF EXISTS (SELECT 1 FROM finals WHERE season_id=sid) THEN
    RAISE EXCEPTION 'Season locked for Finals' USING ERRCODE='FNL01';
  END IF;
  IF EXISTS (SELECT FROM season_books WHERE season_id=sid) THEN
    RAISE EXCEPTION 'Season locked' USING ERRCODE='SEA01';
  END IF;
  IF TG_TABLE_NAME='season_rounds' AND TG_OP='INSERT' THEN
    IF NEW.round_number>season.regular_rounds THEN
      RAISE EXCEPTION 'Regular season round limit' USING ERRCODE='SEA02';
    END IF;
  ELSIF TG_TABLE_NAME='season_entries' AND TG_OP<>'DELETE' THEN
    IF NEW.withdrawn_at IS NULL AND (TG_OP='INSERT' OR OLD.withdrawn_at IS NOT NULL)
       AND season.status='active' AND NOT registration_open(season) THEN
      RAISE EXCEPTION 'Registration closed' USING ERRCODE='SEA03';
    END IF;
  END IF;
  RETURN COALESCE(NEW,OLD);
END $$;
