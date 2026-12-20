import assert from "node:assert/strict";
import test from "node:test";
import { fireEvent } from "./helpers/fake-dom.mjs";
import { mount } from "./helpers/ui.mjs";
import { withoutTimers } from "./helpers/without-timers.mjs";
import { randomPicks, wireAutoRolls, withAutoRoll } from "../src/ui/auto-roll.mjs";
import { wireRadioGroups } from "../src/ui/choice.mjs";
import { facesMarkup } from "../src/screens/matches/post-steps.mjs";

test("each die changes only its own radio group, leaving manual selection and locked fields intact", async () => {
  await withoutTimers(async () => {
    const field = (sides, closed = false) => facesMarkup({
      name: `D${sides}`, faces: Array.from({ length: sides }, (_, i) => i + 1), data: "data-test", closed,
    });
    const root = mount(field(3) + field(6) + field(3, true));
    const changes = [];
    const off = wireAutoRolls(root, () => 0.99);
    wireRadioGroups(root, { group: "[data-test]", item: "[data-die]", attribute: "data-die", onChange: value => changes.push(value) });
    for (const item of root.querySelectorAll("[data-die]")) item.click = () => fireEvent(item, "click");
    const buttons = root.querySelectorAll("[data-auto-roll]");
    assert.equal(buttons.length, 2);
    for (const button of buttons) fireEvent(button, "click");
    fireEvent(root.querySelector('[data-die="2"]'), "click");
    assert.deepEqual(changes, ["3", "6", "2"]);
    off();
    fireEvent(buttons[0], "click");
    assert.deepEqual(changes, ["3", "6", "2"]);
  });
});

test("every D16 casualty and D6 reduction face maps to the proper option regardless of display order", async () => {
  await withoutTimers(async () => {
    function check(die, attr, table) {
      const fields = [...new Set(table)].reverse().map(value => `<button role="radio" ${attr}="${value}"></button>`).join("");
      const root = mount(withAutoRoll(fields, die, "Injury"));
      const results = [];
      for (const item of root.querySelectorAll("[role]")) item.click = () => results.push(item.getAttribute(attr));
      const off = wireAutoRolls(root, () => (results.length + 0.5) / table.length);
      for (let i = 0; i < table.length; i++) fireEvent(root.querySelector("[data-auto-roll]"), "click");
      assert.deepEqual(results, table);
      off();
    }
    const outcomes = [...Array(8).fill("badly-hurt"), "miss", "miss", "niggling", "niggling", "lasting", "lasting", "dead", "dead"];
    for (const attr of ["data-code", "data-option-value"]) check("injury", attr, outcomes);
    for (const attr of ["data-stat", "data-chip-value"]) check("stat", attr, ["ar", "ar", "ma", "pa", "ag", "st"]);
  });
});

test("random targets and skills are distinct, including short lists", () => {
  assert.deepEqual(randomPicks(["a", "b", "c"], 2, () => 0), ["a", "b"]);
  assert.deepEqual(randomPicks(["a"], 2), ["a"]);
  assert.deepEqual(randomPicks([], 3), []);
});
