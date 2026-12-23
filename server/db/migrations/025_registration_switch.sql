-- 025_registration_switch.sql — whether the site takes new coach accounts.
--
-- Anyone could register: the form is on the sign-in page and POST /api/auth/register asks nothing of
-- the visitor. A league whose coaches all have accounts has no use for that door between seasons, so an
-- administrator can now close it («Администрирование → Тренеры») and open it again when newcomers are
-- expected. Closed, the administrator still makes a coach with a team himself (POST /api/admin/coaches).
--
-- `site_settings` is one row, and stays one: its key is a boolean that may only be true. It is a table
-- of its own, not a column of `seasons`, because the switch is about accounts and outlives every season
-- (a season's own `late_registration` and `registration_open(seasons)` are about entering teams into it).
--
-- The row is written here as open, which is how the site behaved before this migration: nothing changes
-- for anybody until an administrator moves the switch.

CREATE TABLE site_settings (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  coach_registration_open boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO site_settings DEFAULT VALUES;
