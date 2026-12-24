/**
 * A result one coach proposes and the other answers (`POST /api/games/:id/propose|confirm|reject`).
 *
 * What the other coach confirms is what is stored when they answer. So while a result waits for that
 * answer, the coach who proposed it cannot put another in its place.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { callApi, seedCoach, seedTeam, withApiDatabase } from "./helpers/api-db.mjs";
import { scratchSkip } from "./helpers/scratch-db.mjs";

const db = { skip: scratchSkip };
const verdict = (answer) => [answer.status, answer.body?.error?.code];
const score = (home, away) => ({ homeTouchdowns: home, awayTouchdowns: away, homeCasualties: 0, awayCasualties: 0 });
const propose = (game, coach, result) => callApi("POST", `/api/games/${game}/propose`, { token: coach.token, body: result });
const answer = (game, coach, verb) => callApi("POST", `/api/games/${game}/${verb}`, { token: coach.token, body: {} });

/** What the pairing holds: its status, who proposed, the proposed touchdowns and the agreed ones. */
async function held(client, game) {
  const { rows: [row] } = await client.query("SELECT * FROM season_pairings WHERE id = $1", [game]);
  return { status: row.result_status, by: row.proposed_by_user_id,
    proposed: [row.proposed_home_touchdowns, row.proposed_away_touchdowns], agreed: [row.home_touchdowns, row.away_touchdowns] };
}

/** Two coaches and a friendly between their teams. */
async function friendly(client) {
  const [home, away] = [await seedCoach(client, "rp-home"), await seedCoach(client, "rp-away")];
  const [homeTeam, awayTeam] = [await seedTeam(client, home.id), await seedTeam(client, away.id, { name: "Wolves" })];
  const { rows: [pairing] } = await client.query(`INSERT INTO season_pairings (match_kind, table_number,
      friendly_home_user_id, friendly_away_user_id, friendly_home_team_id, friendly_away_team_id)
    VALUES ('friendly', 1, $1, $2, $3, $4) RETURNING id`, [home.id, away.id, homeTeam, awayTeam]);
  return { home, away, game: pairing.id };
}

/** Two coaches, their league match in the season's started round, and an administrator. */
async function leagueMatch(client) {
  const [home, away, boss] = [await seedCoach(client, "rp-lion"), await seedCoach(client, "rp-wolf"), await seedCoach(client, "rp-regent", { admin: true })];
  const one = async (sql, values) => (await client.query(sql, values)).rows[0].id;
  const season = await one("INSERT INTO seasons (name, current_round, status) VALUES ('Season 1', 1, 'active') RETURNING id", []);
  const round = await one("INSERT INTO season_rounds (season_id, round_number, status) VALUES ($1, 1, 'started') RETURNING id", [season]);
  const entries = [];
  for (const coach of [home, away]) {
    const team = await seedTeam(client, coach.id, { name: coach.login });
    entries.push(await one("INSERT INTO season_entries (season_id, user_id, saved_team_id) VALUES ($1, $2, $3) RETURNING id", [season, coach.id, team]));
  }
  const game = await one("INSERT INTO season_pairings (round_id, table_number, home_entry_id, away_entry_id) VALUES ($1, 1, $2, $3) RETURNING id", [round, ...entries]);
  return { home, away, boss, game };
}

test("a coach cannot replace their own result while it waits for the opponent, who confirms the one they saw", db, () => withApiDatabase(async ({ client }) => {
  const { home, away, game } = await friendly(client);
  assert.equal((await propose(game, home, score(1, 0))).status, 200);
  assert.deepEqual(verdict(await propose(game, home, score(5, 0))), [409, "RESULT_AWAITS_CONFIRMATION"]);
  assert.deepEqual(await held(client, game), { status: "awaiting_confirmation", by: home.id, proposed: [1, 0], agreed: [null, null] });
  assert.equal((await answer(game, away, "confirm")).status, 200);
  assert.deepEqual((await held(client, game)).agreed, [1, 0]);
}));

test("nor take it back themselves to put another in its place: refusing a result is the opponent's to do", db, () => withApiDatabase(async ({ client }) => {
  const { home, away, game } = await friendly(client);
  assert.equal((await propose(game, home, score(1, 0))).status, 200);
  assert.deepEqual(verdict(await answer(game, home, "reject")), [409, "RESULT_AWAITS_CONFIRMATION"]);
  assert.deepEqual(await held(client, game), { status: "awaiting_confirmation", by: home.id, proposed: [1, 0], agreed: [null, null] });
  assert.deepEqual(verdict(await propose(game, home, score(5, 0))), [409, "RESULT_AWAITS_CONFIRMATION"], "so there is still no way round");
  assert.equal((await answer(game, away, "confirm")).status, 200);
  assert.deepEqual((await held(client, game)).agreed, [1, 0]);
}));

test("two results one coach sends at once are one result and one refusal", db, () => withApiDatabase(async ({ client }) => {
  const { home, game } = await friendly(client);
  const answers = await Promise.all([propose(game, home, score(1, 0)), propose(game, home, score(5, 0))]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
  const kept = answers[0].status === 200 ? [1, 0] : [5, 0];
  assert.deepEqual((await held(client, game)).proposed, kept, "the one that was taken is the one that is stored");
}));

test("the opponent may answer with a result of their own, and then it is the first coach's to answer", db, () => withApiDatabase(async ({ client }) => {
  const { home, away, game } = await friendly(client);
  assert.equal((await propose(game, home, score(1, 0))).status, 200);
  assert.equal((await propose(game, away, score(2, 1))).status, 200);
  assert.deepEqual(verdict(await propose(game, away, score(0, 3))), [409, "RESULT_AWAITS_CONFIRMATION"], "now theirs is the one that waits");
  assert.deepEqual(verdict(await answer(game, away, "confirm")), [409, "PROPOSER_CANNOT_CONFIRM"]);
  assert.equal((await answer(game, home, "confirm")).status, 200);
  assert.deepEqual((await held(client, game)).agreed, [2, 1]);
}));

test("a result the opponent refused may be proposed again", db, () => withApiDatabase(async ({ client }) => {
  const { home, away, game } = await friendly(client);
  assert.equal((await propose(game, home, score(1, 0))).status, 200);
  assert.equal((await answer(game, away, "reject")).status, 200);
  assert.equal((await propose(game, home, score(1, 1))).status, 200);
  assert.deepEqual(await held(client, game), { status: "awaiting_confirmation", by: home.id, proposed: [1, 1], agreed: [null, null] });
}));

test("an administrator's result takes the place of one that waits, the administrator's own too", db, () => withApiDatabase(async ({ client }) => {
  const { home, away, boss, game } = await leagueMatch(client);
  assert.equal((await propose(game, home, score(1, 0))).status, 200);
  assert.deepEqual(verdict(await propose(game, home, score(4, 0))), [409, "RESULT_AWAITS_CONFIRMATION"], "in a league match as in a friendly");
  assert.equal((await propose(game, boss, score(3, 3))).status, 200);
  assert.equal((await propose(game, boss, score(2, 2))).status, 200);
  assert.deepEqual(await held(client, game), { status: "awaiting_confirmation", by: boss.id, proposed: [2, 2], agreed: [null, null] });
  assert.equal((await answer(game, boss, "reject")).status, 200, "and the administrator may refuse it, their own included");
  assert.equal((await held(client, game)).status, "rejected");
  assert.equal((await propose(game, home, score(1, 0))).status, 200);
  assert.equal((await answer(game, boss, "reject")).status, 200, "or a coach's");
  assert.equal((await propose(game, boss, score(2, 2))).status, 200);
  assert.equal((await answer(game, away, "confirm")).status, 200);
  assert.deepEqual((await held(client, game)).agreed, [2, 2]);
}));
