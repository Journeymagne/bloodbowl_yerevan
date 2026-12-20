import assert from "node:assert/strict";
import test from "node:test";

import { assertContrast, assertReadable, blocks, read, valuesOf } from "./helpers/contrast.mjs";
import { assertBreakpoints, mediaText } from "./helpers/css.mjs";
import { HOSTILE, assertCspSafe, assertStyled, mount } from "./helpers/ui.mjs";
import { fireEvent } from "./helpers/fake-dom.mjs";
import { renderPlayerBadge } from "../src/ui/number-badge.mjs";
import { renderRosterTable, wireRosterTable } from "../src/ui/roster-table.mjs";
import { renderSkillChips } from "../src/ui/skill-chip.mjs";

const SHEET = "src/ui/roster-table.css";
const SHEETS = ["roster-table.css", "number-badge.css", "skill-chip.css"];

const COLUMNS = [
  { key: "player", label: "Player" },
  { key: "ma", label: "MA", group: "stats" },
  { key: "st", label: "ST", group: "stats" },
  { key: "ag", label: "AG", group: "stats" },
  { key: "pa", label: "PA", group: "stats" },
  { key: "ar", label: "AR", group: "stats" },
  { key: "touchdowns", label: "TD", name: "touchdowns", group: "career", desk: true },
  { key: "casualties", label: "CAS", name: "casualties", group: "career", desk: true },
  { key: "earned", label: "Total", group: "spp", desk: true },
  { key: "available", label: "Avail", group: "spp", desk: true },
];
const GROUPS = [{ label: "Characteristics", span: 5 }, { label: "Career", span: 2 }, { label: "SPP", span: 2 }];

const cells = (overrides = {}) => [
  { text: "6" }, { text: "3" }, { text: "3+" }, { text: "4+" }, { text: "9+" },
  { text: "1" }, { text: "0", tone: "zero" }, { text: "3" }, { text: "3", tone: "strong" },
].map((cell, index) => overrides[index] ?? cell);

const row = (key, extra = {}) => ({
  key,
  badgeHtml: renderPlayerBadge({ number: 7, kind: "blitzer" }),
  name: "Grak",
  sub: "Blitzer",
  cells: cells(),
  skillsHtml: renderSkillChips({ skills: [{ name: "Block" }] }),
  ...extra,
});

const table = (props = {}) => renderRosterTable({ label: "Active roster", columns: COLUMNS, groups: GROUPS, rows: [row("p1"), row("p2", { name: "Brug" })], ...props });

/** The part of a sheet that is for 901px and up, and the part for 900px and down. */
const parts = (file) => ({ wide: mediaText(file, "min-width: 901px"), narrow: mediaText(file, "max-width: 900px") });

const spaced = (text) => text.replace(/\s+/g, " ").trim();

/** The element children of a node: the fake DOM has childNodes only. */
const elements = (node) => node.childNodes.filter((child) => child.nodeType === 1);

test("a roster table is a table: a head of sortable columns, a body per player, and a foot that repeats the labels for the eye", () => {
  const fragment = mount(table());
  const grid = fragment.querySelector("table.g-rtable");
  assert.equal(grid.getAttribute("aria-label"), "Active roster");
  assert.ok(grid.parentNode.classList.contains("g-rtable-frame"));
  const heads = grid.querySelectorAll('thead th[scope="col"]');
  assert.deepEqual(heads.map((head) => head.querySelector("button.g-sort").getAttribute("data-sort-key")), COLUMNS.map((column) => column.key));
  assert.deepEqual(heads.map((head) => head.querySelector("button").textContent), COLUMNS.map((column) => column.label));
  assert.deepEqual(grid.querySelectorAll("tbody.g-rtable__player").map((body) => body.getAttribute("data-key")), ["p1", "p2"]);
  for (const body of grid.querySelectorAll("tbody")) {
    assert.ok(body.querySelector('tr.g-rtable__row th[scope="row"] .g-rtable__toggle'));
    assert.equal(body.querySelectorAll("tr.g-rtable__row td").length, COLUMNS.length - 1);
  }
  const foot = grid.querySelector('tfoot[aria-hidden="true"]');
  assert.equal(foot.querySelector("button"), null);
  assert.deepEqual(foot.querySelectorAll("tr.g-rtable__foot td").map((cell) => cell.textContent), COLUMNS.map((column) => column.label));
  // Under the labels the over-heads again, as DeskRoster.html's foot has them (a desk's only, like those at the head).
  assert.deepEqual(foot.querySelectorAll(".g-rtable__groups td").map((cell) => cell.textContent), ["", "Characteristics", "Career", "SPP"]);
  assertCspSafe(fragment);
  assertStyled(fragment, ...SHEETS);
});

test("a table drawn above another has no foot: the labels repeat once, at the end of the list", () => {
  const bare = mount(table({ foot: false })).querySelector("table.g-rtable");
  assert.ok(!bare.querySelector("tfoot"));
  assert.deepEqual(elements(bare).map((child) => child.tagName), ["COLGROUP", "THEAD", "TBODY", "TBODY"]);
  assert.ok(mount(table({ foot: true })).querySelector("tfoot"));
  assert.ok(mount(table()).querySelector("tfoot"), "a foot is drawn unless the caller leaves it to the last");
  assert.equal(mount(table()).querySelectorAll("tfoot").length, 1);
});

test("the over-heads, the head and the foot are in the order a browser keeps them", () => {
  const grid = mount(table()).querySelector("table.g-rtable");
  assert.deepEqual(elements(grid).map((child) => child.tagName), ["COLGROUP", "THEAD", "TBODY", "TBODY", "TFOOT"]);
  assert.deepEqual(elements(grid.querySelector("thead")).map((child) => child.getAttribute("class")), ["g-rtable__groups", null]);
  assert.equal(grid.querySelector("thead tr").getAttribute("aria-hidden"), "true");
  const over = grid.querySelectorAll("thead .g-rtable__groups td");
  assert.deepEqual(over.map((cell) => cell.textContent), ["", "Characteristics", "Career", "SPP"]);
  assert.deepEqual(over.map((cell) => Number(cell.getAttribute("colspan") ?? 1)), [1, 5, 2, 2]);
  // Each label on its rule (DeskRoster.html); a group after the first leads with the desk's gap.
  assert.deepEqual(over.map((cell) => cell.querySelector(".g-rtable__glabel")?.textContent ?? null), [null, "Characteristics", "Career", "SPP"]);
  assert.deepEqual(over.map((cell) => cell.classList.contains("g-rtable__g--lead")), [false, false, true, true]);
  const withoutGroups = mount(table({ groups: [] })).querySelector("table.g-rtable");
  assert.equal(withoutGroups.querySelector(".g-rtable__groups"), null);
});

test("the sorted column says so and points its arrow; the others say nothing", () => {
  const up = mount(table({ sort: { key: "ag", dir: "asc" } }));
  const heads = up.querySelectorAll('thead th[scope="col"]');
  const sorted = heads.filter((head) => head.hasAttribute("aria-sort"));
  assert.equal(sorted.length, 1);
  assert.equal(sorted[0].querySelector("button").getAttribute("data-sort-key"), "ag");
  assert.equal(sorted[0].getAttribute("aria-sort"), "ascending");
  assert.equal(sorted[0].querySelector(".g-sort__arrow").textContent, "▲");
  assert.equal(sorted[0].querySelector(".g-sort__arrow").getAttribute("aria-hidden"), "true");
  assert.equal(up.querySelectorAll(".g-sort__arrow").length, 1);
  const down = mount(table({ sort: { key: "ag", dir: "desc" } }));
  assert.equal(down.querySelector("th[aria-sort]").getAttribute("aria-sort"), "descending");
  assert.equal(down.querySelector(".g-sort__arrow").textContent, "▼");
  const none = mount(table());
  assert.equal(none.querySelector("[aria-sort]"), null);
  assert.equal(none.querySelector(".g-sort__arrow"), null);
});

test("a short label has a name for a screen reader, and a column that is not sortable is a label with no button", () => {
  const columns = COLUMNS.map((column) => (column.key === "earned" ? { ...column, sortable: false } : column));
  const fragment = mount(table({ columns, sort: { key: "earned", dir: "asc" } }));
  const button = (key) => fragment.querySelector(`[data-sort-key="${key}"]`);
  assert.equal(button("touchdowns").getAttribute("aria-label"), "touchdowns");
  assert.equal(button("ma").hasAttribute("aria-label"), false);
  assert.equal(button("earned"), null);
  const plain = fragment.querySelectorAll('thead th[scope="col"]').find((head) => head.textContent === "Total");
  assert.equal(plain.querySelector("button"), null);
  assert.equal(plain.hasAttribute("aria-sort"), false, "no button, nothing to sort by, nothing to say");
  assert.equal(plain.hasAttribute("aria-label"), false, "no name given, none said");
  assert.equal(fragment.querySelector(".g-sort__arrow"), null);
});

test("a column that cannot be sorted keeps the name a screen reader hears for its short label, on its header", () => {
  const columns = COLUMNS.map((column) => (column.key === "touchdowns" ? { ...column, sortable: false } : column));
  const fragment = mount(table({ columns }));
  const head = fragment.querySelectorAll('thead th[scope="col"]').find((cell) => cell.textContent === "TD");
  assert.equal(head.getAttribute("aria-label"), "touchdowns");
  assert.equal(head.querySelector("button"), null);
  assert.equal(fragment.querySelectorAll("[aria-label]").filter((node) => node.getAttribute("aria-label") === "touchdowns").length, 1, "once: the foot is hidden and says nothing");
  assert.equal(fragment.querySelector("tfoot [aria-label]"), null);
  // A sortable one says it on its button and not on its header as well.
  const sortable = mount(table()).querySelectorAll('thead th[scope="col"]').find((cell) => cell.textContent === "TD");
  assert.equal(sortable.hasAttribute("aria-label"), false);
  assert.equal(sortable.querySelector("button").getAttribute("aria-label"), "touchdowns");
});

test("the player's header carries what the caller puts after its button, and the foot does not", () => {
  const fragment = mount(table({ headTailHtml: '<button type="button" class="g-btn" data-add="1">+</button>' }));
  const [who, ...others] = fragment.querySelectorAll('thead th[scope="col"]');
  const [sort, tail] = elements(who);
  assert.equal(elements(who).length, 2);
  assert.equal(sort.getAttribute("data-sort-key"), "player");
  assert.equal(tail.getAttribute("data-add"), "1");
  assert.ok(others.every((head) => head.querySelector("[data-add]") === null));
  assert.equal(fragment.querySelectorAll("[data-add]").length, 1);
});

test("a header button reports its column; a player's button, a value of his row and the space of his skills' row his row", () => {
  const panelHtml = '<button type="button" class="g-panel-test">Step</button>';
  const fragment = mount(table({ rows: [row("p1"), row("p2", { name: "Brug", expanded: true, panelHtml })] }));
  const [first, second] = fragment.querySelectorAll("tbody.g-rtable__player");
  const sorted = [];
  const toggled = [];
  const off = wireRosterTable(fragment, { onSort: (key) => sorted.push(key), onToggle: (key) => toggled.push(key) });
  fireEvent(fragment.querySelector('[data-sort-key="ag"]'), "click");
  fireEvent(fragment.querySelector('[data-sort-key="touchdowns"]'), "click");
  fireEvent(fragment.querySelector('[data-row-key="p2"] .g-num__n'), "click");
  fireEvent(fragment.querySelector('[data-row-key="p1"]'), "click");
  assert.deepEqual(sorted, ["ag", "touchdowns"]);
  assert.deepEqual(toggled, ["p2", "p1"], "his button once a click, never twice");
  // The whole of his entry opens him, not his name alone (the owner, 2026-10-23).
  fireEvent(first.querySelector(".g-rtable__c"), "click");
  fireEvent(second.querySelector(".g-rtable__skillrow td"), "click");
  assert.deepEqual(toggled, ["p2", "p1", "p1", "p2"]);
  // A skill chip is the screen's, his open panel and the foot are nobody's: the table reports none of them.
  fireEvent(fragment.querySelector("[data-skill]"), "click");
  fireEvent(second.querySelector(".g-panel-test"), "click");
  fireEvent(second.querySelector(".g-rtable__panelrow td"), "click");
  fireEvent(fragment.querySelector("tfoot td"), "click");
  assert.deepEqual([sorted.length, toggled.length], [2, 4]);
  off();
  fireEvent(fragment.querySelector('[data-sort-key="ag"]'), "click");
  fireEvent(fragment.querySelector('[data-row-key="p1"]'), "click");
  fireEvent(first.querySelector(".g-rtable__c"), "click");
  assert.deepEqual([sorted.length, toggled.length], [2, 4]);
});

test("a table wired with no callbacks hears clicks and does nothing", () => {
  const fragment = mount(table());
  const off = wireRosterTable(fragment);
  fireEvent(fragment.querySelector("[data-sort-key]"), "click");
  fireEvent(fragment.querySelector("[data-row-key]"), "click");
  off();
});

test("an open row carries its panel in a row of its own, and its button says it is open and which row it controls", () => {
  const panelHtml = '<div class="g-panel-test">Panel of Brug</div>';
  const fragment = mount(table({ rows: [row("p1"), row("p2", { expanded: true, panelHtml })] }));
  const [shut, open] = fragment.querySelectorAll("tbody.g-rtable__player");
  const button = open.querySelector(".g-rtable__toggle");
  assert.equal(button.getAttribute("aria-expanded"), "true");
  const panel = open.querySelector("tr.g-rtable__panelrow");
  assert.equal(panel.getAttribute("id"), "rt-panel-p2", "the id is made of the row's key");
  assert.equal(button.getAttribute("aria-controls"), panel.getAttribute("id"));
  assert.equal(panel.querySelector(".g-panel-test").textContent, "Panel of Brug");
  assert.ok(open.classList.contains("is-expanded"));
  assert.equal(shut.querySelector(".g-rtable__toggle").getAttribute("aria-expanded"), "false");
  assert.equal(shut.querySelector(".g-rtable__panelrow"), null);
  assert.equal(shut.classList.contains("is-expanded"), false);
  assert.equal(fragment.querySelectorAll("[id]").length, 1);
  assert.equal(fragment.querySelector("main"), null);
});

test("two tables on one page never share the id of a panel, and a key that would make a list of ids is refused", () => {
  const open = (key) => row(key, { expanded: true, panelHtml: `<span>panel of ${key}</span>` });
  const fragment = mount(table({ label: "Active", rows: [open("p1"), row("p2")] }) + table({ label: "Reserves", rows: [open("p9")] }));
  const ids = fragment.querySelectorAll("[id]").map((node) => node.getAttribute("id"));
  assert.deepEqual(ids, ["rt-panel-p1", "rt-panel-p9"]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [key, id] of [["p1", "rt-panel-p1"], ["p9", "rt-panel-p9"]]) {
    const button = fragment.querySelector(`[data-row-key="${key}"]`);
    assert.equal(button.getAttribute("aria-controls"), id);
    assert.match(fragment.querySelector(`#${id}`).textContent, new RegExp(`panel of ${key}`));
  }
  for (const key of ["p 1", "p\t1", "p1\n", " p1"]) assert.throws(() => table({ rows: [row(key)] }), /blank/, JSON.stringify(key));
});

test("the row of the player in the side panel is marked, and one that is not is not", () => {
  const fragment = mount(table({ rows: [row("p1", { selected: true }), row("p2")] }));
  const [first, second] = fragment.querySelectorAll("tbody.g-rtable__player");
  assert.ok(first.classList.contains("is-selected"));
  assert.equal(second.classList.contains("is-selected"), false);
  assert.equal(second.classList.contains("is-expanded"), false);
  // The mark is for the eye alone unless the button says it too.
  assert.equal(first.querySelector(".g-rtable__toggle").getAttribute("aria-current"), "true");
  assert.equal(second.querySelector(".g-rtable__toggle").hasAttribute("aria-current"), false);
  assert.equal(mount(table()).querySelector("[aria-current]"), null);
});

test("a row whose button chooses the player for a panel beside the table names that panel and says nothing of opening (R11)", () => {
  const fragment = mount(table({ rows: [row("p1", { selected: true, controls: "roster-aside" }), row("p2", { controls: "roster-aside" })] }));
  const [chosen, other] = fragment.querySelectorAll(".g-rtable__toggle");
  for (const button of [chosen, other]) {
    assert.equal(button.getAttribute("aria-controls"), "roster-aside");
    assert.equal(button.hasAttribute("aria-expanded"), false, "it opens nothing: no aria-expanded");
  }
  assert.equal(chosen.getAttribute("aria-current"), "true");
  assert.equal(other.hasAttribute("aria-current"), false);
  assert.equal(fragment.querySelector(".g-rtable__panelrow"), null);
  // Without it the button is the phone's: it opens the row's own panel.
  assert.equal(mount(table()).querySelector(".g-rtable__toggle").getAttribute("aria-expanded"), "false");
  for (const controls of ["", "roster aside", "1aside", null]) {
    assert.throws(() => table({ rows: [row("p1", { controls })] }), /plain id/, JSON.stringify(controls));
  }
  assert.throws(() => table({ rows: [row("p1", { controls: "roster-aside", expanded: true, panelHtml: "<span>x</span>" })] }), /does one/);
});

test("a row's extra rows span the columns a phone shows, so a hidden column never leaves a phantom one for the player's to share", () => {
  const fragment = mount(table({ rows: [row("p1", { expanded: true, panelHtml: "<span>x</span>" })] }));
  const phone = COLUMNS.filter((column) => !column.desk).length;
  assert.equal(phone, 6);
  assert.equal(fragment.querySelector(".g-rtable__skillrow td").getAttribute("colspan"), String(phone));
  assert.equal(fragment.querySelector(".g-rtable__panelrow td").getAttribute("colspan"), String(phone));
  // The extra rows are not there at all for a row with nothing to put in them.
  const bare = mount(table({ rows: [row("p1", { skillsHtml: "" })] }));
  assert.equal(bare.querySelector(".g-rtable__skillrow"), null);
  assert.equal(bare.querySelector(".g-rtable__skills--desk"), null);
});

test("a player's skills are drawn twice — under the name for a desk, in a row of their own for a phone — and each width hides the other", () => {
  const fragment = mount(table());
  const body = fragment.querySelector("tbody.g-rtable__player");
  assert.equal(body.querySelector("th .g-rtable__skills--desk [data-skill]").textContent, "Block");
  assert.equal(body.querySelector("tr.g-rtable__skillrow td [data-skill]").textContent, "Block");
  assert.ok(valuesOf(SHEET, ".g-rtable__skills--desk", "display").includes("none"));
  assert.ok(valuesOf(SHEET, ".g-rtable__skillrow", "display").includes("none"));
  const { wide, narrow } = parts(SHEET);
  assert.match(narrow, /\.g-rtable__skills--desk[^{]*\{[^}]*display:\s*none/, "a phone has the row of chips, not the desk's");
  assert.match(wide, /\.g-rtable__skillrow[^{]*\{[^}]*display:\s*none/, "a desk has the chips under the name, not the row");
  assert.ok(!/\.g-rtable__skillrow\s*\{[^}]*display:\s*none/.test(narrow), "and the row is not hidden on a phone");
  assert.ok(!/\.g-rtable__skills--desk\s*\{[^}]*display:\s*none/.test(wide), "nor the desk's chips on a desk");
});

test("a changed value says so in words, not only in colour; a zero is quiet; this match's addition is a superscript with words", () => {
  const fragment = mount(table({
    rows: [row("p1", {
      cells: cells({
        2: { text: "2+", tone: "up", note: "improved" },
        3: { text: "5+", tone: "down", note: "lowered" },
        5: { text: "7", delta: 1 },
        6: { text: "0", tone: "zero" },
      }),
    })],
  }));
  const body = fragment.querySelector("tbody.g-rtable__player");
  const improved = body.querySelector(".g-rtable__c--up");
  assert.equal(improved.querySelector(".g-sr-only").textContent, " improved");
  assert.equal(spaced(improved.textContent), "2+ improved");
  assert.equal(body.querySelector(".g-rtable__c--down .g-sr-only").textContent, " lowered");
  assert.equal(body.querySelectorAll(".g-rtable__c--zero").length, 1);
  assert.equal(body.querySelector(".g-rtable__c--zero").textContent, "0");
  assert.equal(body.querySelector(".g-rtable__c--zero .g-sr-only"), null);
  assert.equal(body.querySelectorAll(".g-rtable__c--strong").length, 1);
  const added = body.querySelector("sup.g-rtable__delta");
  assert.equal(spaced(added.closest("td").textContent), "7, this match +1");
  assert.equal(added.querySelectorAll("sup").length, 0);
  assert.equal(body.querySelectorAll("sup").length, 1, "only the cell with an addition has one");
  // A zero addition is no addition.
  const none = mount(table({ rows: [row("p1", { cells: cells({ 0: { text: "6", delta: 0 } }) })] }));
  assert.equal(none.querySelector("sup"), null);
});

// 2.x's th and td rule held every cell at its top; each kind of cell names its own alignment, so its going moved nothing
// (stage 13, Task 23): the over-heads at the top, as they were, the rest in the middle (a desk's player at the top).
test("every kind of cell sets its own vertical alignment", () => {
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__g", "vertical-align"), ["top"]);
  for (const selector of [".g-rtable__who", ".g-rtable__c", ".g-rtable__h"]) assert.equal(valuesOf(SHEET, selector, "vertical-align")[0], "middle", selector);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__skillrow > td", "vertical-align"), ["top"]);
});

test("the cells of a group carry its class, and a column with none carries no group's", () => {
  const body = mount(table()).querySelector("tbody.g-rtable__player");
  const classes = body.querySelectorAll("tr.g-rtable__row td").map((cell) => cell.getAttribute("class"));
  assert.deepEqual(classes.slice(0, 5), Array(5).fill("g-rtable__c g-rtable__c--stats"));
  // A group's first column after the first group leads it (a desk's gap before it); the last column ends the row.
  assert.equal(classes[5], "g-rtable__c g-rtable__c--career g-rtable__c--desk g-rtable__c--lead");
  assert.equal(classes[6], "g-rtable__c g-rtable__c--career g-rtable__c--desk g-rtable__c--zero");
  assert.equal(classes[7], "g-rtable__c g-rtable__c--spp g-rtable__c--desk g-rtable__c--lead");
  assert.equal(classes[8], "g-rtable__c g-rtable__c--spp g-rtable__c--desk g-rtable__c--last g-rtable__c--strong");
});

test("a desk column is hidden on a phone, and the over-heads are the desk's", () => {
  const fragment = mount(table());
  const deskColumns = COLUMNS.filter((column) => column.desk).map((column) => column.label);
  const heads = fragment.querySelectorAll('thead th[scope="col"].g-rtable__c--desk');
  assert.deepEqual(heads.map((head) => head.textContent), deskColumns);
  const body = fragment.querySelector("tbody.g-rtable__player");
  assert.equal(body.querySelectorAll("tr.g-rtable__row td.g-rtable__c--desk").length, deskColumns.length);
  assert.deepEqual(fragment.querySelectorAll("tfoot td.g-rtable__c--desk").map((cell) => cell.textContent), deskColumns);
  assert.equal(fragment.querySelectorAll('thead th[scope="col"]').length - heads.length, COLUMNS.length - deskColumns.length);
  const { narrow, wide } = parts(SHEET);
  assert.match(narrow, /\.g-rtable__c--desk[^{]*\{[^}]*display:\s*none/);
  assert.match(narrow, /\.g-rtable__groups[^{]*\{[^}]*display:\s*none/);
  // From 901px nothing is hidden but the phone's extra rows, and the skills of a player who has none (DeskRoster.html says nothing of them).
  const hidden = wide.replace(/\.g-rtable__(skillrow|panelrow)[^{]*\{[^}]*\}/g, "").replace(/\.g-rtable__skills:has\(> \.g-skills-none\)\s*\{[^}]*\}/, "");
  assert.ok(!/display:\s*none/.test(hidden), "from 901px nothing but the phone's extra rows is hidden");
});

test("the columns' widths are on the <col>s, because a fixed table takes them from its first row and from 901px that is the row of over-heads", () => {
  const grid = mount(table()).querySelector("table.g-rtable");
  const cols = grid.querySelectorAll("colgroup col");
  assert.deepEqual(cols.map((col) => col.getAttribute("class")), [
    "g-rtable__col--who",
    ...Array(5).fill("g-rtable__col--stats"),
    "g-rtable__col--career g-rtable__col--desk g-rtable__col--lead",
    "g-rtable__col--career g-rtable__col--desk",
    "g-rtable__col--spp g-rtable__col--desk g-rtable__col--lead",
    "g-rtable__col--spp g-rtable__col--desk g-rtable__col--last",
  ]);
  // The same number of columns in every row of the grid: nothing here makes the browser add one.
  assert.equal(cols.length, COLUMNS.length);
  assert.equal(grid.querySelectorAll("thead th").length, COLUMNS.length);
  assert.equal(grid.querySelectorAll("tfoot tr.g-rtable__foot td").length, COLUMNS.length);
  assert.deepEqual(grid.querySelectorAll("tbody tr.g-rtable__row").map((tr) => elements(tr).length), [10, 10]);
  assert.equal(valuesOf(SHEET, ".g-rtable", "table-layout").at(-1), "fixed");
  const { narrow, wide } = parts(SHEET);
  const declared = (css, selector) => [...css.matchAll(new RegExp(`${selector.replace(/\./g, "\\.")}\\s*\\{[^}]*?(?:^|[;\\s])width:\\s*([^;]+);`, "g"))].map((match) => match[1].trim());
  assert.deepEqual(declared(narrow, ".g-rtable__col--stats"), ["36px", "clamp(25px, 7.7vw, 36px)"], "the five characteristics make room for available SPP");
  assert.match(narrow, /\.g-rtable__col--spp:not\(\.g-rtable__col--desk\)\s*\{\s*width: 49px/);
  assert.deepEqual(declared(narrow, ".g-rtable__col--who"), [], "a phone gives the player's column no width of its own");
  // DeskRoster.html: the player takes what the numbers leave (minmax(180px, 1fr)): 32px a characteristic, 36px a count of the
  // career, 44px «Total» and 52px «Avail», a 20px gap before each group after the first (the owner, 2026-11-11: the
  // prototype's 12 ran the groups together), 16px at the row's end.
  assert.deepEqual(
    [".g-rtable__col--who", ".g-rtable__col--stats", ".g-rtable__col--career", ".g-rtable__col--career.g-rtable__col--lead",
      ".g-rtable__col--spp.g-rtable__col--lead", ".g-rtable__col--spp.g-rtable__col--last"].map((selector) => declared(wide, selector)),
    [["auto"], ["32px"], ["36px"], ["56px"], ["64px"], ["68px"]],
  );
  // The player's 180px at the least: the table is never narrower than them and the numbers (180 + 160 + 236 + 64 + 68).
  assert.deepEqual(valuesOf(SHEET, ".g-rtable", "min-width"), ["0", "708px"]);
  // The gap is the same on the cells, the headers, the foot and the over-heads' rules.
  for (const selector of [".g-rtable__c--lead", "th.g-rtable__h.g-rtable__c--lead", ".g-rtable__foot > .g-rtable__h.g-rtable__c--lead"]) {
    assert.deepEqual(valuesOf(SHEET, selector, "padding-left"), ["var(--space-20)"], selector);
  }
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__g--lead .g-rtable__glabel", "margin-left"), ["var(--space-20)"]);
  assert.match(narrow, /\.g-rtable__col--desk[^{]*\{[^}]*display:\s*none/, "a column that is hidden is gone from the grid, its <col> too");
});

test("from 901px the table scrolls inside its frame and the player's column stays", () => {
  assert.ok(valuesOf(SHEET, ".g-rtable-frame", "overflow-x").includes("auto"));
  assert.ok(valuesOf(SHEET, ".g-rtable__who", "position").includes("sticky"));
  assert.ok(valuesOf(SHEET, ".g-rtable__who", "left").includes("0"));
  assert.ok(valuesOf(SHEET, ".g-rtable__who", "background").includes("var(--surface)"));
  const { wide, narrow } = parts(SHEET);
  assert.match(wide, /\.g-rtable-frame\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(wide, /\.g-rtable__who[^{]*\{[^}]*position:\s*sticky/);
  assert.ok(!/\bleft:\s*0/.test(narrow), "a phone's table is the page's width and does not scroll");
  // The chosen row's ring is drawn by its cells (fix round 1): one line through the sticky player cell, which a row's
  // outline would pass under — its top and bottom on every cell, its sides on the first and the last.
  assert.ok(!/is-selected[^{]*\{[^}]*outline:(?!\s*2px solid transparent)/.test(wide), "no visible row outline");
  // Forced colours drop the shadows and the tint; a transparent outline on the cells is drawn there in the system's colour.
  assert.ok(valuesOf(SHEET, ".g-rtable__player.is-selected .g-rtable__row > *", "outline").includes("2px solid transparent"));
  const ring = "inset 0 2px 0 var(--accent-text), inset 0 -2px 0 var(--accent-text)";
  const cells = valuesOf(SHEET, ".g-rtable__player.is-selected .g-rtable__row > *", "box-shadow");
  assert.deepEqual(cells, [ring]);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__player.is-selected .g-rtable__row > :first-child", "box-shadow"), [`inset 2px 0 0 var(--accent-text), ${ring}`]);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__player.is-selected .g-rtable__row > :last-child", "box-shadow"), [`inset -2px 0 0 var(--accent-text), ${ring}`]);
});

test("up to 900px the labels stick under the folded header while the players scroll, the foot's do not", () => {
  const { narrow, wide } = parts(SHEET);
  const head = narrow.match(/\.g-rtable > thead th\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(head, /position:\s*sticky/);
  // The mobile header is 91px folded (shell/frame.css), and it is folded once the page has scrolled this far.
  assert.match(head, /top:\s*91px/);
  assert.match(head, /background:\s*var\(--page\)/);
  // A collapsed border would stay behind with the table: the rule under the labels moves with them.
  assert.match(head, /border-bottom:\s*0/);
  assert.match(head, /box-shadow:\s*inset 0 -1px var\(--line\)/);
  assert.ok(!/tfoot[^{]*\{[^}]*sticky/.test(narrow), "the foot's labels stay at the end of the list");
  assert.ok(!/thead[^{]*\{[^}]*sticky/.test(wide), "a desk's table scrolls in its frame: its head does not stick");
});

test("every number stands centred under its label, on a phone and on a desk, the SPP columns too: one axis for a header and its values (fix round 1)", () => {
  const { narrow, wide } = parts(SHEET);
  // The values: centred; the strong and quiet figures keep it (their font shorthand does not reset text-align).
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__c", "text-align"), ["center"]);
  for (const tone of [".g-rtable__c--strong", ".g-rtable__c--quiet"]) assert.deepEqual(valuesOf(SHEET, tone, "text-align"), [], tone);
  // The labels: a header's button fills its column and centres its words; the arrow takes no width (it hangs under them).
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__h", "text-align"), ["center"]);
  assert.deepEqual(valuesOf(SHEET, ".g-sort", "justify-content"), ["center"]);
  assert.deepEqual(valuesOf(SHEET, ".g-sort__arrow", "position"), ["absolute"]);
  // The SPP pair: «Total» leads its group (the gap is its left padding, on the header and the cells alike), «Avail»
  // ends the row (its 16px end on the header, the cells and the foot alike): both centred in what is left.
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__c--last", "text-align"), ["center"]);
  assert.deepEqual(valuesOf(SHEET, "th.g-rtable__h.g-rtable__c--last", "text-align"), ["center"]);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__c--last", "padding-right"), ["var(--space-16)"]);
  assert.deepEqual(valuesOf(SHEET, "th.g-rtable__h.g-rtable__c--last", "padding-right"), ["var(--space-16)"]);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__c--lead", "padding-left"), ["var(--space-20)"]);
  assert.deepEqual(valuesOf(SHEET, "th.g-rtable__h.g-rtable__c--lead", "padding-left"), ["var(--space-20)"]);
  assert.ok(!/justify-content:\s*flex-(end|start)/.test(wide.replace(/\.g-rtable__h--who \.g-sort\s*\{[^}]*\}/g, "")), "no column but the player's is pushed to an edge");
  assert.ok(!/text-align:\s*(right|left)/.test(narrow + wide), "no number column is aligned to an edge at either width");
});

test("a long position stays whole: on its name's line when it fits, under it when it does not, never cut with «…» (fix round 1)", () => {
  const { wide } = parts(SHEET);
  // A desk's name line wraps between the name and the position (Amazon's «Eagle Warrior Linewoman» is the reference's name).
  assert.match(wide, /\.g-rtable__text\s*\{[^}]*flex-direction:\s*row;[^}]*flex-wrap:\s*wrap;/);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__sub", "overflow-wrap"), ["anywhere"], "a word longer than the cell breaks rather than overflows");
  const sheet = read(SHEET).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.ok(!/text-overflow/.test(sheet), "nothing of the table is cut with an ellipsis");
  for (const selector of [".g-rtable__name", ".g-rtable__sub", ".g-rtable__text"]) {
    assert.ok(!valuesOf(SHEET, selector, "white-space").includes("nowrap"), `${selector} wraps`);
  }
});

test("the focus ring of a head's button is drawn inside it, where the frame cannot clip it", () => {
  assert.deepEqual(valuesOf(SHEET, ".g-sort:focus-visible", "outline-offset"), ["-3px"]);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__toggle:focus-visible", "outline-offset"), ["-3px"]);
  assert.equal(valuesOf(SHEET, ".g-sort:focus-visible", "outline").length, 0, "the ring itself is base.css's");
});

test("a header's button fills its whole column: no padding on the header, so 36px on a phone and 32px on a desk, 44px high", () => {
  assert.deepEqual(valuesOf(SHEET, "th.g-rtable__h", "padding-inline"), ["0"]);
  assert.deepEqual(valuesOf(SHEET, ".g-sort", "width"), ["100%"]);
  assert.deepEqual(valuesOf(SHEET, ".g-sort", "padding"), ["0"]);
  assert.deepEqual(valuesOf(SHEET, ".g-sort", "box-sizing"), ["border-box"]);
  // Nothing after the rule takes the padding back: the player's header (a desk's 12px on the left) is the one exception, with its own, stronger rule.
  const { narrow, wide } = parts(SHEET);
  assert.ok(!/th\.g-rtable__h\s*\{[^}]*padding/.test(narrow + wide));
  assert.match(wide, /th\.g-rtable__h--who,[^{]*\{[^}]*padding-left:\s*var\(--space-16\)/);
  // 44px on a phone; 40px on a desk (D2: a desk's controls are compact, never under 24px), as DeskRoster.html's labels.
  assert.deepEqual(valuesOf(SHEET, ".g-sort", "min-height"), ["var(--size-touch)", "40px"]);
});

test("a strong value keeps its digits tabular after the font shorthand that would reset them", () => {
  const [strong] = blocks(read(SHEET)).filter((block) => block.selectors.includes(".g-rtable__c--strong"));
  assert.ok(strong.body.indexOf("font:") >= 0 && strong.body.indexOf("font:") < strong.body.indexOf("font-variant-numeric: tabular-nums"));
});

test("what a finger presses on a phone is 44px; a desk's is compact and never under 24px (D2, WCAG 2.5.8)", () => {
  const { narrow, wide } = parts(SHEET);
  const base = read(SHEET).replace(/\/\*[\s\S]*?\*\//g, "").replace(wide, "").replace(narrow, "");
  const value = (css, selector, property) => [...css.matchAll(new RegExp(`(?:^|\\})\\s*${selector.replace(/[.()>]/g, "\\$&")}\\s*\\{[^}]*?(?:^|[;\\s])${property}:\\s*([^;]+);`, "g"))].map((match) => match[1].trim());
  assert.deepEqual(value(base, ".g-sort", "min-height"), ["var(--size-touch)"]);
  // The player's button is as wide as its word, not its column: «ИГРОК» alone is 41px.
  assert.deepEqual(value(base, ".g-rtable__h--who .g-sort", "min-width"), ["var(--size-touch)"]);
  assert.deepEqual(value(base, ".g-rtable__toggle", "min-height"), ["var(--size-touch)"]);
  assert.deepEqual(value(base, ".g-rtable__row", "height"), ["var(--size-row)"]);
  assert.deepEqual(value(wide, ".g-sort", "min-height"), ["40px"]);
  assert.deepEqual(value(wide, ".g-rtable__toggle", "min-height"), ["24px"], "the name's line, the badge hung beside it");
  // A skill chip in a desk's row: DeskRoster.html's small chip, 24px at the least.
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__skills .g-skill", "min-height"), ["24px"]);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__skills .g-skill", "font"), ["500 12px/1.2 var(--font-body)"]);
  // A phone's chip is skill-chip.css's own: 44px to a finger (D2), as the opponent's — not Stats.html's 32px.
  assert.ok(!narrow.includes(".g-skill"), "the phone's chips take skill-chip.css's rule");
  const chip = read("src/ui/skill-chip.css");
  const phone = chip.slice(chip.indexOf("@media (max-width: 900px)"));
  assert.match(phone, /\.g-skill\s*\{[^}]*min-height:\s*var\(--size-touch\);/);
  assert.match(phone, /\.g-skill\s*\{[^}]*min-width:\s*var\(--size-touch\);/);
});

test("the sheet sets what the 2.x globals for table, th, td and button would otherwise set", () => {
  for (const [selector, property] of [
    [".g-rtable", "min-width"], [".g-rtable", "font"], [".g-rtable", "text-transform"], [".g-rtable", "letter-spacing"], [".g-rtable", "background"],
    [".g-rtable__c", "border"], [".g-rtable__c", "background"], [".g-rtable__c", "padding"], [".g-rtable__c", "vertical-align"],
    [".g-rtable__h", "border"], [".g-rtable__h", "background"], [".g-rtable__h", "font"], [".g-rtable__h", "text-transform"], [".g-rtable__h", "letter-spacing"],
    [".g-rtable__who", "border"], [".g-rtable__who", "background"], [".g-rtable__who", "font"],
    [".g-sort", "font"], [".g-sort", "text-transform"], [".g-sort", "letter-spacing"], [".g-sort", "border"], [".g-sort", "background"],
    [".g-rtable__toggle", "font"], [".g-rtable__toggle", "border"], [".g-rtable__toggle", "background"], [".g-rtable__toggle", "text-transform"], [".g-rtable__toggle", "letter-spacing"],
  ]) {
    assert.ok(valuesOf(SHEET, selector, property).length, `${selector} sets its ${property}`);
  }
  assert.deepEqual(valuesOf(SHEET, ".g-rtable", "min-width"), ["0", "708px"], "none on a phone; a desk's numbers and 180px for the player");
  assert.deepEqual(valuesOf(SHEET, ".g-rtable", "width"), ["100%"]);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable", "border-collapse"), ["collapse"]);
});

test("only the stage's two breakpoints", () => {
  assert.ok(assertBreakpoints(SHEET).length >= 2);
  assert.ok(!read(SHEET).includes("--focus-ring"));
});

test("the colours of the table are readable in every palette", () => {
  const grounds = ["--page", "--surface", "--surface-2"];
  assertReadable(SHEET, ".g-sort", "color", grounds, 4.5);
  assertReadable(SHEET, ".g-rtable__sub", "color", grounds, 4.5);
  assertReadable(SHEET, ".g-rtable__alert", "color", grounds, 4.5);
  assertReadable(SHEET, "[aria-sort] .g-sort", "color", grounds, 4.5);
  assertReadable(SHEET, ".g-rtable__c--up", "color", grounds, 4.5);
  assertReadable(SHEET, ".g-rtable__c--down", "color", grounds, 4.5);
  assertReadable(SHEET, ".g-rtable__c--strong", "color", grounds, 4.5);
  assertReadable(SHEET, ".g-rtable__delta", "color", grounds, 4.5);
  assertReadable(SHEET, ".g-rtable", "color", grounds, 4.5);
  // A zero is quiet (muted), not faint: --faint is 3.1-3.35:1 on the light palettes, too little for 15px text, and 2.9:1 on an open row's tint.
  assertReadable(SHEET, ".g-rtable__c--zero", "color", grounds, 4.5);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__c--zero", "color"), ["var(--muted)"]);
  assert.ok(!read(SHEET).replace(/\/\*[\s\S]*?\*\//g, "").includes("--faint"), "nothing in the table is faint");
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__player.is-expanded", "background"), ["var(--surface-2)"]);
  // A plain chip is white in the controls' ring: on --surface-2 it melted into the open row and a phone's (the owner, 2026-11-08).
  assert.deepEqual(valuesOf("src/ui/skill-chip.css", ".g-skill", "background"), ["var(--surface)"]);
  assert.deepEqual(valuesOf("src/ui/skill-chip.css", ".g-skill", "box-shadow"), ["inset 0 0 0 1px var(--control-border)"]);
  // The captain's skill is the badge's «C»: its gold and its ink, the same pair in every palette.
  for (const property of ["background", "color"]) {
    assert.deepEqual(valuesOf("src/ui/skill-chip.css", ".g-skill--captain", property), valuesOf("src/ui/number-badge.css", ".g-num__captain", property), property);
  }
  assertReadable("src/ui/skill-chip.css", ".g-skill--captain", "color", ["--crest-gold"], 4.5);
  // The skill's sheet says whose it is in a box coloured as the chip that opened it (the owner, 2026-11-08).
  const BOX = "src/screens/team/roster/sheets.css";
  for (const property of ["background", "color"]) {
    assert.deepEqual(valuesOf(BOX, ".g-roster__from--captain", property), valuesOf("src/ui/skill-chip.css", ".g-skill--captain", property), `captain's ${property}`);
  }
  assert.deepEqual(valuesOf(BOX, ".g-roster__from", "box-shadow"), valuesOf("src/ui/skill-chip.css", ".g-skill", "box-shadow"), "a starting skill's box in the chip's ring");
  // The owner, 2026-11-11: the filled gold read bigger than the ringed chips beside it; the captain's chip, card and box
  // have the gold's darker ring, inset as every chip's, so no size changes.
  const goldRing = ["inset 0 0 0 1px var(--crest-gold-ring)"];
  assert.deepEqual(valuesOf("src/ui/skill-chip.css", ".g-skill--captain", "box-shadow"), goldRing);
  assert.deepEqual(valuesOf("src/ui/skill-chip.css", ".g-skill--card.g-skill--captain", "box-shadow"), goldRing);
  assert.deepEqual(valuesOf(BOX, ".g-roster__from--captain", "box-shadow"), goldRing);
  assert.match(read("src/styles/tokens.css"), /--crest-gold-ring: #[0-9A-F]{6};/);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__player.is-expanded .g-skill:not(.g-skill--gained)", "background"), []);
  // SPP that buy nothing yet: quiet, and readable; the chosen row's tint under the row's words.
  assertReadable(SHEET, ".g-rtable__c--quiet", "color", grounds, 4.5);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__player.is-selected .g-rtable__row > *", "background"), ["var(--accent-tint-soft)"]);
  // The selected row is a desk's, on the frame's --surface.
  assertContrast("--accent-text", ["--surface"], 3, { what: "the selected row's outline" });
});

test("names are text", () => {
  const fragment = mount(renderRosterTable({
    label: HOSTILE,
    columns: COLUMNS.map((column, index) => (index === 1 ? { ...column, label: HOSTILE, name: HOSTILE } : column)),
    groups: [{ label: HOSTILE, span: 5 }, { label: "Career", span: 2 }, { label: "SPP", span: 2 }],
    rows: [row("<b>", { name: HOSTILE, sub: HOSTILE, cells: cells({ 0: { text: HOSTILE, note: HOSTILE } }), expanded: true, panelHtml: "<span>panel</span>" })],
  }));
  assert.equal(fragment.querySelector("img"), null);
  assert.equal(fragment.querySelector("table").getAttribute("aria-label"), HOSTILE);
  assert.equal(fragment.querySelector(".g-rtable__name").textContent, HOSTILE);
  assert.equal(fragment.querySelector(".g-rtable__sub").textContent, HOSTILE);
  assert.equal(fragment.querySelector('[data-sort-key="ma"]').getAttribute("aria-label"), HOSTILE);
  assert.equal(fragment.querySelector('[data-sort-key="ma"]').textContent, HOSTILE);
  assert.equal(fragment.querySelectorAll(".g-rtable__groups td")[1].textContent, HOSTILE);
  assert.equal(fragment.querySelectorAll("tfoot td")[1].textContent, HOSTILE);
  assert.equal(fragment.querySelector("tr.g-rtable__row td").textContent, `${HOSTILE} ${HOSTILE}`);
  assert.equal(fragment.querySelector("tbody").getAttribute("data-key"), "<b>");
  assert.equal(fragment.querySelector(".g-rtable__toggle").getAttribute("data-row-key"), "<b>");
  assert.equal(fragment.querySelector("b"), null);
  assertCspSafe(fragment);
});

test("a table that would draw wrong refuses", () => {
  assert.throws(() => table({ label: "" }), /label/);
  assert.throws(() => renderRosterTable({ columns: COLUMNS, rows: [] }), /label/);
  assert.throws(() => table({ rows: [row("p1", { cells: cells().slice(1) })] }), /p1.*8.*9/);
  assert.throws(() => table({ rows: [row("p1", { cells: [...cells(), { text: "1" }] })] }), /p1.*10.*9/);
  assert.throws(() => table({ rows: [row("p1"), row("p1")] }), /p1/);
  assert.throws(() => table({ rows: [row("")] }), /key/);
  assert.throws(() => table({ columns: [] }), /column/);
  assert.throws(() => table({ columns: COLUMNS.map((column, index) => (index === 1 ? { ...column, group: "extra" } : column)) }), /extra/);
  assert.throws(() => table({ rows: [row("p1", { cells: cells({ 0: { text: "6", tone: "loud" } }) })] }), /loud/);
  assert.throws(() => table({ columns: COLUMNS.map((column, index) => (index === 1 ? { key: column.key, label: column.label } : column)) }), /column "ma" has no group/);
  assert.throws(() => table({ columns: COLUMNS.map((column, index) => (index === 1 ? { ...column, group: "" } : column)) }), /group/);
  assert.throws(() => table({ sort: { key: "ag", dir: "sideways" } }), /sideways/);
  // A word every object has is no direction either.
  assert.throws(() => table({ sort: { key: "ag", dir: "toString" } }), /toString/);
  assert.throws(() => table({ sort: { key: "ag", dir: "constructor" } }), /constructor/);
  assert.throws(() => table({ groups: [{ label: "Characteristics", span: 5 }] }), /group/);
  assert.throws(() => table({ groups: [{ label: "x", span: 0 }, { label: "y", span: 9 }] }), /group/);
  assert.throws(() => table({ rows: [row("p1", { badgeHtml: undefined })] }), /badge/);
  // No players is a table with a head: the screen says what it means.
  const empty = mount(table({ rows: [] }));
  assert.equal(empty.querySelectorAll("tbody").length, 0);
  assert.ok(empty.querySelector("thead"));
});

// The owner, 2026-11-11: another coach's team draws the same table, to read only.
test("a still row is read, not pressed: no button, nothing reported; it cannot also open, choose or move", () => {
  const fragment = mount(table({ rows: [row("p1", { still: true }), row("p2", { name: "Brug" })] }));
  const [still, live] = fragment.querySelectorAll("tbody.g-rtable__player");
  assert.ok(still.classList.contains("g-rtable__player--still"));
  assert.equal(still.querySelector("th .g-rtable__toggle").tagName, "SPAN", "the name is text; his skill chips stay buttons, they open the skill");
  assert.equal(still.querySelector("[data-row-key]") === null, true);
  assert.equal(spaced(still.querySelector("th .g-rtable__name").textContent), "Grak");
  assert.ok(live.querySelector("th button.g-rtable__toggle"));
  const toggled = [];
  const off = wireRosterTable(fragment, { onToggle: (key) => toggled.push(key) });
  fireEvent(still.querySelector(".g-rtable__c"), "click");
  fireEvent(live.querySelector(".g-rtable__c"), "click");
  off();
  assert.deepEqual(toggled, ["p2"]);
  for (const extra of [{ controls: "aside" }, { expanded: true }, { selected: true }, { reorderIndex: 0 }]) {
    assert.throws(() => table({ rows: [row("p1", { still: true, ...extra })] }), /still/, JSON.stringify(extra));
  }
  assertStyled(fragment, ...SHEETS);
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__player--still > .g-rtable__row", "cursor"), ["auto"]);
});

// The owner, 2026-11-11: a head of unsorted columns lost the button's box, and its labels ran together.
test("a column that is not sorted keeps the button's box for its label: the same width, height and centre", () => {
  const fragment = mount(table({ columns: COLUMNS.map((column) => ({ ...column, sortable: false })) }));
  const heads = fragment.querySelectorAll('thead th[scope="col"]');
  assert.equal(fragment.querySelector("thead button"), null);
  assert.deepEqual(heads.map((head) => head.querySelector("span.g-sort.g-sort--label")?.textContent), COLUMNS.map((column) => column.label));
  assertStyled(fragment, ...SHEETS);
  assert.deepEqual(valuesOf(SHEET, ".g-sort--label", "cursor"), ["auto"]);
  // The box is `.g-sort`'s, for a button and a label alike: no rule of it may be a button's alone.
  assert.deepEqual(valuesOf(SHEET, ".g-sort", "width"), ["100%"]);
  assert.deepEqual(valuesOf(SHEET, ".g-sort", "min-height"), ["var(--size-touch)", "40px"]);
  assert.deepEqual(valuesOf(SHEET, ".g-sort", "justify-content"), ["center"]);
  assert.doesNotMatch(read(SHEET), /button\.g-sort/);
});

test("on a phone the row of chips stands 8px under the position; a desk's chips under the name keep their 4px", () => {
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__who", "padding")[0], "var(--space-4) var(--space-8) var(--space-4) 0", "the name cell's 4px under the position");
  assert.match(mediaText(SHEET, "max-width: 900px"), /\.g-rtable__skillrow > td\s*\{\s*padding:\s*var\(--space-4\) 0 var\(--space-10\) 46px;/, "and 4px more over the chips");
  assert.deepEqual(valuesOf(SHEET, ".g-rtable__skills", "padding"), ["0 0 var(--space-6) 46px", "var(--space-4) 0 0 48px"]);
});
