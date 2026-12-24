import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkRoster, loadTeamReference, teamBySlug } from "../server/domain/roster.mjs";
import { rosterChanges } from "../src/domain/roster/changes.mjs";
import { DRAFT_FIELDS, createPlayer, normalizeDraft } from "../src/domain/roster/schema.mjs";
import { rowsForTeam } from "../src/domain/roster/values.mjs";

await loadTeamReference(fileURLToPath(new URL("..", import.meta.url)));

const race = teamBySlug("teams/orc");
const rows = rowsForTeam(race);
const player = (id, over = {}) => ({ ...createPlayer(rows[0], 0), id, number: "1", name: `P-${id}`, ...over });
const read = (roster) => checkRoster("teams/orc", roster).roster;
const side = (roster = {}, over = {}) => ({ name: "Raiders", race, logo: null, roster: read({ players: [player("a"), player("b", { number: "2" })], ...roster }), ...over });
const A = { id: "a", number: "1", name: "P-a" };

test("a save that changes nothing has no changes", () => {
  assert.deepEqual(rosterChanges(side(), side()), []);
});

test("the team's own fields: the name, the race, the logo, the staff and the money, each with what it was and is", () => {
  const logo = "data:image/png;base64,AAAA";
  assert.deepEqual(rosterChanges(side({ treasury: 95, bribes: 0 }), side({ treasury: 45.5, bribes: 1 }, { name: "Boyz", logo })), [
    { field: "name", from: "Raiders", to: "Boyz" },
    { field: "logo", from: false, to: true },
    { field: "bribes", from: 0, to: 1 },
    { field: "treasury", from: 95, to: 45.5 },
  ]);
  const human = teamBySlug("teams/human");
  assert.deepEqual(rosterChanges({ name: "R", race, logo, roster: {} }, { name: "R", race: human, logo: `${logo}BB`, roster: {} }), [
    { field: "race", from: "teams/orc", to: "teams/human" },
    { field: "logo", from: true, to: true },
  ]);
});

test("a player's fields, under his id, number and name", () => {
  const after = side({ players: [player("a", {
    name: "Thrag", spp: { touchdowns: 2 }, statMods: { ma: 1 }, injuryStatMods: { ag: -1 }, isCaptain: true,
    extraSkills: [{ name: "Guard", access: "secondary" }], advancements: [{ type: "secondary", grants: { skill: "Guard" }, roll: { via: "table" } }],
    skipNextGame: true, absence: { code: "miss", note: "knee" },
  }), player("b", { number: "2" })] });
  const who = { ...A, name: "Thrag" };
  const changes = rosterChanges(side(), after);
  for (const change of [
    { player: who, field: "name", from: "P-a", to: "Thrag" },
    { player: who, field: "captain", from: false, to: true },
    { player: who, field: "spp", key: "touchdowns", from: 0, to: 2 },
    { player: who, field: "statMods", key: "ma", from: 0, to: 1 },
    { player: who, field: "injuryStatMods", key: "ag", from: 0, to: -1 },
    { player: who, field: "skills", added: [{ type: "secondary", skill: "Guard" }] },
    { player: who, field: "advancements", added: [{ type: "secondary", skill: "Guard" }] },
    { player: who, field: "skipNextGame", from: false, to: true },
    { player: who, field: "absence", from: null, to: "miss", note: "knee" },
  ]) assert.ok(changes.some((item) => JSON.stringify(item) === JSON.stringify(change)), JSON.stringify([change, changes], null, 1));
  assert.equal(changes.length, 9);
});

test("a player who left and one who joined, with what the new one came with; the caller's own words for a death", () => {
  const before = side(), after = side({ players: [player("a"), player("c", { number: "3", spp: { mvps: 1 } })] });
  const c = { id: "c", number: "3", name: "P-c" };
  assert.deepEqual(rosterChanges(before, after), [
    { player: { id: "b", number: "2", name: "P-b" }, field: "left", position: rows[0].position },
    { player: c, field: "joined", position: rows[0].position },
    { player: c, field: "spp", key: "mvps", from: 0, to: 1 },
  ]);
  const gone = side({ players: [player("a")] });
  assert.equal(rosterChanges(before, gone, { left: "died" })[0].field, "died");
  assert.equal(rosterChanges(gone, before, { joined: "returned" })[0].field, "returned");
});

test("players put in another order are one change; one who leaves or joins moves nobody", () => {
  const flipped = side({ players: [player("b", { number: "2" }), player("a")] });
  assert.deepEqual(rosterChanges(side(), flipped), [{ field: "order" }]);
  const three = side({ players: [player("c", { number: "3" }), player("a"), player("b", { number: "2" })] });
  assert.ok(!rosterChanges(side(), three).some(({ field }) => field === "order"));
});

/** Fields that say nothing of their own: which team is open, copies of the columns, and counts read off the players. */
const DERIVED = ["editingTeamId", "teamSlug", "teamName", "logoData", "roster", "players"];

test("every field of a stored roster is compared, whatever is added to its shape", () => {
  const other = { text: "x", count: 3, staff: { bribes: 1 } };
  for (const { name, kind } of DRAFT_FIELDS.filter((field) => !DERIVED.includes(field.name))) {
    assert.notDeepEqual(rosterChanges(side(), side({ [name]: other[kind] })), [], name);
  }
});

test("every field of a stored player is compared, whatever is added to his shape", () => {
  const changed = {
    acquiredHatreds: [{ id: "h", keyword: "Dwarf", pairingId: "p" }], adminEdit: { value: 90, add: ["Block"], remove: [] }, rowIndex: 1, number: "9", name: "x",
    statMods: { st: 1 }, extraSkills: ["Block"], favouredSkills: ["Horns"], skipNextGame: true, niglingInjury: true, nigglingInjuries: 1,
    injuryStatMods: { av: 0, ar: -1 }, temporarilyRetired: true, isCaptain: true, extendedContracts: 1, completedContracts: 2, spp: { mvps: 1 },
    advancements: [{ type: "primary", grants: { skill: "Block" } }], absence: { code: "miss" }, purchased: true, purchaseRefund: 50,
  };
  const full = read({ players: [player("a", changed)] }).players[0];
  assert.deepEqual(Object.keys(full).filter((key) => key !== "id" && !Object.hasOwn(changed, key)), [], "a field added to a player's shape gets a value here");
  const base = read({ players: [player("a", { skipNextGame: true, purchased: true })] }).players[0];
  for (const [key, value] of Object.entries(changed)) {
    const was = { ...base, ...(["skipNextGame", "purchased"].includes(key) ? { [key]: false } : {}) };
    const one = (item) => ({ name: "R", race, logo: null, roster: read({ players: [item] }) });
    // A Niggling Injury is one fact in two fields: the older flag is read only where the count is not there.
    if (key === "niglingInjury") delete was.nigglingInjuries;
    assert.notDeepEqual(rosterChanges(one(was), one({ ...was, [key]: value })), [], key);
  }
});

test("a player stored without an id is the one of his place, number and name, not a new one at every write", () => {
  const { id, ...nobody } = player("a");
  const before = { name: "R", race, logo: null, roster: normalizeDraft({ treasury: 5, players: [nobody, player("b", { number: "2" })] }) };
  assert.deepEqual(rosterChanges(before, { ...before, roster: { ...before.roster, treasury: 6 } }), [{ field: "treasury", from: 5, to: 6 }]);
  assert.deepEqual(rosterChanges(before, { ...before, roster: read({ treasury: 5, players: [player("given"), player("b", { number: "2" })].map((item, at) => (at ? item : { ...item, name: nobody.name })) }) }), []);
  assert.equal(id, "a");
});

test("a long text and a long list are cut, and the list says how many it left out", () => {
  const skills = Array.from({ length: 30 }, (_, at) => `S${at}`);
  const changes = rosterChanges(side(), side({ players: [player("a", { name: "😀".repeat(200), extraSkills: skills }), player("b", { number: "2" })] }));
  assert.equal(Array.from(changes[0].to).length, 100);
  const list = changes.find(({ field }) => field === "skills");
  assert.deepEqual([list.added.length, list.more], [20, 10]);
  assert.ok(JSON.stringify(changes).isWellFormed());
});

test("an older or a broken roster is compared without failing, and reading it anew is no change", () => {
  const old = { rerolls: 2, players: [null, 5, { id: 7, rowIndex: 0, captain: true, niglingInjury: true, extraSkills: ["Block"] }, { id: "far", rowIndex: 99 }] };
  const before = { name: "R", race, logo: undefined, roster: normalizeDraft(old) };
  assert.deepEqual(rosterChanges(before, { name: "R", race, logo: null, roster: read(old) }), []);
  assert.deepEqual(rosterChanges({ name: "R", race: null, roster: normalizeDraft(old) }, { name: "R", race: null, roster: normalizeDraft(old) }), []);
});
