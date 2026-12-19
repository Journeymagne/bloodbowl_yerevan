import test from "node:test";
import assert from "node:assert/strict";
import { drawRound } from "../server/finals/draw.mjs";

function field(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1, seed: i + 1, lot: i + 1, user_login: "coach" + i, team_name: "Team " + i,
  }));
}

function complete(round, {home, away, slot}) {
  return {
    round_number: round, round_status: "completed", match_kind: "finals", result_status: "confirmed",
    home_entry_id: home, away_entry_id: away, finals_slot: slot, home_points: away ? 4 : 3,
    away_points: away ? 0 : null, home_touchdowns: away ? 1 : 0, away_touchdowns: away ? 0 : null,
    home_casualties: 0, away_casualties: away ? 0 : null,
  };
}

test("Choosing another team for its first bye can prevent a second meeting after withdrawals", () => {
  const entries = field(8), matches = [];
  for (const round of [1, 2]) {
    const draw = drawRound(round, entries, matches);
    for (const pair of draw.fixtures) matches.push(complete(round, pair));
  }
  for (const entry of entries) if ([3, 6, 7].includes(entry.id)) entry.withdrawn_at = "today";
  const { fixtures, rematches } = drawRound(3, entries, matches);
  assert.equal(rematches, 0);
  assert.deepEqual(fixtures, [
    { slot: "F", home: 1, away: 2 },
    { home: 4, away: 8 },
    { home: 5, away: null },
  ]);
});

test("In a long Swiss draw each team receives its second bye before anyone gets a third", () => {
  const entries = field(9), matches = [], counts = new Map();
  for (let round = 1; round <= 24; round++) {
    const draw = drawRound(round, entries, matches);
    const bye = draw.fixtures.find(p => !p.away);
    assert.ok(bye);
    const players = draw.fixtures.filter(p => !p.slot).flatMap(p => [p.home, p.away]).filter(Boolean);
    const minimum = Math.min(...players.map(id => counts.get(id) ?? 0));
    assert.equal(counts.get(bye.home) ?? 0, minimum, `round ${round}`);
    counts.set(bye.home, minimum + 1);
    for (const pair of draw.fixtures) matches.push(complete(round, pair));
  }
});
