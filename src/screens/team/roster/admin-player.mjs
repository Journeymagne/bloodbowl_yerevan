import { escapeHtml } from "../../../core/dom.mjs";
import { t } from "../../../core/i18n.mjs";
import { playerCurrentCost } from "../../../domain/roster/costs.mjs";
import { canonicalSkillName, skillNamesForPlayer } from "../../../domain/roster/players.mjs";
import { renderTextField } from "../../../ui/text-field.mjs";

// A commissioner may also be editing their own club from the ordinary roster.
export const adminEditor = screen => screen.closing ? screen.closing.admin : screen.admin;

export function adminForm(player) {
  const edit = player.adminEdit;
  return { add: edit?.add ?? [], remove: edit?.remove ?? [], price: String(edit?.value ?? "") };
}

function choices(data) {
  return (data?.pages ?? []).filter(page => /^(skills|traits)\//.test(page.slug)).map(page => page.title).sort();
}

// A starting skill or a recorded advancement can be restored without replaying a roll.
export function changeAdminForm({ admin }, { where, stored, row }, action, value) {
  if (!adminEditor(where) || !admin) return null;
  if (action === "price") return { ...admin, price: value };
  const own = skillNamesForPlayer(row, { ...stored, adminEdit: undefined });
  const { add, remove } = admin;
  if (add.includes(value)) return { ...admin, add: add.filter(skill => skill !== value) };
  if (remove.includes(value)) return { ...admin, remove: remove.filter(skill => skill !== value) };
  if (own.includes(value)) return { ...admin, remove: [...remove, value] };
  return value ? { ...admin, add: [...add, value] } : null;
}

export function adminPlayerMarkup(screen, { row, before, after }, admin, invalid) {
  if (!adminEditor(screen) || !admin) return "";
  const { price, add, remove } = admin;
  const own = skillNamesForPlayer(row, { ...before, adminEdit: undefined });
  const names = [...new Set([...own, ...add, ...remove])];
  const held = new Set(names.map(canonicalSkillName));
  const skills = names.map(name => {
    const off = remove.includes(name);
    return `<div class="g-player-fix__row"><span class="g-player-fix__name">${off ? "<del>" : ""}${escapeHtml(name)}${off ? "</del>" : ""}</span>`
      + `<button type="button" class="g-player-fix__toggle" data-admin-skill="${escapeHtml(name)}" aria-pressed="${off}">${escapeHtml(t(off ? "teamPlayer.admin.restore" : "teamPlayer.fix.remove"))}</button></div>`;
  }).join("");
  const options = choices(screen.data).filter(name => !held.has(canonicalSkillName(name)))
    .map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
  const addLabel = escapeHtml(t("teamPlayer.admin.add"));
  const calculated = playerCurrentCost(row, { ...after, adminEdit: { add, remove } });
  const value = renderTextField({ id: "admin-player-price", name: "price", label: t("teamPlayer.admin.value"),
    inputmode: "decimal", value: price, placeholder: String(calculated), error: invalid ? t("teamPlayer.admin.invalid") : "", autocomplete: "off" });
  const reset = price ? `<button type="button" class="g-link-btn" data-admin-price-auto>${escapeHtml(t("teamPlayer.admin.auto"))}</button>` : "";
  return `<section class="g-player-fix__block">${value}${reset}<p class="g-player-fix__note">${escapeHtml(t("teamPlayer.admin.note"))}</p></section>`
    + `<section class="g-player-fix__block"><h3 class="g-player-fix__title">${escapeHtml(t("teamPlayer.admin.skills"))}</h3>${skills}`
    + `<select id="admin-player-add" class="g-field__input" aria-label="${addLabel}"><option value="">${addLabel}</option>${options}</select></section>`;
}
