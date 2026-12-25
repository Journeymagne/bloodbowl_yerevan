import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { HOSTILE, assertCspSafe, assertStyled, document } from "./helpers/ui.mjs";
import { fireEvent } from "./helpers/fake-dom.mjs";
import { withWindow } from "./helpers/ref-screen.mjs";
import { PLAYERS, STYLES, api, coach, releaseCurrentScreen, save, settle, state, team, view, words } from "./helpers/roster-page.mjs";

const { renderAdminTeam } = await import("../src/screens/admin/team.mjs");
const { changeWords, editMarkup } = await import("../src/screens/team/roster/admin-edits.mjs");

// The history of a team's edits on the administration's page of it: closed until it is asked for, a page at a time,
// each edit with its time, its author and its changes in words.

const EDITS = "GET /api/admin/teams/t9/edits";
const WHO = { id: "p1", number: "7", name: "Thrag" };
const edit = (id, over = {}) => ({ id, author: "orc_boss", byAdmin: false, createdAt: "2026-12-25T10:00:00Z", changes: [{ field: "bribes", from: 0, to: 1 }], ...over });
const page = (edits, next = null) => ({ edits, next, since: "2026-12-24T10:00:00Z" });

function admin() {
  coach();
  const held = team({ id: "t9", name: "Grimtusk Raiders", roster: { players: PLAYERS } });
  if (save.saveState("t9").status !== "idle") save.takeServerTeam(held);
  state.auth.currentUser = { id: "u1", login: "boss", isAdmin: true, preferences: { activeTeamId: "t1" } };
  api.reply("GET /api/admin/teams/t9", 200, { owner: { id: "u2", login: "orc_boss" }, team: held, inMatch: false, matches: [] });
  api.reply("GET /api/teams/t9/events", 200, { events: [], revision: held.revision });
  api.reply("GET /api/teams/t9/fallen", 200, { fallen: [] });
  api.reply("GET /api/teams/t9/rolls", 200, { rolls: [] });
  for (const { id } of PLAYERS) api.reply(`GET /api/teams/t9/players/${id}/history`, 200, { history: { playerId: id, matches: [], outside: {} } });
}
const visit = async () => { await renderAdminTeam({ ownerId: "u2", teamId: "t9" }); await settle(); };
const card = () => view.querySelector(".g-adminteam__edits");
const button = (action) => card().querySelector(`[data-admin-edits="${action}"]`);
const press = (action) => fireEvent(button(action), "click");
const asked = () => api.calls.filter(({ key }) => key.startsWith(EDITS));
const rows = () => card().querySelectorAll(".g-adminedits__edit").length;
const onDesk = (run) => withWindow({ phone: false }, run);

test("the history is closed and not read until it is asked for; closing it hides it", () => onDesk(async () => {
  admin();
  await visit();
  assert.equal(card().querySelector("h2").textContent, "Edit history");
  assert.deepEqual([asked().length, button("toggle").getAttribute("aria-expanded"), Boolean(button("refresh"))], [0, "false", false]);
  api.reply(`${EDITS}?limit=20`, 200, page([edit("e1", { byAdmin: true, author: "boss" })]));
  press("toggle");
  assert.ok(words(card()).includes("Loading the history…"));
  await settle();
  assert.deepEqual([asked().length, rows(), button("toggle").getAttribute("aria-expanded")], [1, 1, "true"]);
  const said = card().textContent;
  for (const word of ["boss", "administrator", "Bribes: 0 → 1", "History is kept since 24 Dec 2026"]) assert.ok(said.includes(word), `${word} in ${said}`);
  assertCspSafe(view);
  assertStyled(view, ...STYLES, "src/screens/admin/admin.css", "src/screens/admin/team.css", "text-field.css", "resource-counter.css");
  press("toggle");
  assert.equal(rows(), 0);
}));

test("«Earlier edits» adds the page after; «Refresh» reads the first one anew", () => onDesk(async () => {
  admin();
  await visit();
  api.reply(`${EDITS}?limit=20`, 200, page([edit("e3"), edit("e2")], "cur+1"));
  press("toggle");
  await settle();
  api.reply(`${EDITS}?limit=20&before=cur%2B1`, 200, page([edit("e1")]));
  press("more");
  press("more");
  await settle();
  assert.deepEqual([rows(), asked().length, Boolean(button("more"))], [3, 2, false], "one read for two presses, and no page after the last");
  api.reply(`${EDITS}?limit=20`, 200, page([edit("e4")]));
  press("refresh");
  await settle();
  assert.equal(rows(), 1);
}));

test("a read that failed says why, keeps what was read, and can be asked again; an empty history says it is empty", () => onDesk(async () => {
  admin();
  await visit();
  api.reply(`${EDITS}?limit=20`, 200, page([]));
  press("toggle");
  await settle();
  assert.ok(words(card()).includes("No edits yet."));
  api.reply(`${EDITS}?limit=20`, 200, { nothing: true });
  press("refresh");
  await settle();
  assert.ok(words(card()).some((line) => line.startsWith("The history did not load")));
  assert.ok(!words(card()).includes("No edits yet."), "a failed read is not an empty history");
  api.reply(`${EDITS}?limit=20`, 200, page([edit("e1")]));
  press("refresh");
  await settle();
  assert.equal(rows(), 1);
}));

test("an answer that comes to a visit that is over is not drawn on the next", () => onDesk(async () => {
  admin();
  await visit();
  api.reply(`${EDITS}?limit=20`, 200, page([edit("e1")]));
  press("toggle");
  releaseCurrentScreen();
  await visit();
  await settle();
  assert.deepEqual([rows(), button("toggle").getAttribute("aria-expanded")], [0, "false"]);
}));

test("each change in words", () => {
  const said = (change) => changeWords(change);
  assert.equal(said({ field: "treasury", from: 95, to: 45.5 }), "Treasury: 95k → 45.5k");
  assert.equal(said({ field: "teamRerolls", from: 2, to: 3 }), "Team Rerolls: 2 → 3");
  assert.equal(said({ field: "name", from: "Lions", to: "Tigers" }), "Name: Lions → Tigers");
  assert.equal(said({ field: "league", from: "", to: "Sylvanian Spotlight" }), "League: none → Sylvanian Spotlight");
  assert.equal(said({ field: "logo", from: true, to: true }), "Logo replaced");
  assert.equal(said({ field: "order" }), "The players' order changed");
  assert.equal(said({ player: WHO, field: "spp", key: "touchdowns", from: 0, to: 2 }), "TD: 0 → 2");
  assert.equal(said({ player: WHO, field: "statMods", key: "ma", from: 0, to: 1 }), "MA, correction: 0 → +1");
  assert.equal(said({ player: WHO, field: "injuryStatMods", key: "ag", from: 0, to: -1 }), "AG, injury: 0 → −1");
  assert.equal(said({ player: WHO, field: "captain", from: false, to: true }), "made captain");
  assert.equal(said({ player: WHO, field: "absence", from: null, to: "miss", note: "knee" }), "Reason for the absence: none → Seriously Hurt («knee»)");
  assert.equal(said({ player: WHO, field: "absence", from: "lasting", to: "a later one", fromStat: "ma" }), "Reason for the absence: Lasting Injury (MA) → Other reason");
  assert.equal(said({ player: WHO, field: "injuryStatMods", key: "other", from: 0, to: 50 }), "Other modifiers, injury: 0 → +50");
  assert.equal(said({ player: WHO, field: "adminValue", from: null, to: 90 }), "Value set by an administrator: calculated → 90k");
  assert.equal(said({ player: WHO, field: "advancements", added: [{ type: "secondary", skill: "Guard" }, { type: "stat", stat: "ma" }], removed: [{ type: "random", skill: "Block" }], more: 4 }),
    "Advancements: + Guard (Secondary), + MA (Characteristic), − Block (Random primary), 4 more");
  assert.equal(said({ player: WHO, field: "died", position: "Orc Blitzer" }), "marked as dead (Orc Blitzer)");
  assert.equal(said({ field: "from a later version" }), "Another change");
});

test("a player's changes stand together under his name, and hostile text is text", () => {
  const html = editMarkup(edit("e1", { author: null, changes: [
    { field: "bribes", from: 0, to: 1 },
    { player: WHO, field: "spp", key: "touchdowns", from: 0, to: 2 }, { player: WHO, field: "captain", from: false, to: true },
    { player: { ...WHO, id: "p2", name: HOSTILE }, field: "name", from: "x", to: HOSTILE },
  ] }));
  const holder = document.createElement("div");
  holder.innerHTML = html;
  const lines = holder.querySelectorAll(".g-adminedits__change").map((node) => node.textContent);
  assert.deepEqual(lines, ["Bribes: 0 → 1", "#7 Thrag: TD: 0 → 2; made captain", `#7 ${HOSTILE}: Name: x → ${HOSTILE}`]);
  assert.ok(holder.textContent.includes("Deleted account"));
  assertCspSafe(holder);
});

test("every kind of change the server names has its words, in both languages", () => {
  const source = readFileSync(new URL("../src/domain/roster/changes.mjs", import.meta.url), "utf8");
  const fields = new Set([...source.matchAll(/(?:scalar|text|listed|counts|statChanges|listChange)\("(\w+)"|field: "(\w+)"/g)].map(([, a, b]) => a ?? b));
  assert.ok(fields.size > 25, [...fields].join());
  for (const field of [...fields, "died", "returned"]) {
    assert.notEqual(changeWords({ field, key: "ma", from: false, to: true, added: [{ skill: "x" }], position: "x" }), "Another change", field);
  }
});
