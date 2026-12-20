import assert from "node:assert/strict";
import test from "node:test";
import { HOSTILE, assertCspSafe, document } from "./helpers/ui.mjs";
import { initLocale } from "../src/core/i18n.mjs";
import { el, fireEvent } from "./helpers/fake-dom.mjs";
import { installFakeApi } from "./helpers/fake-api.mjs";
import { state } from "../src/core/state.mjs";
import { releaseCurrentScreen } from "../src/core/screen-lifecycle.mjs";

const api = installFakeApi();
const root = el(document, "section", { id: "app-view" });
document.body.appendChild(root);
globalThis.location = { hash: "#/finals" };
const { renderFinals } = await import("../src/screens/finals/index.mjs");
const settle = () => new Promise((resolve) => setImmediate(resolve));
const click = (selector) => fireEvent(root.querySelector(selector), "click");
const candidates = Array.from({ length: 9 }, (_, i) => ({ id: `e${i}`, seed: i + 1,
  user: { id: `u${i}`, login: `login${i}` }, team: { id: `t${i}`, name: `Team ${i}` } }));
const data = { season: { id: "s", name: "League" }, ready: true, candidates, archive: [{ id: "old", name: "Past" }], finals: null };
const pair = { id: "p1", tableNumber: 1, slot: "Q1", homeEntryId: "e0", awayEntryId: "e7",
  preparationStatus: "not_started", postMatchStatus: "not_started", resultStatus: "pending" };
const finals = { id: "f", name: "Cup", status: "running", swissRounds: 3, currentRound: 1, revision: 7, entries: candidates,
  rounds: [{ roundNumber: 1, status: "started", pairings: [pair] }], swiss: [], ranking: [], bronzeTies: [] };
const live = { ...data, finals };
function fill(selector, value, event = "change") {
  const field = root.querySelector(selector);
  assert.ok(field, selector);
  field.value = value;
  fireEvent(field, event);
}

async function manage(context, bundle, id = "") {
  state.auth.currentUser = { id: "admin", isAdmin: true };
  const original = globalThis.confirm;
  context.after(() => { globalThis.confirm = original; });
  globalThis.confirm = () => true;
  api.reply("GET /api/finals" + (id ? "/" + id : "") + "?admin=1", 200, bundle);
  api.reply("GET /api/games", 200, { games: [] });
  await renderFinals(id, true);
}
test.afterEach(() => { releaseCurrentScreen(); api.assertAnswered(); api.reset(); });

test("The admin route refuses a guest without reading. A read landing after leaving cannot redraw the page", async () => {
  state.auth.currentUser = null;
  await renderFinals("", true);
  assert.equal(api.calls.length, 0);
  const gate = api.hold("GET /api/finals/old");
  const visit = renderFinals("old");
  releaseCurrentScreen();
  gate.release({ status: 200, body: live });
  await visit;
  assert.equal(root.querySelector("[data-slot]"), null);
});

test("The coach can open a match, change stages and access the archive. The public view omits administration controls", async () => {
  state.auth.currentUser = { id: "u0" };
  api.reply("GET /api/finals", 200, live);
  await renderFinals();
  assertCspSafe(root);
  assert.ok(root.querySelector('a[href="#/games/p1"]'));
  assert.equal(root.querySelector("[data-finals-action]"), null);
  click('[data-seg-value="S"]');
  assert.ok(root.querySelector('[data-stage="S"]').hasAttribute("data-visible"));
  const archive = root.querySelector("[data-archive]");
  archive.value = "old";
  fireEvent(archive, "change");
  assert.equal(location.hash, "#/finals/old");
});

test("The administrator creates a draft in seed order and starts it once with the revision from the server", async () => {
  state.auth.currentUser = { id: "admin", isAdmin: true };
  api.reply("GET /api/finals?admin=1", 200, data);
  api.reply("GET /api/games", 200, {games: [pair]});
  api.reply("POST /api/finals", 200, { ...data, finals: { ...finals, status: "draft", canDiscard: true, currentRound: 0,
    rounds: [{ ...finals.rounds[0], status: "draft" }] } });
  await renderFinals("", true);
  click("[data-check-all]");
  click('[data-finals-action="create"]');
  await settle();
  assert.deepEqual(api.calls.at(-1).body, { entryIds: candidates.map((e) => e.id), swissRounds: 3 });
  assert.ok(root.querySelector('[data-finals-action="discard"]'));
  assert.equal(root.querySelector("[data-edit-score]"), null);
  const gate = api.hold("POST /api/finals/f/start");
  click('[data-finals-action="start"]');
  click('[data-finals-action="start"]');
  assert.deepEqual(api.calls.at(-1).body, { revision: 7 });
  assert.equal(api.calls.length, 3);
  gate.release({ status: 200, body: live });
  await settle();
  assert.equal(api.calls.at(-1).key, "GET /api/games");
  assert.equal(state.games.items[0].id, pair.id);
  assert.ok(root.querySelector("[data-edit-score]"));
});

test("The score sheet requires a shootout on a tie and sends each pair in order with the field score", async () => {
  state.auth.currentUser = { id: "admin", isAdmin: true };
  api.reply("GET /api/finals/f?admin=1", 200, live);
  api.reply("GET /api/games", 200, { games: [] });
  api.reply("POST /api/finals/f/result", 200, live);
  await renderFinals("f", true);
  click("[data-edit-score]");
  for (const field of ["homeTouchdowns", "awayTouchdowns"]) {
    const input = root.querySelector(`[data-score-field="${field}"]`);
    input.value = "1";
    fireEvent(input, "input");
  }
  const rolls = [];
  for (let i = 0; i < 4; i++) {
    assert.ok(root.querySelector('[data-finals-action="result"]').hasAttribute("disabled"));
    assert.equal(root.querySelectorAll('[data-auto-roll="6"]').length, 2);
    for (const [side, dice] of [["home", 4], ["away", 2]]) {
      const select = root.querySelector(`[data-face="${side}"]`);
      select.value = String(dice);
      fireEvent(select, "change");
    }
    rolls.push({ home: 4, away: 2 });
  }
  assert.equal(root.querySelector("[data-auto-roll]"), null);
  click('[data-finals-action="result"]');
  await settle();
  assert.equal(api.calls.at(-1).key, "GET /api/games");
  assert.deepEqual(api.calls[1].body, { revision: 7, pairingId: "p1", mode: "played", rolls,
    homeTouchdowns: 1, awayTouchdowns: 1, homeCasualties: 0, awayCasualties: 0 });
  assert.equal(root.querySelector("dialog"), null);
});

test("An admin's public view hides draft pairings, marks the coach and opens the tapped match in its own round", async () => {
  state.auth.currentUser = { id: "u0", isAdmin: true };
  const second = { roundNumber: 2, status: "started", pairings: [{ ...pair, slot: "S1", id: "p2" }] };
  const draft = { roundNumber: 3, status: "draft", pairings: [{ ...pair, slot: "F", id: "p3" }] };
  const first = { ...finals.rounds[0], status: "completed" };
  api.reply("GET /api/finals", 200, { ...live, finals: { ...finals, rounds: [first, second, draft] } });
  await renderFinals();
  assert.ok(root.querySelector('[data-slot="Q1"]').hasAttribute("data-my-path"));
  assert.equal(root.querySelector('[data-show-pair="p3"]'), null);
  assert.ok(root.querySelector('[data-pair-row="p2"]'));
  click('[data-show-pair="p1"]');
  assert.equal(document.activeElement.getAttribute("data-pair-row"), "p1");
  assert.equal(root.querySelector("[data-edit-score]"), null);
  assert.equal(root.querySelector('[data-finals-action="start"]'), null);
});

test("A lost admin session clears the controls even if the server returns the public payload", async () => {
  state.auth.currentUser = { id: "admin", isAdmin: true };
  api.reply("GET /api/finals?admin=1", 200, data);
  await renderFinals("", true);
  assert.ok(root.querySelector("[data-attend]"));
  api.reply("GET /api/finals?admin=1", 200, { finals: null, season: data.season, archive: [] });
  click("[data-finals-reload]");
  await settle();
  assert.equal(root.querySelector("[data-attend]"), null);
  assert.ok(root.querySelector('[role="alert"]').textContent);
});

test("The commissioner must pick one of the tied Swiss leaders to publish the podium", async () => {
  state.auth.currentUser = { id: "admin", isAdmin: true };
  const last = { ...finals, currentRound: 3, bronzeTies: ["e4", "e7"], canFinish: true };
  api.reply("GET /api/finals?admin=1", 200, { ...live, finals: last });
  api.reply("POST /api/finals/f/finish", 200, { ...live, finals: { ...last, status: "completed", bronzeTies: [] } });
  await renderFinals("", true);
  const finish = '[data-finals-action="finish"]';
  assert.ok(root.querySelector(finish).hasAttribute("disabled"));
  const select = root.querySelector("[data-bronze]");
  select.value = "e7";
  fireEvent(select, "change");
  assert.equal(root.querySelector(finish).hasAttribute("disabled"), false);
  const original = globalThis.confirm;
  try {
    globalThis.confirm = () => true;
    click(finish);
    await settle();
    assert.deepEqual(api.calls.at(-1).body, { revision: 7, bronzeEntryId: "e7" });
  } finally {
    globalThis.confirm = original;
  }
});

test("A technical result needs a winner and a reason, and an outdated write is re-read without a replay", async () => {
  state.auth.currentUser = { id: "admin", isAdmin: true };
  api.reply("GET /api/finals?admin=1", 200, live);
  api.reply("GET /api/games", 200, {games: []});
  api.reply("POST /api/finals/f/result", 409, { error: { code: "FINALS_CHANGED" } });
  await renderFinals("", true);
  click("[data-edit-score]");
  click('[data-seg-value="technical"]');
  for (const [selector, value] of [["[data-technical-winner]", "away"], ["[data-technical-reason]", "no_team"]]) {
    assert.ok(root.querySelector('[data-finals-action="result"]').hasAttribute("disabled"));
    const field = root.querySelector(selector);
    field.value = value;
    fireEvent(field, "change");
  }
  click('[data-finals-action="result"]');
  await settle();
  assert.equal(api.calls.length, 4);
  assert.deepEqual(api.calls[1].body, { revision: 7, pairingId: "p1", mode: "technical", winner: "away", technicalReason: "no_team" });
  assert.equal(api.calls.at(-1).key, "GET /api/finals?admin=1");
  assert.equal(root.querySelector("dialog"), null);
  assert.ok(root.querySelector('[role="alert"]').textContent);
});

test("A completed tournament has the server's podium and no admin writes", async () => {
  state.auth.currentUser = { id: "admin", isAdmin: true };
  const ranking = [candidates[3], candidates[6], candidates[0]].map((team, i) => ({ ...team, rank: i + 1, entryId: team.id,
    points: i + 1, games: 2, wins: 1, losses: 1, touchdowns: 1, casualties: 1 }));
  api.reply("GET /api/finals/old?admin=1", 200, { ...live, finals: { ...finals, status: "completed", ranking, swiss: [ranking[2]],
    rounds: [{ ...finals.rounds[0], status: "completed" }] } });
  await renderFinals("old", true);
  assertCspSafe(root);
  const places = root.querySelector(".g-finals__podium").textContent;
  assert.match(places, /Team 3.*Team 6.*Team 0/);
  assert.equal(root.querySelector("[data-finals-action]"), null);
  assert.equal(root.querySelector("[data-edit-score]"), null);
  assert.doesNotMatch(root.textContent, /undefined|finals\.|NaN/);
});

test("Draft swaps stay within the same draw, change tables and include the team with a BYE", async (context) => {
  const pairings = [pair,
    { ...pair, id: "q2", tableNumber: 2, slot: "Q2", homeEntryId: "e3", awayEntryId: "e4" },
    { ...pair, id: "swiss", tableNumber: 5, slot: null, homeEntryId: "e8", awayEntryId: "e9" },
    { ...pair, id: "bye", tableNumber: 6, slot: null, homeEntryId: "e10", awayEntryId: null }];
  const entries = [...candidates, ...[9, 10].map(i => ({ id: "e" + i, seed: i + 1,
    team: { name: "Team " + i }, user: { login: "login" + i } }))];
  const draft = { ...finals, entries, status: "draft", currentRound: 0, canSwap: true, canDiscard: true,
    rounds: [{ roundNumber: 1, status: "draft", pairings }] };
  await manage(context, { ...live, finals: draft });
  api.reply("POST /api/finals/f/swap", 200, { ...live, finals: { ...draft, revision: 8 } });
  const card = (id) => `[data-swap-team="${id}"]`;
  const choices = () => [...root.querySelectorAll("[data-swap-target]")].map(item => item.dataset.swapTeam).sort();
  assert.equal(root.querySelectorAll("[data-swap-team]").length, 7);
  assert.equal(root.querySelectorAll("[data-pair-row]").length, 4);
  assert.match(root.querySelector('[data-pair-row="bye"]').textContent, /BYE/);
  assertCspSafe(root);
  click(card("e0"));
  assert.deepEqual(choices(), ["e3", "e4"]);
  assert.equal(root.querySelector(card("e0")).getAttribute("aria-pressed"), "true");
  click(card("e7"));
  assert.equal(api.calls.length, 1);
  fireEvent(root.querySelector(card("e7")), "keydown", { key: "Escape" });
  assert.deepEqual(choices(), []);
  click(card("e0"));
  click(card("e8"));
  assert.deepEqual(choices(), ["e10"]);
  click(card("e8"));
  assert.deepEqual(choices(), []);
  click(card("e8"));
  click(card("e10"));
  await settle();
  assert.deepEqual(api.calls[1].body, { revision: 7, entryId: "e8", otherEntryId: "e10" });
  assert.equal(api.calls.at(-1).key, "GET /api/games");
  assert.deepEqual(choices(), []);
  assert.ok(root.querySelector("[data-undo-swap]"));
  api.reply("POST /api/finals/f/swap", 200, { ...live, finals: { ...draft, revision: 9 } });
  click("[data-undo-swap]");
  await settle();
  assert.deepEqual(api.calls.filter(c => c.key.endsWith("/swap")).at(-1).body,
    { revision: 8, entryId: "e8", otherEntryId: "e10" });
  assert.equal(root.querySelector("[data-undo-swap]"), null);
});

test("Swiss opponents can be split, changed and paired again in the draft, even with only one Swiss table", async context => {
  const swiss = { ...pair, id: "s1", slot: null, tableNumber: 5, homeEntryId: "e8", awayEntryId: "e1" };
  const proxy = { ...swiss, awayEntryId: null, proxy: true };
  const bye = { ...swiss, id: "s2", tableNumber: 6, homeEntryId: "e1", awayEntryId: null };
  const draft = (revision, ...tables) => ({ ...live, finals: { ...finals, revision, canSwap: true,
    rounds: [{ roundNumber: 1, status: "draft", pairings: [pair, ...tables] }] } });
  const save = '[data-finals-action="opponent"]';
  const submit = async (response, payload) => {
    api.reply("POST /api/finals/f/opponent", 200, response);
    assert.equal(root.querySelector(save).hasAttribute("disabled"), false);
    click(save);
    await settle();
    assert.deepEqual(api.calls.filter(c => c.key.endsWith("/opponent")).at(-1).body, payload);
    assert.equal(root.querySelector("dialog"), null);
  };
  await manage(context, draft(7, swiss));
  assert.equal(root.querySelector("[data-swap-team]"), null);
  assert.equal(root.querySelector('[data-edit-opponent="p1"]'), null);
  click('[data-edit-opponent="s1"]');
  assert.match(root.querySelector("dialog").textContent, /new table.*Team 8.*Team 1.*1–0.*2 MVP/);
  fill("[data-opponent]", "proxy");
  assert.ok(root.querySelector(save).hasAttribute("disabled"));
  fill("[data-other-opponent]", "bye");
  await submit(draft(8, proxy, bye), { revision: 7, pairingId: "s1", entryId: "e8", mode: "proxy", otherMode: "bye" });
  assert.match(root.querySelector('[data-swap-team="e8"]').getAttribute("aria-label"), /Proxy/);
  assert.match(root.querySelector('[data-swap-team="e1"]').getAttribute("aria-label"), /BYE/);
  click('[data-swap-team="e8"]');
  assert.ok(root.querySelector('[data-swap-team="e1"]').hasAttribute("data-swap-target"));
  click('[data-edit-opponent="s2"]');
  assert.ok(root.querySelector(save).hasAttribute("disabled"));
  assert.equal(root.querySelector("[data-other-opponent]"), null);
  fill("[data-opponent]", "proxy");
  await submit(draft(9, proxy, { ...bye, proxy: true }), { revision: 8, pairingId: "s2", entryId: "e1", mode: "proxy" });
  click('[data-edit-opponent="s1"]');
  assert.match(root.querySelector("[data-opponent]").textContent, /Table 6.*Team 1/);
  assert.doesNotMatch(root.querySelector("[data-opponent]").textContent, /Team [078]/);
  fill("[data-opponent]", "pair:s2");
  await submit(draft(10, swiss), { revision: 9, pairingId: "s1", entryId: "e8", mode: "pair", otherPairingId: "s2" });
  assert.equal(root.querySelectorAll("[data-edit-opponent]").length, 1);
});

test("A coach opens their proxy match or roster from a new BYE. Earlier BYEs have no award", async () => {
  const proxy = { ...pair, slot: null, awayEntryId: null, proxy: true };
  const bye = { ...proxy, proxy: false, homePoints: 3, resultStatus: "confirmed" };
  const award = { ...bye, byeAwarded: true, homeTouchdowns: 1, awayTouchdowns: 0 };
  state.auth.currentUser = { id: "u0" };
  for (const match of [proxy, bye, award]) {
    api.reply("GET /api/finals", 200, { ...live, finals: { ...finals, rounds: [{ ...finals.rounds[0], pairings: [match] }] } });
    await renderFinals();
    assertCspSafe(root);
    assert.equal(root.querySelector("[data-edit-opponent]"), null);
    assert.equal(root.querySelectorAll('a[href="#/games/p1"]').length, match.proxy ? 2 : 0);
    assert.equal(root.querySelectorAll('a[href="#/t/t0/roster"]').length, match.byeAwarded ? 1 : 0);
    const row = root.querySelector("[data-pair-row]").textContent;
    assert.match(row, match.proxy ? /Proxy/ : /BYE/);
    if (match.byeAwarded) assert.match(row, /1–0.*2 MVP/);
    else assert.doesNotMatch(row, /MVP/);
    releaseCurrentScreen();
  }
});

test("An unfinished proxy game counts as pending and supports the result and force sheets", async context => {
  const proxy = { ...pair, slot: null, awayEntryId: null, proxy: true };
  const started = { ...proxy, id: "live", tableNumber: 2, homeEntryId: "e8", preparationStatus: "in_progress" };
  const running = { ...live, finals: { ...finals, rounds: [{ ...finals.rounds[0], pairings: [proxy, started] }] } };
  await manage(context, running);
  assert.match(root.textContent, /Waiting for confirmed results · 2/);
  click('[data-edit-score="p1"]');
  assert.match(root.querySelector("dialog").textContent, /Team 0.*Proxy/);
  click("[data-sheet-close]");
  click('[data-force-score="live"]');
  assert.match(root.querySelector("dialog").textContent, /Team 8.*Proxy/);
  fill("#finals-reason", "timeout", "input");
  fill('[data-score-field="homeTouchdowns"]', "0", "input");
  fill('[data-score-field="awayTouchdowns"]', "2", "input");
  api.reply("POST /api/finals/f/force", 200, running);
  globalThis.confirm = message => /Proxy/.test(message);
  click('[data-finals-action="force"]');
  await settle();
  assert.deepEqual(api.calls[1].body, { revision: 7, reason: "timeout", pairingId: "live", mode: "played",
    homeTouchdowns: 0, awayTouchdowns: 2, homeCasualties: 0, awayCasualties: 0 });
});

test("Swaps wait for the server and drop the selection if another admin has started the round", async context => {
  const pairings = [pair, { ...pair, id: "q2", tableNumber: 2, slot: "Q2", homeEntryId: "e3", awayEntryId: "e4" }];
  const draft = { ...finals, status: "draft", currentRound: 0, canSwap: true, canDiscard: true,
    rounds: [{ roundNumber: 1, status: "draft", pairings }] };
  await manage(context, { ...live, finals: draft });
  const gate = api.hold("POST /api/finals/f/swap");
  api.reply("GET /api/finals?admin=1", 200, live);
  click('[data-swap-team="e0"]');
  click('[data-swap-team="e4"]');
  assert.ok(root.querySelector("[data-swap-team]").hasAttribute("disabled"));
  click('[data-swap-team="e3"]');
  assert.equal(api.calls.filter(c => c.key.endsWith("/swap")).length, 1);
  gate.release({ status: 409, body: { error: { code: "FINALS_CHANGED" } } });
  await settle();
  assert.equal(root.querySelector("[data-swap-team]"), null);
  assert.equal(root.querySelector("[data-undo-swap]"), null);
  assert.ok(root.querySelector("[data-edit-score]"));
});

test("Late and returning teams come from separate lists and use the latest revision after confirmation", async (context) => {
  const entries = candidates.slice(0, 8).map(item => item.id === "e1" ? { ...item, withdrawnAt: "2026-01-01" } : item);
  const running = { ...finals, entries, canEnroll: true };
  await manage(context, { ...live, lateCandidates: [candidates[8]], finals: running });
  api.reply("POST /api/finals/f/late", 200, { ...live, lateCandidates: [], finals: { ...running, revision: 8 } });
  api.reply("POST /api/finals/f/restore", 200, live);
  assert.match(root.querySelector("[data-late]")?.textContent ?? "", /Team 8/);
  assert.doesNotMatch(root.querySelector("[data-late]").textContent, /Team 1/);
  assert.match(root.querySelector("[data-restore]").textContent, /Team 1/);
  assert.doesNotMatch(root.querySelector("[data-restore]").textContent, /Team 0|Team 8/);
  fill("[data-late]", "e8");
  globalThis.confirm = () => false;
  click('[data-finals-action="late"]');
  await settle();
  assert.equal(api.calls.length, 1);
  globalThis.confirm = () => true;
  click('[data-finals-action="late"]');
  await settle();
  assert.deepEqual(api.calls[1].body, { revision: 7, entryId: "e8" });
  assert.equal(root.querySelector("[data-late]"), null);
  fill("[data-restore]", "e1");
  click('[data-finals-action="restore"]');
  await settle();
  assert.deepEqual(api.calls.filter(c => c.key.startsWith("POST")).at(-1).body, { revision: 8, entryId: "e1" });
  assert.equal(root.querySelector("[data-restore]"), null);
});

test("Rollback warns about the whole round, requires a trimmed reason and preserves it on refusal", async (context) => {
  await manage(context, { ...live, finals: { ...finals, canRollback: true } });
  assert.ok(root.querySelector('[data-finals-dialog="rollback"]'));
  click('[data-finals-dialog="rollback"]');
  const rollback = '[data-finals-action="rollback"]';
  assert.match(root.querySelector("dialog").textContent, /TD.*SPP.*treasury/i);
  assert.ok(root.querySelector(rollback).hasAttribute("disabled"));
  for (const reason of ["   ", "x".repeat(501)]) {
    fill("#finals-reason", reason, "input");
    assert.ok(root.querySelector(rollback).hasAttribute("disabled"));
  }
  fill("#finals-reason", "  wrong teams  ", "input");
  globalThis.confirm = () => false;
  click(rollback);
  await settle();
  assert.equal(api.calls.length, 1);
  globalThis.confirm = () => true;
  api.reply("POST /api/finals/f/rollback", 409, { error: { code: "FINALS_TEAM_CHANGED" } });
  click(rollback);
  await settle();
  assert.deepEqual(api.calls[1].body, { revision: 7, reason: "wrong teams" });
  assert.match(root.querySelector('dialog [role="alert"]').textContent, /team/i);
  api.reply("POST /api/finals/f/rollback", 200, { ...live, finals: { ...finals, status: "draft", currentRound: 0,
    rounds: [{ ...finals.rounds[0], status: "draft" }], canDiscard: true, revision: 8 } });
  click(rollback);
  await settle();
  assert.deepEqual(api.calls[2].body, { revision: 7, reason: "wrong teams" });
  assert.equal(api.calls.at(-1).key, "GET /api/games");
  assert.equal(root.querySelector("dialog"), null);
  assert.ok(root.querySelector('[data-finals-action="start"]'));
});

test("Reopening an archived tournament resumes its last round and keeps subsequent writes on that tournament", async (context) => {
  const old = { ...finals, id: "old", status: "completed", canReopen: true, currentRound: 3,
    rounds: [{ ...finals.rounds[0], roundNumber: 3, status: "completed" }] };
  await manage(context, { ...live, finals: old }, "old");
  assert.ok(root.querySelector('[data-finals-dialog="reopen"]'));
  click('[data-finals-dialog="reopen"]');
  const reopen = '[data-finals-action="reopen"]';
  assert.ok(root.querySelector(reopen).hasAttribute("disabled"));
  fill("#finals-reason", "  scoring mistake ", "input");
  api.reply("POST /api/finals/old/reopen", 200, { ...live, finals: { ...old, revision: 8, status: "running", canReopen: false,
    rounds: [{ ...old.rounds[0], status: "started" }] } });
  click(reopen);
  await settle();
  assert.deepEqual(api.calls[1].body, { revision: 7, reason: "scoring mistake" });
  assert.equal(api.calls.at(-1).key, "GET /api/games");
  assert.equal(root.querySelector("dialog"), null);
  assert.ok(root.querySelector("[data-edit-score]"));
  assert.ok(root.querySelector('a[href="#/finals/old"]'));
  assert.equal(root.querySelector('[data-finals-dialog="reopen"]'), null);
});

test("A forced technical result requires a separate explanation and confirmation before it can close a live game", async (context) => {
  const inPlay = { ...pair, preparationStatus: "in_progress" };
  await manage(context, { ...live, finals: { ...finals, rounds: [{ ...finals.rounds[0], pairings: [inPlay] }] } });
  assert.ok(root.querySelector('[data-force-score="p1"]'));
  click('[data-force-score="p1"]');
  const force = '[data-finals-action="force"]';
  click('[data-seg-value="technical"]');
  fill("[data-technical-winner]", "away");
  fill("[data-technical-reason]", "no_team");
  assert.ok(root.querySelector(force).hasAttribute("disabled"));
  assert.match(root.querySelector("dialog").textContent, /SPP/);
  fill("#finals-reason", " dispute ", "input");
  globalThis.confirm = () => false;
  click(force);
  await settle();
  assert.equal(api.calls.length, 1);
  globalThis.confirm = () => true;
  api.reply("POST /api/finals/f/force", 409, { error: { code: "FINALS_CHANGED" } });
  api.reply("GET /api/finals?admin=1", 200, live);
  click(force);
  await settle();
  assert.deepEqual(api.calls[1].body, { revision: 7, reason: "dispute", pairingId: "p1",
    mode: "technical", winner: "away", technicalReason: "no_team" });
  assert.equal(api.calls.at(-1).key, "GET /api/finals?admin=1");
  assert.equal(root.querySelector("dialog"), null);
  assert.equal(root.querySelector("[data-force-score]"), null);
  assert.ok(root.querySelector('[role="alert"]').textContent);
});

test("The commissioner can close an unfinished post-match with field TD, CAS and a full shootout", async (context) => {
  const inPost = { ...pair, postMatchStatus: "in_progress" };
  await manage(context, { ...live, finals: { ...finals, rounds: [{ ...finals.rounds[0], pairings: [inPost] }] } });
  assert.ok(root.querySelector("[data-force-score]"));
  click("[data-force-score]");
  fill("#finals-reason", "venue closed", "input");
  fill('[data-score-field="homeTouchdowns"]', "1", "input");
  fill('[data-score-field="awayTouchdowns"]', "1", "input");
  fill('[data-score-field="awayCasualties"]', "3", "input");
  const force = '[data-finals-action="force"]';
  for (let i = 0; i < 4; i++) {
    assert.ok(root.querySelector(force).hasAttribute("disabled"));
    fill('[data-face="home"]', "6");
    fill('[data-face="away"]', "2");
  }
  api.reply("POST /api/finals/f/force", 200, live);
  click(force);
  await settle();
  assert.deepEqual(api.calls[1].body, { revision: 7, reason: "venue closed", pairingId: "p1", mode: "played",
    homeTouchdowns: 1, awayTouchdowns: 1, homeCasualties: 0, awayCasualties: 3,
    rolls: Array.from({ length: 4 }, () => ({ home: 6, away: 2 })) });
  assert.equal(api.calls.at(-1).key, "GET /api/games");
});

test("The season log survives discarding the first draft, escapes details and localizes the timeline", async (context) => {
  const row = (action, details) => ({ action, details, actor: "admin", roundNumber: 1, createdAt: "2026-11-19T04:11:02.000Z" });
  const audit = [row("discard", {}), row("rollback", { count: 6, reason: HOSTILE }),
    row("force", { team: "Orcs", opponent: "Vamps", table: 5, previousScore: "0–1", score: "2–1 · CAS 1–0", reason: "timeout" }),
    row("swap", { team: "Orcs (coach1)", otherTeam: "Orcs (coach2)", table: 7, otherTable: 8 }),
    row("limit", { before: 3, after: 5 }), row("create", { count: 12, rounds: 3 })];
  context.after(() => initLocale("en"));
  state.auth.currentUser = { id: "admin", isAdmin: true };
  api.reply("GET /api/finals?admin=1", 200, { ...data, audit });
  for (const locale of ["ru", "en"]) {
    initLocale(locale);
    await renderFinals("", true);
    const toggle = "[data-finals-audit]";
    assert.equal(root.querySelector(toggle)?.getAttribute("aria-expanded"), "false");
    click(toggle);
    assert.equal(root.querySelector(toggle).getAttribute("aria-expanded"), "true");
    assertCspSafe(root);
    const items = root.querySelector("#finals-audit").querySelectorAll("li");
    assert.equal(items.length, 6);
    assert.match(items[0].textContent, locale === "ru" ? /черновик/i : /draft/i);
    assert.match(items[0].textContent, /admin/);
    assert.equal(items[0].querySelector("time").getAttribute("datetime"), "2026-11-19T04:11:02.000Z");
    assert.match(items[1].textContent, /Grak/);
    assert.match(items[2].textContent, /Orcs.*Vamps.*0–1.*2–1 · CAS 1–0.*timeout/);
    assert.match(items[3].textContent, /7.*coach1.*8.*coach2/);
    assert.match(items[4].textContent, /3.*→.*5/);
    assert.match(items[5].textContent, /12/);
    assert.doesNotMatch(root.textContent, /finals\\.|undefined|\\[object Object\\]|"otherTable"/);
    releaseCurrentScreen();
  }
});

test("An admin viewing the public page cannot see reasons, candidates or the log", async () => {
  state.auth.currentUser = { id: "admin", isAdmin: true };
  const audit = [{ action: "rollback", actor: "admin", details: { reason: "private reason" } }];
  api.reply("GET /api/finals", 200, { ...live, audit, lateCandidates: candidates, finals: { ...finals, canEnroll: true, canRollback: true } });
  await renderFinals();
  assert.equal(root.querySelector("[data-finals-audit]"), null);
  assert.equal(root.querySelector("[data-finals-dialog]"), null);
  assert.equal(root.querySelector("[data-late]"), null);
  assert.doesNotMatch(root.textContent, /private reason/);
});

test("A refused admin session removes the private log and all controls after a write", async (context) => {
  const audit = [{ action: "rollback", actor: "admin", details: { reason: "private reason" } }];
  await manage(context, { ...live, audit, lateCandidates: [candidates[8]], finals: { ...finals, canEnroll: true } });
  click("[data-finals-audit]");
  assert.match(root.textContent, /private reason/);
  api.reply("POST /api/finals/f/late", 403, { error: { code: "ADMIN_REQUIRED" } });
  fill("[data-late]", "e8");
  click('[data-finals-action="late"]');
  await settle();
  assert.doesNotMatch(root.textContent, /private reason/);
  assert.equal(root.querySelectorAll("[data-finals-action]").length, 0);
  assert.ok(root.querySelector('[role="alert"]').textContent);
});

test("A stale write and failed reread leave only a safe retry and never resubmit old data", async (context) => {
  await manage(context, { ...live, finals: { ...finals, canRollback: true } });
  api.reply("POST /api/finals/f/rollback", 409, { error: { code: "FINALS_CHANGED" } });
  api.fail("GET /api/finals?admin=1");
  click('[data-finals-dialog="rollback"]');
  fill("#finals-reason", "mistake", "input");
  click('[data-finals-action="rollback"]');
  await settle();
  assert.equal(root.querySelectorAll("[data-finals-action]").length, 0);
  assert.equal(root.querySelectorAll("[data-finals-dialog]").length, 0);
  api.reply("GET /api/finals?admin=1", 200, live);
  click("[data-finals-reload]");
  await settle();
  assert.equal(api.calls.filter(call => call.key.startsWith("POST")).length, 1);
  assert.ok(root.querySelector("[data-edit-score]"));
});

test("A concurrent live start replaces the stale manual editor with the force action after a refusal", async (context) => {
  await manage(context, live);
  const inPlay = { ...pair, preparationStatus: "in_progress" };
  api.reply("GET /api/finals?admin=1", 200, { ...live, finals: { ...finals, rounds: [{ ...finals.rounds[0], pairings: [inPlay] }] } });
  api.reply("POST /api/finals/f/result", 409, { error: { code: "POST_RESULT_LOCKED" } });
  click("[data-edit-score]");
  fill('[data-score-field="homeTouchdowns"]', "2", "input");
  fill('[data-score-field="awayTouchdowns"]', "1", "input");
  click('[data-finals-action="result"]');
  await settle();
  assert.equal(api.calls.filter(call => call.key.startsWith("POST")).length, 1);
  assert.ok(root.querySelector("[data-force-score]"));
  assert.equal(root.querySelector("dialog"), null);
});
