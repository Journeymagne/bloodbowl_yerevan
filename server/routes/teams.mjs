/**
 * A coach's saved teams.
 *
 * Lifted out of handleApi by step 4.9. The two functions the routes lean on
 * came with them, because they are about teams and nothing else: readTeamBody,
 * which is where the league's rules are enforced at the boundary, and
 * writeSavedTeam, which is where a stale write is refused.
 */
import { isDeepStrictEqual } from "node:util";
import { pool } from "../db/pool.mjs";
import { positiveIntegerFromEnv } from "../config/env-number.mjs";
import { validAdminEdit } from "../../src/domain/roster/admin-edit.mjs";
import { withTransaction } from "../db/transaction.mjs";
import { claimBye, PENDING_FINALS_BYES } from "../finals/bye.mjs";
import { httpError, readJson, sendJson } from "../http/responses.mjs";
import { errorPayload } from "../http/errors.mjs";
import { currentUser } from "../auth/session.mjs";
import { publicSavedTeamSummary, serializeRosterForStorage } from "../api/serializers.mjs";
import { blockingViolations, checkRoster, normalizeDraft, rosterRefusal, teamBySlug } from "../domain/roster.mjs";
import { MAX_SPP_EDIT_STEPS, VALIDATION_CODES } from "../../src/domain/roster/validate.mjs";
import { classifyTreasuryChange } from "../../src/domain/roster/ledger.mjs";
import { stageViolations } from "../../src/domain/roster/stage.mjs";
import { COACH_TEAM_COLUMNS, coachTeam, hasCoachFunds, hasSeasonHistory, hasFriendlyGames, readPublicTeam } from "../api/team-queries.mjs";
import { recordRosterEdit } from "../api/roster-edits.mjs";
import { writeLedgerEntries } from "../api/team-ledger.mjs";
import { refuseSiteRolls, settleRosterRolls } from "../api/dice-rolls.mjs";
import { UUID_SOURCE, teamForUser } from "../api/team-access.mjs";
import { writeMatchEvents } from "../season/match-events-store.mjs";
import { refuseWhilePlaying } from "../season/live-match.mjs";
import { sppEdits } from "../../src/domain/post-match/events.mjs";
import { handleTeamResourceRoutes } from "./team-resources.mjs";

/** A team's name is at most this many characters, after trimming. */
export const TEAM_NAME_MAX_LENGTH = 100;

/**
 * Refuses a name longer than a team may be given. For a name that is new — a team being made, a rename:
 * `readTeamBody` does not ask, because every save of a roster sends the name again, and a team named
 * before there was a maximum must still be saved under the name it has (`writeSavedTeam`).
 *
 * @param {string} name trimmed
 * @throws 400 TEAM_NAME_TOO_LONG
 */
export function refuseLongTeamName(name) {
  if (name.length > TEAM_NAME_MAX_LENGTH) throw httpError(400, "TEAM_NAME_TOO_LONG", { limit: TEAM_NAME_MAX_LENGTH });
}

/** How many teams a coach may have in the build (`draft`) at a time. */
const DRAFT_TEAMS_LIMIT = positiveIntegerFromEnv("DRAFT_TEAMS_PER_COACH_LIMIT", 12);

const TEAM = new RegExp(`^/api/teams/(${UUID_SOURCE})$`, "i");
const FINALS_BYE = new RegExp(`^/api/teams/(${UUID_SOURCE})/finals-bye/(${UUID_SOURCE})$`, "i");

/** Answer, and say the request is handled — the chain stops at the first true. */
function send(response, status, payload) {
  sendJson(response, status, payload);
  return true;
}

/** The same, for a refusal the client can translate. */
function sendError(response, status, code, params) {
  return send(response, status, errorPayload(code, params));
}

function protectAdminEdits(before, after) {
  const current = new Map((before.players ?? []).filter(Boolean).map(p => [String(p.id), p]));
  for (const player of after.players) {
    const previous = current.get(String(player.id));
    if (!isDeepStrictEqual(previous?.adminEdit, player.adminEdit)
      || (player.adminEdit && Number(previous.rowIndex) !== Number(player.rowIndex))) throw httpError(403, "ADMIN_REQUIRED");
  }
}

async function assignBye(request, response, [, teamId, pairingId]) {
  const user = await currentUser(request);
  if (!user) return sendError(response, 401, "NOT_AUTHORIZED");
  const body = await readJson(request);
  const team = await withTransaction(client => claimBye(client, teamId, pairingId, user, body));
  return send(response, 200, { team });
}

async function getTeam(request, response, id) {
  const user = await currentUser(request);
  if (!user) return sendError(response, 401, "NOT_AUTHORIZED");
  const result = await pool.query(
    `SELECT ${COACH_TEAM_COLUMNS}, ${PENDING_FINALS_BYES} FROM saved_teams WHERE id = $1 AND user_id = $2`, [id, user.id],
  );
  if (!result.rows[0]) return sendError(response, 404, "TEAM_NOT_FOUND");
  const team = coachTeam(result.rows[0]);
  if (result.rows[0].pending_byes) team.finalsByes = result.rows[0].pending_byes;
  return send(response, 200, { team });
}

/**
 * A coach's new team, born in `draft` (stage 12, decision 26): the build goes on on the team's pages, Start
 * Re-rolls included, and an admin moves it to `active`. The create is not held to the stage — what the build
 * bought is the draft's to keep.
 *
 * A coach has at most DRAFT_TEAMS_LIMIT teams in the build: a team is what an account makes with nobody's
 * leave, each as large as a roster and a logo may be. Only the drafts are counted. A team that plays was
 * moved there by an administrator, and one with a history cannot be deleted: a count of every team would
 * in time refuse a coach who can do nothing about it. An administrator is not held to the limit.
 *
 * The count and the INSERT are one transaction that holds the coach's row first, so two creates at once are
 * counted one after the other. `FOR NO KEY UPDATE`, as a settings save takes it (account.mjs): the writes
 * that only name the user do not wait on it, and nothing is locked after it.
 *
 * @param {{id: string}} user who is asking, as `currentUser` returns it
 * @param {{name: string, baseTeamSlug: string, logoData: string|null, roster: object}} team what `readTeamBody` accepted
 * @returns {Promise<object>} the team in GET's shape, `inActiveSeason` included, which the row of an INSERT cannot say
 * @throws 409 TOO_MANY_DRAFT_TEAMS; 401 NOT_AUTHORIZED when the coach was deleted while this waited its turn
 */
async function createTeam(user, { name, baseTeamSlug, logoData, roster }) {
  return withTransaction(async (client) => {
    const { rows: [owner] } = await client.query("SELECT is_admin FROM users WHERE id = $1 FOR NO KEY UPDATE", [user.id]);
    if (!owner) throw httpError(401, "NOT_AUTHORIZED");
    if (!owner.is_admin) {
      const counted = await client.query("SELECT count(*)::int AS drafts FROM saved_teams WHERE user_id = $1 AND stage = 'draft'", [user.id]);
      if (counted.rows[0].drafts >= DRAFT_TEAMS_LIMIT) throw httpError(409, "TOO_MANY_DRAFT_TEAMS", { limit: DRAFT_TEAMS_LIMIT });
    }
    const { rows: [made] } = await client.query(
      `INSERT INTO saved_teams (user_id, name, base_team_slug, logo_data, roster, stage)
       VALUES ($1, $2, $3, $4, $5, 'draft')
       RETURNING id`,
      [user.id, name, baseTeamSlug, logoData, serializeRosterForStorage(roster)],
    );
    return readPublicTeam(client, made.id);
  });
}

/**
 * @returns {Promise<boolean>} true when this module answered the request
 */
export async function handleTeamRoutes(request, response, url) {
  if (await handleTeamResourceRoutes(request, response, url)) return true; // /api/teams/:id/...
  if (url.pathname === "/api/teams" && request.method === "GET") {
    const user = await currentUser(request);
    if (!user) return sendError(response, 401, "NOT_AUTHORIZED");
    const result = await pool.query(
      `SELECT ${COACH_TEAM_COLUMNS} FROM saved_teams WHERE user_id = $1 ORDER BY updated_at DESC`,
      [user.id],
    );
    return send(response, 200, { teams: result.rows.map(coachTeam) });
  }

  if (url.pathname === "/api/teams" && request.method === "POST") {
    const user = await currentUser(request);
    if (!user) return sendError(response, 401, "NOT_AUTHORIZED");
    const team = await readTeamBody(request);
    refuseLongTeamName(team.name);
    protectAdminEdits({}, team.roster);
    refuseSiteRolls(team.roster);
    return send(response, 201, { team: await createTeam(user, team) });
  }

  // A UUID or no route: anything else would reach `::uuid` and come back as a 500 (22P02).
  const bye = request.method === "POST" && url.pathname.match(FINALS_BYE);
  if (bye) return assignBye(request, response, bye);

  const teamMatch = url.pathname.match(TEAM);
  if (teamMatch && request.method === "GET") return getTeam(request, response, teamMatch[1]);

  if (teamMatch && request.method === "PATCH") {
    const user = await currentUser(request);
    if (!user) return sendError(response, 401, "NOT_AUTHORIZED");
    const { body, name, baseTeamSlug, logoData, roster } = await readTeamBody(request);
    const written = await writeSavedTeam({
      teamId: teamMatch[1], ownerId: user.id,
      name, baseTeamSlug, logoData, roster, revision: body.revision,
      actor: { id: user.id, admin: false },
    });
    if (!written) return sendError(response, 404, "TEAM_NOT_FOUND");
    if (written.conflict) {
      return send(response, 409, {
        ...errorPayload("TEAM_SAVED_ELSEWHERE"),
        team: written.conflict,
      });
    }
    return send(response, 200, { team: written.team });
  }

  if (teamMatch && request.method === "DELETE") {
    const user = await currentUser(request);
    if (!user) return sendError(response, 401, "NOT_AUTHORIZED");
    // Whose it is comes first: a team that is not this coach's is not found, and nothing is said of its history.
    const team = await teamForUser(pool, teamMatch[1], user);
    // A team that has played in a season cannot be deleted: its matches are
    // its opponents' results too. The RESTRICT constraint behind this would
    // stop it anyway, but as a 500 nobody can act on. The same for a transfer of Coach's Safe.
    if (await hasSeasonHistory(pool, team.id)) {
      return sendError(response, 409, "TEAM_IN_SEASON_CANNOT_BE_DELETED");
    }
    if (await hasFriendlyGames(pool, team.id)) return sendError(response, 409, "TEAM_IN_FRIENDLY_GAMES");
    if (await hasCoachFunds(pool, team.id)) return sendError(response, 409, "TEAM_HAS_COACH_FUNDS");
    const deleted = await pool.query(`DELETE FROM saved_teams WHERE id = $1 AND user_id = $2`, [team.id, user.id]);
    if (!deleted.rowCount) return sendError(response, 404, "TEAM_NOT_FOUND"); // deleted since it was read
    return send(response, 200, { ok: true });
  }

  return false;
}

/**
 * Write a team, refusing to overwrite work the client has not seen.
 *
 * Two tabs on the same roster used to be a race the loser never heard about:
 * both PATCH, the second wins, and the first coach's edits are gone with no
 * message. The client sends the revision it last saw; the write lands only
 * while that still matches, and a mismatch answers 409 with the team as it now
 * stands, so the interface can offer a choice instead of guessing.
 *
 * A coach's save must carry the revision: one without it is refused (400 FIELD_INVALID), since a write
 * that names no copy of the team would land on whatever is there. An administrator's body with no
 * revision still writes unconditionally. That is deliberate rather than an oversight: admin paths
 * create teams without ever having read one, and refusing them would break flows this step is not about.
 *
 * It is one transaction: the row is locked for the length of the write, and the
 * revision is compared against the locked row, so nothing can move it between
 * the check and the UPDATE. The stage rule is checked on the same row, after
 * the revision (a stale tab hears "saved elsewhere" before anything else), and
 * only for a coach — `actor.admin` is the admin route, which is not held to it.
 * The site rolls the roster refers to are settled next, for a coach and an admin
 * alike (`settleRosterRolls`): a new reference uses its roll, a dropped one frees
 * it, and a roll that does not fit, is used already, or is taken or given back out
 * of its turn refuses the save. The
 * treasury change is journaled in the same transaction (team_ledger), after
 * the write and before the commit, so a refused or stale save leaves no line
 * and a line never outlives its save — nor does a roll's `used_at`. The SPP
 * change goes in after it on the same terms, as settled match events without
 * a match (`sppEdits`, actor included): an edit outside a match, which the blob
 * takes as it is saved and the player's history shows. A change of more than
 * MAX_SPP_EDIT_STEPS steps is refused before anything is written, the rolls
 * included. What the save changed goes last into the administration's history of edits
 * (`recordRosterEdit`), which refuses nothing. The team the save answers with, like the one a conflict shows, is
 * read in the transaction (`readPublicTeam`), after the writes: GET's shape,
 * `inActiveSeason` included. While the team plays a match, a coach's write is refused (TEAM_IN_MATCH, stage 09a)
 * — after the revision, so a stale tab still hears it was saved elsewhere; the admin's is not (the repair path).
 * A rename to a name over the maximum is refused for both (`refuseLongTeamName`), after the revision too; a
 * save that keeps the name the team has is not asked how long it is. A coach's save keeps the team's race
 * (409 TEAM_RACE_FIXED, after the revision as well): the race is chosen when the team is made, and a squad
 * of another race is another team. An administrator's may change it.
 *
 * @param {string|null} ownerId restricts the write to one owner; null for admin
 * @param {{id?: string, admin?: boolean}} [actor] who is writing
 * @returns {Promise<{team: object}|{conflict: object}|null>} null when no such team
 * @throws {Error} a 400 FIELD_INVALID {field: "revision"} for a coach's save without one;
 *   a 400 TEAM_NAME_TOO_LONG for a rename over the maximum; a 409 TEAM_RACE_FIXED for a coach's change of race;
 *   a 422 STAGE_PURCHASE_LOCKED when a coach buys what the stage forbids;
 *   a 422 ROSTER_BREAKS_THE_RULES (SPP_EDIT_TOO_LARGE) for an SPP change too large for one save;
 *   a 422 DICE_ROLL_MISMATCH or 409 DICE_ROLL_USED for a site roll the save cannot take;
 *   a 422 TEAM_IN_MATCH for a coach's save while the team plays a match
 */
export async function writeSavedTeam({ teamId, ownerId, name, baseTeamSlug, logoData, roster, revision, actor = {} }) {
  const expected = Number.isInteger(revision) ? revision : null;
  if (!actor.admin && expected === null) throw httpError(400, "FIELD_INVALID", { field: "revision" });
  const owner = ownerId ?? null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const locked = (await client.query(
      `SELECT id, name, roster, stage, revision, base_team_slug, logo_data FROM saved_teams
        WHERE id = $1 AND ($2::uuid IS NULL OR user_id = $2::uuid) FOR UPDATE`,
      [teamId, owner],
    )).rows[0];
    if (!locked) {
      await client.query("ROLLBACK");
      return null;
    }
    if (expected !== null && locked.revision !== expected) {
      const current = await readPublicTeam(client, teamId);
      await client.query("ROLLBACK");
      return { conflict: current };
    }
    if (name !== locked.name) refuseLongTeamName(name);
    if (!actor.admin && baseTeamSlug !== locked.base_team_slug) throw httpError(409, "TEAM_RACE_FIXED");
    if (!actor.admin) await refuseWhilePlaying(client, teamId);
    const before = normalizeDraft(locked.roster);
    if (!actor.admin) protectAdminEdits(before, roster);
    if (!actor.admin) refuseLockedPurchases(before, roster, locked.stage);
    const edits = sppEditsWithin(before, roster);
    await settleRosterRolls(client, { teamId, race: teamBySlug(baseTeamSlug), raceBefore: teamBySlug(locked.base_team_slug), before, after: roster });
    await client.query(
      `UPDATE saved_teams
          SET name = $2,
              base_team_slug = $3,
              logo_data = $4,
              roster = $5,
              revision = revision + 1,
              updated_at = now()
        WHERE id = $1`,
      [teamId, name, baseTeamSlug, logoData, serializeRosterForStorage(roster)],
    );
    // The race is what prices a sale; after a race change the old squad has no price here.
    const race = locked.base_team_slug === baseTeamSlug ? teamBySlug(baseTeamSlug) : null;
    const entries = classifyTreasuryChange(race, before, roster, { admin: Boolean(actor.admin) });
    await writeLedgerEntries(client, { teamId, opening: before.treasury, entries, actorId: actor.id ?? null });
    await writeMatchEvents(client, { teamId, pairingId: null, events: edits, actorId: actor.id ?? null, settled: true });
    await recordRosterEdit(client, { team: locked, after: { name, base_team_slug: baseTeamSlug, logo_data: logoData, roster }, actor });
    const team = await readPublicTeam(client, teamId);
    await client.query("COMMIT");
    return { team };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** A save's SPP change as the rows it writes, or the refusal of one with more steps than one save may make. */
function sppEditsWithin(before, after) {
  const edits = sppEdits(before, after);
  if (edits.length > MAX_SPP_EDIT_STEPS) {
    throw rosterRefusal([{ code: VALIDATION_CODES.SPP_EDIT_TOO_LARGE, params: { limit: MAX_SPP_EDIT_STEPS } }]);
  }
  return edits;
}

/** The first re-roll the stage does not allow, as the refusal the client translates. */
function refuseLockedPurchases(before, after, stage) {
  const [violation] = stageViolations(before, after, stage);
  if (violation) throw httpError(422, "STAGE_PURCHASE_LOCKED", violation.params);
}

/**
 * Read and check a team body. Both the coach's endpoints and the admin ones
 * go through here, because the API is the boundary — a roster that breaks the
 * rules is just as wrong when an admin sends it.
 */
export async function readTeamBody(request) {
  const body = await readJson(request);
  const name = String(body.name ?? "").trim();
  const baseTeamSlug = String(body.baseTeamSlug ?? "").trim();
  const logoData = body.logoData ? String(body.logoData) : null;
  if (!name) throw httpError(400, "TEAM_NAME_REQUIRED");
  if (!baseTeamSlug) throw httpError(400, "BASE_TEAM_REQUIRED");
  if (logoData && Buffer.byteLength(logoData, "utf8") > 2_900_000) throw httpError(400, "LOGO_TOO_LARGE");

  if (Array.isArray(body.roster?.players) && body.roster.players.some(p => p?.adminEdit !== undefined && !validAdminEdit(p.adminEdit))) {
    throw httpError(400, "FIELD_INVALID", { field: "adminEdit" });
  }
  const { violations, roster } = checkRoster(baseTeamSlug, body.roster ?? {});
  const blocking = blockingViolations(violations);
  if (blocking.length) throw rosterRefusal(blocking);
  return { body, name, baseTeamSlug, logoData, roster };
}
