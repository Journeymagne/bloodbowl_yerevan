import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { freezeRoster, snapshotSeason } from "../server/season/archive.mjs";
import { defaults, prizeFor } from "../server/season/closing.mjs";
import { initLocale, setDictionaries } from "../src/core/i18n.mjs";
import { archiveMarkup } from "../src/screens/seasons/archive.mjs";

const row = { position: "Lineman", cost: "50K", ma: "6", st: "3", ag: "3+", pa: "4+", ar: "9+", skills: ["Block"] };
const data = { teams: [{ slug: "humans", title: "Humans", team: { roster: [row] } }] };
const season = { id: "past", name: "Cup <23>", created_at: "2026-01-01" };
const entries = ["a", "b", "c", "x"].map((id, index) => ({
  id, user_login: "Coach " + id, user_id: "u" + id, saved_team_id: "t" + id, team_name: "Team " + id,
  team_has_logo: true, base_team_slug: "humans", user_telegram: "private", withdrawn_at: index === 3 ? "2026-03-01" : null,
}));
const player = { id: "7", rowIndex: 0, number: "8", name: "<Lineman>", spp: { touchdowns: 4 } };
const roster = { treasury: 200, coachesSafe: 70, players: [player] };
const pairing = {
  id: "reg", round_number: 1, round_status: "completed", table_number: 1, match_kind: "league",
  home_entry_id: "a", away_entry_id: "b", result_status: "confirmed", result_type: "played",
  home_touchdowns: 1, away_touchdowns: 1, home_casualties: 0, away_casualties: 0, home_points: 1, away_points: 1,
};
const shootout = { homeWins: 4, awayWins: 0, rolls: Array.from({ length: 4 }, () => ({ home: 6, away: 1 })) };
const technical = { ...pairing, id: "tech", result_type: "technical", home_touchdowns: 2, away_touchdowns: 0,
  home_points: 2, away_points: 0, round_number: 2 };
const finals = { ...pairing, match_kind: "finals", id: "cup", home_touchdowns: 2, home_points: 3, away_points: 0,
  finals_slot: "F", shootout };
const bye = { ...finals, id: "bye", shootout: null, finals_slot: null, home_entry_id: "c", away_entry_id: null,
  finals_bye_mvps: ["7", "7"], home_touchdowns: 1, away_touchdowns: 0 };
const snapshots = ["home", "away"].map(side => ({
  side, pairing_id: "reg", players: [player], purchases: [{ title: "Bribe", quantity: 1, cost: 100, body: "private" }],
  before: [player], after: [{ ...player, spp: { touchdowns: 5 } }], games: 4, injuries: {},
}));
const db = {
  async query(sql) {
    const fixtures = [
      ["FROM season_entries se", entries],
      ["FROM season_pairings\n     JOIN season_rounds", [pairing, technical]],
      ["FROM finals WHERE", [{ id: "f", bronze_entry_id: "c", name: "Finals" }]],
      ["FROM finals_entries", entries.slice(0, 3).map((snapshot, i) => ({
        snapshot, entry_id: snapshot.id, seed: i === 2 ? 9 : i + 1, lot: i + 1,
      }))],
      ["FROM finals_rounds", [{ id: "r", status: "completed" }]],
      ["FROM season_pairings p JOIN finals_rounds", [finals, bye]],
      ["FROM match_roster_snapshots", snapshots],
      ["FROM match_events e", [{ id: "e", saved_team_id: "ta", pairing_id: "reg", player_id: "7", counter: "touchdowns",
        delta: 1, settled_at: "2026-02-01", created_by: "private" }]],
      ["FROM team_fallen_players", [{ saved_team_id: "tb", player, died_at: "2026-02-10", cause: "<cause>" }]],
      ["FROM saved_teams WHERE", [{ id: "tc", players: [player] }]],
    ];
    const fixture = fixtures.find(([part]) => sql.replaceAll("\r", "").includes(part));
    assert.ok(fixture, sql);
    return { rows: fixture[1] };
  },
};

test("archive uses confirmed fixtures, keeps withdrawn entries and computes prize records separately from standings", async () => {
  const snap = await snapshotSeason(db, season, data);
  assert.deepEqual(snap.podium, ["ta", "tb", "tc"]);
  assert.equal(snap.finals.swiss[0].team.id, "tc");
  assert.equal(snap.standings.find(r => r.team.id === "tx").withdrawn, true);
  assert.deepEqual(snap.stats.ta, { played: 1, wins: 0, draws: 1 });
  assert.equal(snap.standings.find(r => r.team.id === "ta").wins, 1);
  assert.equal(snap.matches[2].shootout.homeWins, 4);
  const all = await snapshotSeason(db, season, data, { includeFinals: true, includeTechnical: true });
  assert.deepEqual(all.stats.ta, { played: 3, wins: 2, draws: 1 });
  assert.equal(all.stats.tc.played, 0);
  assert.deepEqual(snap.players, all.players);
});

test("Finals and technical results affect per-match prizes independently and never change medal payouts", async () => {
  for (const includeFinals of [false, true]) {
    for (const includeTechnical of [false, true]) {
      const settings = { ...defaults, includeFinals, includeTechnical };
      const snapshot = await snapshotSeason(db, season, data, settings);
      assert.equal(prizeFor(snapshot, "ta", settings), 100);
      assert.equal(prizeFor(snapshot, "tb", settings), 60);
      // Price the same match records outside the podium. Both teams have one regular draw.
      const ordinary = { ...snapshot, podium: [] };
      const additional = Number(includeFinals) + Number(includeTechnical);
      assert.equal(prizeFor(ordinary, "ta", settings), 20 + 30 * additional);
      assert.equal(prizeFor(ordinary, "tb", settings), 20 + 10 * additional);
    }
  }
});

test("archive uses season deltas, keeps tied leaders, awards both bye MVPs without a game and excludes private data", async () => {
  const snap = await snapshotSeason(db, season, data);
  assert.deepEqual(snap.awards.filter(a => a.category === "touchdowns").map(a => a.value), [1, 1]);
  assert.equal(snap.players.find(p => p.teamId === "ta").spp, 3);
  const winner = snap.players.find(p => p.teamId === "tc");
  assert.equal(winner.mvps, 2);
  assert.equal(winner.spp, 10);
  assert.equal(winner.games, 0);
  assert.equal(snap.matches[0].home.purchases[0].title, "Bribe");
  assert.equal(snap.matches[0].home.events[0].counter, "touchdowns");
  assert.equal(snap.fallen[0].position, "Lineman");
  assert.doesNotMatch(JSON.stringify(snap), /private|telegram|treasury|coachesSafe|logoUrl|isAdmin/);
});

test("a retained journeyman carries his first match under his new id, with the prayer bonus and MVP only once", async () => {
  const joined = {
    ...snapshots[0], result: { mode: "played" }, players: [
      { ...player, id: "journeyman-1", temporary: true, kind: "journeyman" },
      { ...player, id: "journeyman-2", temporary: true, kind: "journeyman" },
    ],
    statistics: { "journeyman-1": { completions: 2 }, "journeyman-2": { completions: 3 } },
    mvps: ["journeyman-1"], prayers: [{ roll: 10 }],
    operations: [{ type: "keep", playerId: "journeyman-1", id: "first-hire" }],
  };
  const client = {
    query: sql => sql.includes("FROM match_roster_snapshots") ? { rows: [joined] } : db.query(sql),
  };
  const snap = await snapshotSeason(client, season, data);
  const recorded = snap.players.filter(p => p.teamId === "ta");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].playerId, "first-hire");
  assert.equal(recorded[0].spp, 9);
  assert.equal(recorded[0].mvps, 1);
  assert.equal(snap.matches[0].home.players.length, 2);
});

test("team versions keep value, current skills and SPP even if the source roster and reference later change", () => {
  const source = structuredClone(roster), reference = structuredClone(data);
  const frozen = freezeRoster(source, "humans", reference);
  source.players[0].spp.touchdowns++;
  reference.teams[0].team.roster[0].skills.push("Dodge");
  assert.equal(frozen.archiveTV, 50);
  assert.equal(frozen.players[0].spp.touchdowns, 4);
  assert.equal(frozen.players[0].archive.spp, 12);
  assert.deepEqual(frozen.players[0].archive.skills, ["Block"]);
  assert.equal(freezeRoster(null, "humans", data), null);
});

test("all archive views render read-only localized markup, using escaped frozen records and archive links", async t => {
  const doc = globalThis.document;
  globalThis.document = { documentElement: {} };
  t.after(() => { globalThis.document = doc; });
  setDictionaries(Object.fromEntries(["ru", "en"].map(locale => [locale,
    JSON.parse(readFileSync(new URL(`../src/i18n/${locale}.json`, import.meta.url), "utf8"))])));
  const snapshot = await snapshotSeason(db, season, data);
  const before = freezeRoster(roster, "humans", data);
  const teams = entries.map(e => ({ teamId: e.saved_team_id, name: e.team_name, userId: e.user_id,
    status: "done", login: e.user_login, prize: 20, start: before, end: before, before, after: { ...before, archiveTV: 60 } }));
  const book = JSON.parse(JSON.stringify({ ...season, snapshot, teams, awards: [{ title: "<VIP>", teamId: "ta", playerId: "7" }],
    settings: { base: 600, cap: 900, safe: 300, fee: 20, gold: 100, silver: 60, bronze: 30, played: 10, win: 20, draw: 10 } }));
  for (const locale of ["en", "ru"]) {
    initLocale(locale);
    const pages = ["standings", "matches", "awards", "teams", "players", "rules", "finals", "team-ta", "team-ta-start",
      "team-ta-compare", "match-reg", "match-cup", "match-bye", "match-tech", "player-1"];
    const html = pages.map(page => archiveMarkup(book, page)).join("");
    assert.match(html, locale === "ru" ? /Архив сезона/ : /Season archive/);
    assert.equal(html.match(/arx\.|undefined|NaN|\{\w+\}|<Lineman>|<VIP>|<cause>|<button|<input|#\/games/g),null);
    assert.match(html, /&lt;VIP&gt;/);
    assert.match(html, /#\/seasons\/past\/archive\/match-cup/);
    assert.match(html, /#\/seasons\/past\/career\/ta/);
    assert.match(html, /50k/);
    assert.match(html, /60k/);
    assert.match(html, /Bribe/);
    assert.match(html, /6–1 · 6–1/);
  }
});
