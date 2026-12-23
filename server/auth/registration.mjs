/**
 * The switch that says whether the site takes new coach accounts (migration 025).
 *
 * One row of `site_settings`, open until an administrator closes it. It is read by the sign-in page, which
 * shows the registration form only while it is open, and by `POST /api/auth/register`, which is what
 * actually refuses: a page can be skipped, the route cannot. An administrator's own way of making a coach
 * (`POST /api/admin/coaches`) does not ask it.
 */
import { pool } from "../db/pool.mjs";

/**
 * @param {{query: Function}} [db] the pool, or a transaction's client
 * @returns {Promise<boolean>} true while anyone may register
 */
export async function readRegistrationOpen(db = pool) {
  const { rows } = await db.query("SELECT coach_registration_open AS open FROM site_settings");
  return rows[0].open;
}

/**
 * Opens or closes registration; writing the value it already has is not an error.
 *
 * @param {{query: Function}} db
 * @param {boolean} open
 * @returns {Promise<boolean>} the value as stored
 */
export async function writeRegistrationOpen(db, open) {
  const { rows } = await db.query(
    "UPDATE site_settings SET coach_registration_open = $1, updated_at = now() RETURNING coach_registration_open AS open",
    [open],
  );
  return rows[0].open;
}
