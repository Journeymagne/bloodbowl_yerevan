import assert from "node:assert/strict";
import test from "node:test";
import { redraftStep, redraftTotals } from "../src/domain/redraft.mjs";
import { hirePlayer, newBuild } from "../src/domain/roster/build.mjs";
import { playerCurrentCost } from "../src/domain/roster/costs.mjs";
import { normalizeRosterPlayer, skillNamesForPlayer } from "../src/domain/roster/players.mjs";
import { initLocale } from "../src/core/i18n.mjs";
import { redraftMarkup, wireRedraft } from "../src/screens/seasons/redraft.mjs";
import { HOSTILE, assertCspSafe, assertDictionaryCovers, mount } from "./helpers/ui.mjs";
import { fireEvent } from "./helpers/fake-dom.mjs";

const rows = [
  { position: "Lineman", qty: "0-14", cost: "50K", skills: ["Hatred (Elf)"] },
  { position: "Blitzer", qty: "0-1", cost: "100K", skills: ["Block"] },
];
const race = { slug: "human", title: "Human", team: { roster: rows, meta: { apothecaryAccess: ["apothecary"] } } };
function club() {
  const roster = newBuild(race, { name: "Runners" });
  for (let i = 0; i < 7; i++) {
    hirePlayer(race, roster, 0);
    roster.players[i].id = "p" + i;
  }
  roster.players[0].isCaptain = true;
  return Object.assign(roster, { apothecary: 1, teamRerolls: 2, startingRerolls: 3, bribes: 2, assistantCoaches: 1,
    dedicatedFans: 2, treasury: 12.345, purchasedStaff: { apothecary: 1 } });
}

function session(roster, options = {}) {
  const context = { race, roster, available: 400, rng: sides => { assert.equal(sides, 6); return 4; }, ...options };
  function act(type, args = {}) {
    const result = redraftStep({ ...context, action: { type: "rd-" + type, ...args } });
    if (type !== "register") assert.deepEqual(Object.keys(result), ["draft"]);
    context.draft = JSON.parse(JSON.stringify(result.draft));
    return result;
  }
  function keep(...ids) {
    for (const id of ids) act("keep", { id });
  }
  act("start");
  return { context, act, keep, totals: () => redraftTotals(context) };
}

test("injury checks are frozen before treatment, Hatred has no medical bonus and prior rolls cannot change", () => {
  const roster = club();
  Object.assign(roster.players[1], { nigglingInjuries: 2, niglingInjury: true,
    injuryStatMods: { ma: -2 }, statMods: { ma: -1 }, skipNextGame: true, temporarilyRetired: true,
    absence: { code: "lasting", stat: "ma" }, purchased: true, purchaseRefund: 50,
    acquiredHatreds: [{ id: "A", keyword: "Elf" }, { id: "B", keyword: "Goblin" }] });
  const original = structuredClone(roster);
  const dice = [2, 3, 2, 4, 3];
  const { context, act } = session(roster, { rng: () => dice.shift() });
  act("next");
  const before = context.draft;
  assert.equal(before.heal.length, 6);
  assert.throws(() => act("roll", { index: 0, value: 7 }), { code: "RD_ROLL" });
  act("roll", { index: 0, value: 3 });
  assert.equal(before.heal[0].value, undefined);
  assert.throws(() => act("roll", { index: 0, value: 6 }), { code: "RD_ROLL" });
  assert.throws(() => act("next"), { code: "RD_ROLL" });
  assert.throws(() => act("start"), { code: "RD_STEP" });
  act("roll", { index: 1 });
  act("roll-all");
  assert.deepEqual(dice, []);
  assert.deepEqual(context.draft.heal.map(c => c.value), [3, 2, 3, 2, 4, 3]);
  assert.equal(context.draft.heal[0].source, "table");
  assert.equal(context.draft.heal[1].source, "site");
  assert.throws(() => act("roll-all"), { code: "RD_ROLL" });
  act("next");
  const { team } = context.draft;
  const p = team.players[1];
  assert.equal(p.nigglingInjuries, 2);
  assert.deepEqual(p.statMods, {});
  assert.deepEqual(p.injuryStatMods, { ma: -1 });
  assert.deepEqual(p.acquiredHatreds, [{ id: "B", keyword: "Goblin" }]);
  assert.deepEqual(skillNamesForPlayer(rows[0], p), ["Hatred (Elf)", "Hatred (Goblin)"]);
  assert.deepEqual([p.skipNextGame, p.temporarilyRetired, p.absence, p.purchased, p.purchaseRefund], [false, false, null, false, undefined]);
  assert.equal(team.teamRerolls + team.startingRerolls + team.apothecary + team.assistantCoaches + team.bribes + team.purchasedStaff.apothecary, 0);
  assert.deepEqual(roster, original);
});

test("three successive registrations preserve careers, fee is charged once after the first contract", () => {
  let roster = club();
  Object.assign(roster.players[0], { spp: { touchdowns: 7 }, advancements: [{ type: "primary", grants: { skill: "Block" } }],
    extraSkills: [{ name: "Block", access: "primary" }] });
  for (const season of [1, 2, 3]) {
    roster.treasury = 112.345;
    const { act, keep, totals } = session(roster);
    act("next"); act("next");
    keep(...roster.players.map(p => p.id));
    act("lock"); act("next");
    assert.throws(() => act("captain", { id: "p1" }), { code: "RD_CAPTAIN" });
    assert.throws(() => act("drop", { id: "p0" }), { code: "RD_STEP" });
    act("next");
    const cost = 370 + 140 * (season - 1);
    assert.equal(totals().spent, cost);
    const result = act("register");
    assert.equal(result.roster.treasury, Math.round((712.345 - cost) * 1000) / 1000);
    assert.equal(result.spent, 0);
    assert.throws(() => act("register"), { code: "RD_STEP" });
    roster = result.roster;
    roster.players = roster.players.map(p => normalizeRosterPlayer(p, rows));
    const p = roster.players[0];
    assert.equal(p.completedContracts, season);
    assert.equal(p.extendedContracts, season - 1);
    assert.equal(p.spp.touchdowns, 7);
    assert.equal(p.advancements[0].grants.skill, "Block");
    assert.equal(playerCurrentCost(rows[0], p), 70 + 20 * (season - 1));
  }
});

test("safe is capped beyond the 900k budget, overcommitted veterans cannot be locked", () => {
  const roster = club();
  roster.treasury = 650;
  roster.players[0].adminEdit = { value: 825, add: [], remove: [] };
  roster.players[0].extendedContracts = 1;
  const { act, keep, totals, context } = session(roster);
  act("next"); act("next"); keep("p0");
  assert.equal(totals().spent, 845);
  assert.equal(totals().minimum, 300);
  assert.equal(totals().budget, 900);
  assert.throws(() => act("lock"), { code: "RD_BUDGET" });
  for (const amount of [301, -1, "200", 50.5, null]) assert.throws(() => act("safe", { amount }), { code: "RD_SAFE" });
  act("safe", { amount: 300 });
  assert.equal(totals().budget, 1200);
  act("lock"); act("next");
  for (let i = 0; i < 6; i++) act("hire", { rowIndex: 0 });
  act("next");
  context.available = 299;
  assert.throws(() => act("register"), { code: "RD_SAFE" });
  act("back"); act("safe", { amount: 245 }); act("next");
  const { roster: result, spent } = act("register");
  assert.equal(spent, 245);
  assert.equal(result.treasury, 0);
});

test("departures lock, fan loss, replacement captain, staff limits and trophy reroll", () => {
  const roster = club();
  roster.players[0].advancements = ["primary", "stat", "random"];
  roster.players[1].advancements = ["secondary"];
  const { act, context, totals, keep } = session(roster, { trophy: true });
  act("next"); act("next");
  keep("p1", "p2", "p3", "p4", "p5", "p6");
  assert.equal(totals().rolls, 3);
  act("lock");
  assert.throws(() => act("keep", { id: "p0" }), { code: "RD_STEP" });
  assert.throws(() => act("back"), { code: "RD_STEP" });
  act("roll", { index: 0, value: 1 }); act("roll", { index: 1, value: 2 }); act("roll-all");
  act("next");
  assert.equal(context.draft.team.dedicatedFans, 0);
  assert.throws(() => act("next"), { code: "RD_TEAM" });
  act("hire", { rowIndex: 1 });
  assert.throws(() => act("hire", { rowIndex: 1 }), { code: "RD_TEAM" });
  assert.throws(() => act("next"), { code: "RD_CAPTAIN" });
  assert.throws(() => act("captain", { id: "p0" }), { code: "RD_CAPTAIN" });
  const id = context.draft.team.players.at(-1).id;
  act("captain", { id });
  for (const key of ["teamRerolls", "dedicatedFans", "plagueDoctor", "__proto__"]) {
    assert.throws(() => act("staff", { key, delta: 1 }), { code: "RD_TEAM" });
  }
  assert.throws(() => act("staff", { key: "startingRerolls", delta: -1 }), { code: "RD_TEAM" });
  act("staff", { key: "startingRerolls", delta: 1 });
  act("staff", { key: "apothecary", delta: 1 });
  assert.throws(() => act("staff", { key: "apothecary", delta: 1 }), { code: "RD_TEAM" });
  assert.equal(totals().spent, 510);
  assert.equal(totals().costs.total, 570);
  act("next"); act("back"); act("next");
  const result = act("register").roster;
  assert.equal(result.players.at(-1).isCaptain, true);
  assert.equal(result.startingRerolls, 2);
  assert.equal(result.treasury, 102.345);
});

test("rebuilding stops at 14, permits correcting overspend and never removes a returning player", () => {
  const { act, context, totals } = session(club());
  act("next"); act("next");
  act("keep-all"); act("keep-all");
  assert.deepEqual(context.draft.keep, []);
  act("keep-all"); act("lock"); act("next");
  for (let i = 0; i < 7; i++) act("hire", { rowIndex: 0 });
  assert.throws(() => act("hire", { rowIndex: 1 }), { code: "RD_TEAM" });
  assert.throws(() => act("next"), { code: "RD_BUDGET" });
  assert.throws(() => act("drop", { id: "p6" }), { code: "RD_STEP" });
  act("drop", { id: context.draft.team.players.at(-1).id });
  act("safe", { amount: 40 });
  assert.equal(totals().left, 2.345);
  act("next");
  assert.equal(act("register").roster.players.length, 13);
});

test("the safe field submits on Enter and a pending amount cannot silently disappear", async () => {
  const { act, context } = session(club());
  act("next"); act("next");
  const root = mount(redraftMarkup(context));
  const calls = [];
  const release = wireRedraft(root, a => calls.push(a));
  const input = root.querySelector("[data-rd-safe]");
  input.value = "77";
  input.valueAsNumber = 77;
  input.setCustomValidity = value => { input.message = value; };
  input.reportValidity = () => !input.message;
  const all = [...root.querySelectorAll("[data-rd]")].find(b => JSON.parse(b.getAttribute("data-rd")).type === "rd-keep-all");
  fireEvent(all, "click");
  assert.ok(input.message);
  assert.deepEqual(calls, []);
  fireEvent(input, "keydown", { key: "Enter" });
  await Promise.resolve();
  assert.deepEqual(calls, [{ type: "rd-safe", amount: 77 }]);
  release();
});

test("all six steps render safely in both languages and release their handlers", async () => {
  assertDictionaryCovers("src/screens/seasons/redraft.mjs");
  for (const lang of ["en", "ru"]) {
    initLocale(lang);
    const roster = club();
    roster.players[0].name = HOSTILE;
    roster.players[1].nigglingInjuries = 1;
    roster.players[2].advancements = ["random"];
    const { act, context, keep } = session(roster);
    function show() {
      const html = redraftMarkup(context);
      assert.doesNotMatch(html, /(?:rd|savedRoster|error|newTeam|teamRoster)\.[a-zA-Z]/);
      const root = mount(html);
      assertCspSafe(root);
      return root;
    }
    const root = show();
    const calls = [];
    const release = wireRedraft(root, a => calls.push(a));
    const button = root.querySelector("[data-rd]");
    fireEvent(button, "click"); fireEvent(button, "click");
    await Promise.resolve();
    release();
    fireEvent(button, "click");
    assert.deepEqual(calls, [{ type: "rd-next" }]);
    act("next"); show(); act("roll-all"); show(); act("next");
    keep("p0"); show(); act("lock"); show(); act("roll-all"); act("next");
    for (let i = 0; i < 6; i++) act("hire", { rowIndex: 0 });
    show(); act("next"); show();
  }
});
