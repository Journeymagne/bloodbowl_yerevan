-- One frozen result per season, one independent decision per participating club.
CREATE TABLE season_books (
 season_id uuid PRIMARY KEY REFERENCES seasons(id) ON DELETE RESTRICT,
 snapshot jsonb NOT NULL, settings jsonb NOT NULL, awards jsonb NOT NULL DEFAULT '[]',
 opened_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz,
 revision integer NOT NULL DEFAULT 1
);
ALTER TABLE season_entries ADD COLUMN opening_roster jsonb;
ALTER TABLE season_entries ADD COLUMN withdrawal_roster jsonb;
CREATE TABLE season_clubs (
 season_id uuid REFERENCES season_books(season_id) ON DELETE CASCADE,
 team_id uuid REFERENCES saved_teams(id) ON DELETE RESTRICT,
 owner_id uuid NOT NULL REFERENCES users(id),
 name text NOT NULL, login text NOT NULL, slug text NOT NULL, logo text,
 phase text NOT NULL CHECK (phase IN ('withdrawn','grading','ready','frozen','drafting','done','retired')),
 opening jsonb, ending jsonb NOT NULL, before_draft jsonb, after_draft jsonb,
 roster jsonb NOT NULL, progress jsonb NOT NULL DEFAULT '{}', draft jsonb,
 prize integer NOT NULL DEFAULT 0, deposit integer NOT NULL DEFAULT 0,
 target uuid REFERENCES seasons(id), revision integer NOT NULL DEFAULT 1,
 PRIMARY KEY (season_id,team_id)
);
CREATE UNIQUE INDEX season_single_hold ON season_clubs(team_id)
 WHERE phase NOT IN ('done','withdrawn');
CREATE TABLE season_journal (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, season_id uuid NOT NULL REFERENCES seasons(id),
 team_id uuid, actor uuid NOT NULL, action text NOT NULL, details jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE coach_funds (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id),
 season_id uuid NOT NULL REFERENCES seasons(id), team_id uuid NOT NULL REFERENCES saved_teams(id),
 kind text NOT NULL CHECK(kind IN ('close','redraft','new')), amount integer NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(season_id,team_id,kind)
);
CREATE INDEX coach_funds_by_owner ON coach_funds(owner_id);

CREATE FUNCTION club_held(tid uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT FROM season_clubs WHERE team_id=tid AND phase NOT IN ('done','withdrawn'))
$$;
CREATE FUNCTION guard_season_club() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='season_entries' THEN
   IF TG_OP='UPDATE' AND NEW.withdrawn_at IS NOT NULL THEN
     IF OLD.withdrawn_at IS NULL THEN SELECT roster INTO NEW.withdrawal_roster FROM saved_teams WHERE id=OLD.saved_team_id; END IF;
     RETURN NEW;
   END IF;
   IF TG_OP='INSERT' OR NEW.saved_team_id IS DISTINCT FROM OLD.saved_team_id THEN
     SELECT roster INTO NEW.opening_roster FROM saved_teams WHERE id=NEW.saved_team_id FOR UPDATE;
   END IF;
   IF club_held(NEW.saved_team_id) OR EXISTS(SELECT FROM season_books WHERE season_id=NEW.season_id)
     THEN RAISE EXCEPTION 'Club awaiting re-draft' USING ERRCODE='SEA01'; END IF;
 ELSIF TG_TABLE_NAME='saved_teams' THEN
   IF club_held(OLD.id) AND current_setting('gata.closing_team',true) IS DISTINCT FROM OLD.id::text
     THEN RAISE EXCEPTION 'Club awaiting re-draft' USING ERRCODE='SEA01'; END IF;
   IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 ELSIF TG_TABLE_NAME='finals' THEN
   IF EXISTS(SELECT FROM season_books WHERE season_id=OLD.season_id)
     THEN RAISE EXCEPTION 'Season locked' USING ERRCODE='SEA01'; END IF;
   IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 ELSIF TG_TABLE_NAME='season_pairings' THEN
   IF NEW.match_kind='friendly' AND (club_held(NEW.friendly_home_team_id) OR club_held(NEW.friendly_away_team_id))
     THEN RAISE EXCEPTION 'Club awaiting re-draft' USING ERRCODE='SEA01'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER season_capture_entry BEFORE INSERT OR UPDATE ON season_entries FOR EACH ROW EXECUTE FUNCTION guard_season_club();
CREATE TRIGGER season_protect_roster BEFORE UPDATE OR DELETE ON saved_teams FOR EACH ROW EXECUTE FUNCTION guard_season_club();
CREATE TRIGGER season_protect_finals BEFORE UPDATE OR DELETE ON finals FOR EACH ROW EXECUTE FUNCTION guard_season_club();
CREATE TRIGGER season_protect_friendly BEFORE INSERT ON season_pairings FOR EACH ROW EXECUTE FUNCTION guard_season_club();
