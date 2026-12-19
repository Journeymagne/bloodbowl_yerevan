import assert from "node:assert/strict";
import test from "node:test";
import { HOSTILE, assertCspSafe, document, mount } from "./helpers/ui.mjs";
import { initLocale } from "../src/core/i18n.mjs";
import { bracketMarkup, roundsMarkup, standingsMarkup } from "../src/screens/finals/board.mjs";
import { attendanceMarkup, controlsMarkup, selectedEntries } from "../src/screens/finals/admin.mjs";
import { resultBody, resultDraft, resultMarkup } from "../src/screens/finals/score.mjs";

const entries = Array.from({ length: 11 }, (_, i) => ({
  id: `e${i + 1}`, seed: i + 1, user: { id: `u${i + 1}`, login: `coach${i + 1}` },
  team: { id: `t${i + 1}`, name: `Team ${i + 1}`, logoUrl: `/api/team-logos/${i + 1}` },
}));
const rolls = Array.from({ length: 4 }, () => ({ home: 1, away: 4 }));
const pair = {
  id: "p", slot: "Q1", tableNumber: 1, homeEntryId: "e1", awayEntryId: "e8",
  postMatchStatus: "not_started", preparationStatus: "not_started", resultStatus: "pending",
};
const scored = {
  ...pair, homeTouchdowns: 1, awayTouchdowns: 2, homeCasualties: 3, awayCasualties: 1,
  resultStatus: "confirmed", shootout: { rolls, homeWins: 0, awayWins: 4, winner: "away" },
};
const round = { roundNumber: 1, status: "started", pairings: [scored, { ...pair, id: "bye", slot: null, homeEntryId: "e9", awayEntryId: null, homePoints: 3 }] };
const finals = { entries, rounds: [round], status: "running", swissRounds: 3, currentRound: 1, bronzeTies: [], swiss: [], ranking: [] };
const safeMount = (markup) => {
  const tree = mount(markup);
  assertCspSafe(tree);
  return tree;
};

test("Attendance preserves season order, reseeds after absences and needs eight teams and a settled season", () => {
  const selected = new Set(entries.slice(1).reverse().map(({ id }) => id));
  const eligible = selectedEntries(entries, selected);
  assert.deepEqual(eligible.map(({ seed, id }) => [seed, id]), entries.slice(1).map(({ id }, i) => [i + 1, id]));
  assert.equal(entries[1].seed, 2);
  const data = { candidates: entries, ready: true };
  const visit = { selected, limit: 3 };
  safeMount(attendanceMarkup(data, visit));
  assert.equal(document.querySelectorAll("[data-attend]").length, 11);
  assert.equal(document.querySelector('[data-finals-action="create"]').hasAttribute("disabled"), false);
  for (const [ready, count] of [[false, 10], [true, 7]]) {
    safeMount(attendanceMarkup({ ...data, ready }, { ...visit, selected: new Set(entries.slice(0, count).map((e) => e.id)) }));
    assert.ok(document.querySelector('[data-finals-action="create"]').hasAttribute("disabled"));
  }
});

test("The bracket draws all seven slots in seed order and advances only confirmed winners", () => {
  const order = ["Q1", "Q2", "Q3", "Q4", "S1", "S2", "F"];
  for (const result of [scored, { ...scored, resultStatus: "awaiting_confirmation" }]) {
    safeMount(bracketMarkup({ ...finals, rounds: [{ ...round, pairings: [result] }] }, "Q"));
    assert.deepEqual([...document.querySelectorAll("[data-slot]")].map((n) => n.getAttribute("data-slot")), order);
    for (const [i, [a, b]] of [[1, 8], [4, 5], [2, 7], [3, 6]].entries()) {
      const text = document.querySelector(`[data-slot="Q${i + 1}"]`).textContent;
      assert.ok(text.includes(`Team ${a}`) && text.indexOf(`Team ${a}`) < text.indexOf(`Team ${b}`));
    }
    assert.equal(document.querySelector('[data-slot="S1"]').textContent.includes("Team 8"), result === scored);
    assert.equal(document.querySelector('[data-slot="Q1"]').textContent.includes("0–4"), result === scored);
    assert.ok(document.querySelector("img[data-team-logo]"));
  }
});

test("The round list links the coach's current game and keeps BYEs, post-match and old scores out of editing", () => {
  const current = { ...round, pairings: [pair, round.pairings[1], { ...pair, id: "post", slot: null, homeEntryId: "e11", postMatchStatus: "in_progress" }] };
  safeMount(roundsMarkup({ ...finals, rounds: [current] }, { userId: "u1", admin: true }));
  assert.equal(document.querySelector("a[href]").getAttribute("href"), "#/games/p");
  assert.equal(document.querySelectorAll("[data-edit-score]").length, 1);
  assert.match(document.body.textContent, /\+3/);
  safeMount(roundsMarkup({ ...finals, rounds: [round, { ...current, roundNumber: 2, status: "draft" }] }, { round: 1, admin: true }));
  assert.equal(document.querySelector("[data-edit-score]"), null);
  safeMount(roundsMarkup(finals, { userId: "guest" }));
  assert.equal(document.querySelector("[data-edit-score]"), null);
  assert.equal(document.querySelector("a[href]"), null);
});

test("Both ready coaches can still be assigned a result, while a live match is protected", () => {
  const pairs = ["ready", "in_progress"].map((preparationStatus) => ({ ...pair, id: preparationStatus, preparationStatus }));
  safeMount(roundsMarkup({ ...finals, rounds: [{ ...round, pairings: pairs }] }, { admin: true }));
  assert.ok(document.querySelector('[data-edit-score="ready"]'));
  assert.equal(document.querySelector('[data-edit-score="in_progress"]'), null);
});

test("Force is restricted to the administrator, current unfinished live games and no draft", () => {
  const live = { ...pair, preparationStatus: "in_progress" };
  const current = { ...round, pairings: [live, { ...live, id: "old", postMatchStatus: "completed", resultStatus: "confirmed" },
    { ...live, id: "settled", resultStatus: "confirmed" }, { ...live, id: "bye", awayEntryId: null },
    { ...live, id: "settledPost", resultStatus: "confirmed", postMatchStatus: "in_progress" }] };
  safeMount(roundsMarkup({ ...finals, rounds: [current] }, { admin: true }));
  assert.deepEqual([...document.querySelectorAll("[data-force-score]")].map(node => node.dataset.forceScore), ["p"]);
  safeMount(roundsMarkup({ ...finals, rounds: [current] }, { admin: false }));
  assert.equal(document.querySelector("[data-force-score]"), null);
  const draft = { ...round, roundNumber: 2, status: "draft" };
  safeMount(roundsMarkup({ ...finals, rounds: [current, draft] }, { admin: true, round: 1 }));
  assert.equal(document.querySelector("[data-force-score]"), null);
  safeMount(controlsMarkup({ ...finals, rounds: [current, draft], canDiscard: true }, { limit: 3 }));
  assert.ok(document.querySelector('[data-finals-dialog="rollback"]')?.hasAttribute("disabled"));
});

test("An adjudicated post-match is settled and cannot be forced a second time", () => {
  const closed = { ...scored, preparationStatus: "adjudicated", postMatchStatus: "adjudicated" };
  const draw = { ...finals, rounds: [{ ...round, pairings: [closed] }] };
  safeMount(roundsMarkup(draw, { admin: true }));
  assert.equal(document.querySelectorAll("[data-force-score]").length, 0);
  assert.ok(document.querySelector('[data-edit-score="p"]'));
  safeMount(controlsMarkup(draw, { limit: 3 }));
  assert.doesNotMatch(document.body.textContent, /Waiting for confirmed/);
});

test("Coaches of equally named teams can be distinguished in the shootout and technical result", () => {
  const teams = entries.map(e => ({...e, team: { ...e.team, name: "Orcs" }}));
  const draft = { ...resultDraft(pair), homeTouchdowns: 0, awayTouchdowns: 0 };
  safeMount(resultMarkup(pair, teams, draft));
  assert.match(document.body.textContent, /coach1.*coach8/);
  safeMount(resultMarkup(pair, teams, {...draft, mode: "technical"}));
  assert.match(document.querySelector("[data-technical-winner]").textContent, /coach1.*coach8/);
});

test("Swiss rows retain server order and a dropped team's history, and unsafe names stay text in both locales", () => {
  const row = (i) => ({ ...entries[i], entryId: entries[i].id, rank: 2 - i, points: 4, wins: 1, losses: 1, games: 2,
    touchdowns: 3, conceded: 1, casualties: 1, suffered: 1, byes: 0, droppedFrom: "QF" });
  for (const locale of ["ru", "en"]) {
    initLocale(locale);
    safeMount(standingsMarkup([{ ...row(0), team: { name: HOSTILE }, withdrawn: true }, row(1)]));
    assert.ok(document.body.textContent.indexOf("Grak") < document.body.textContent.indexOf("Team 2"));
    assert.doesNotMatch(document.body.textContent, /finals\./);
    assert.match(document.body.textContent, locale === "ru" ? /четвертьфинал/i : /quarter/i);
  }
});

test("Progression follows the server, constrains the round limit and requires a choice among tied bronze candidates", () => {
  const running = { ...finals, currentRound: 4, swissRounds: 4, rounds: [{ ...round, roundNumber: 4 }] };
  safeMount(controlsMarkup(running, { limit: 4 }));
  assert.equal(document.querySelector("[data-round-limit]").getAttribute("min"), "4");
  assert.equal(document.querySelector('[data-finals-action="generate"]'), null);
  assert.equal(document.querySelector('[data-finals-action="finish"]'), null);
  safeMount(controlsMarkup({ ...running, canFinish: true, bronzeTies: ["e9", "e2"] }, { limit: 4 }));
  const choices = document.querySelector("[data-bronze]").textContent;
  assert.match(choices, /Team 9/);
  assert.doesNotMatch(choices, /Team 3/);
  assert.ok(document.querySelector('[data-finals-action="finish"]').hasAttribute("disabled"));
});

test("Later drafts protect the semifinals and final while allowing Swiss changes only when authorized", () => {
  for (const [roundNumber, slot] of [[2, "S1"], [3, "F"]]) {
    const pairings = [{ ...pair, slot }, round.pairings[1],
      { ...pair, slot: null, id: "swiss", tableNumber: 3, homeEntryId: "e10", awayEntryId: "e11" }];
    const draft = { ...finals, canSwap: true, rounds: [{ roundNumber, status: "draft", pairings }] };
    const visit = { limit: 3, data: { lateCandidates: [entries[4]] } };
    safeMount(controlsMarkup(draft, visit));
    assert.equal(document.querySelector("[data-swap-entry]"), null);
    safeMount(roundsMarkup(draft, { ...visit, admin: true }));
    const available = document.querySelectorAll("[data-swap-team]").map(card => card.dataset.swapTeam);
    assert.deepEqual(available, ["e9", "e10", "e11"]);
    assert.equal(document.querySelectorAll("[data-pair-row]").length, 3);
    safeMount(roundsMarkup(draft, { admin: false }));
    assert.equal(document.querySelector("[data-swap-team]"), null);
    safeMount(roundsMarkup({ ...draft, canSwap: false }, { admin: true }));
    assert.equal(document.querySelector("[data-swap-team]"), null);
    assert.equal(document.querySelector("[data-late]"), null);
    safeMount(controlsMarkup({ ...draft, canSwap: false }, visit));
    assert.equal(document.querySelector('[data-finals-action="swap"]'), null);
    safeMount(controlsMarkup(finals, visit));
    assert.equal(document.querySelector("[data-late]"), null);
  }
});

test("Result correction shows field TDs, preserves the rolls once, and requires a decisive series for Swiss too", () => {
  const draft = resultDraft({ ...scored, slot: null });
  assert.equal(draft.awayTouchdowns, 1);
  assert.deepEqual(resultBody(draft), { pairingId: pair.id, mode: "played", homeTouchdowns: 1, awayTouchdowns: 1,
    homeCasualties: 3, awayCasualties: 1, rolls });
  assert.equal(resultBody({ ...draft, rolls: rolls.slice(1) }), null);
  assert.equal(resultBody({ ...draft, rolls: [{ home: 9, away: 1 }] }), null);
  assert.equal(resultBody({ ...draft, homeTouchdowns: 3 }).rolls, undefined);
  assert.deepEqual(resultBody({ ...draft, mode: "technical", winner: "away", technicalReason: "other" }),
    { pairingId: "p", mode: "technical", winner: "away", technicalReason: "other" });
  safeMount(resultMarkup(scored, entries, draft));
  assert.match(document.body.textContent, /Team 8/);
  assert.doesNotMatch(document.body.textContent, /finals\./);
});
