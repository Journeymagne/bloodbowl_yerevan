/** Editable tabletop fields. Recorded site rolls use their own server actions. */
import { delegate, escapeHtml } from "../core/dom.mjs";
import { t } from "../core/i18n.mjs";
import { toast } from "../components/toast.mjs";
import { CASUALTY_D16, LASTING_D6 } from "../domain/post-match/rules.mjs";
import { renderButton } from "./button.mjs";

const tables = { injury: CASUALTY_D16, stat: LASTING_D6 };

/** A separate button outside the radio group or label, with the field's name for accessibility. */
export function withAutoRoll(field, die, label, closed = false, countField = "") {
  if (!die || closed) return field;
  const sides = tables[die]?.length ?? Number(die);
  const action = renderButton({
    label: sides ? t("ui.die.auto", { type: `D${sides}` }) : t("ui.die.pick"),
    data: { autoRoll: die, ...(countField ? { rollCount: countField } : {}) },
  });
  return `<div class="g-auto-roll" role="group" aria-label="${escapeHtml(label)}">${field}${action}</div>`;
}

/** Sample without replacement, including the case of only one eligible skill. */
export function randomPicks(items, count, random = Math.random) {
  const pool = [...items], picks = [];
  while (picks.length < count && pool.length) picks.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  return picks;
}

function pickOptions(select, button, random) {
  if (select.disabled) return;
  const pool = [...select.options].filter(option => option.value && !option.disabled);
  if (!pool.length) return;
  const count = select.multiple && select.form.elements.namedItem(button.getAttribute("data-roll-count"));
  if (count && !count.value) count.value = String(1 + Math.floor(random() * 3));
  const selected = randomPicks(pool, count ? Number(count.value) : 1, random);
  for (const option of select.options) option.selected = selected.includes(option);
  const sides = Number(button.getAttribute("data-auto-roll"));
  select.dispatchEvent(new Event("change", { bubbles: true }));
  if (sides) toast(t("ui.die.rolled", { type: `D${sides}`, value: selected[0].value }));
}

/** Use the field's ordinary click/change path, including validation, saves and dependent choices. */
export function wireAutoRolls(root, random = Math.random) {
  return delegate(root, "click", "[data-auto-roll]", (_, button) => {
    const field = button.closest(".g-auto-roll");
    const die = button.getAttribute("data-auto-roll");
    if (!field || button.disabled) return;
    const select = field.querySelector("select");
    if (select) return pickOptions(select, button, random);
    const radios = [...field.querySelectorAll('[role="radio"]')];
    if (die === "skill") {
      const open = radios.filter(item => item.getAttribute("aria-disabled") !== "true" && item.getAttribute("data-favoured-skill") !== "none");
      return randomPicks(open, 1, random)[0]?.click();
    }
    const table = tables[die], sides = table?.length ?? Number(die);
    const face = 1 + Math.floor(random() * sides);
    const item = table ? radios.find(radio => ["data-code", "data-option-value", "data-stat", "data-chip-value"]
      .some(key => radio.getAttribute(key) === table[face - 1])) : radios[face - 1];
    if (!item || item.disabled || item.getAttribute("aria-disabled") === "true") return;
    item.click();
    toast(t("ui.die.rolled", { type: `D${sides}`, value: face }));
  });
}
