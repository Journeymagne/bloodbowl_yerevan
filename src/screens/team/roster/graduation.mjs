import { escapeHtml as esc, listenerGroup } from "../../../core/dom.mjs";
import { t } from "../../../core/i18n.mjs";
import { formatMoney } from "../../../core/format.mjs";
import { state } from "../../../core/state.mjs";
import { toast } from "../../../components/toast.mjs";
import { adminRequest } from "../../../data/admin.mjs";
import { renderButton } from "../../../ui/button.mjs";
import { renderCallout } from "../../../ui/callout.mjs";
import { renderTextField } from "../../../ui/text-field.mjs";
import { seasonHoldMarkup } from "../season-hold.mjs";
import { PURPOSE_OF, soleSkill } from "./roll-view.mjs";

const pending = (club, id) => club?.progress.waiting?.find(roll => roll.playerId === id);

export async function readClosing(team) {
  const query = new URLSearchParams({ id: team.heldSeasonId, mode: "club", team: team.id });
  const { answer, refusal } = await adminRequest("/api/seasons?" + query);
  if (!answer?.club) return { error: refusal || t("request.noAnswer") };
  const { club, admin } = answer;
  if (!["grading", "ready"].includes(club.status)) return { error: t("error.SEASON_CHANGED") };
  return { closing: { ...club, admin } };
}

function prizeForm(type, value, max, reason = "") {
  const label = type === "deposit" ? t("wrap.toSafe") : t("wrap.amount");
  return `<form data-prize="${type}"><label>${esc(label)}
    <input type="number" inputmode="numeric" name="amount" min="0" max="${max}" value="${value}" required></label>
    ${reason}${renderButton({ type: "submit", label: t(`wrap.${type}`) })}</form>`;
}

export function graduationNotice(screen) {
  const c = screen.closing;
  if (!c) return seasonHoldMarkup(screen.team);
  const ready = c.status === "ready";
  const action = ready ? "unlock" : "ready";
  const title = ready ? t("wrap.ready") : t("wrap.grading");
  const note = renderCallout({ title, sub: t(ready ? "wrap.waiting" : c.admin ? "graduation.adminHint" : "graduation.hint"),
    actionHtml: renderButton({ label: t(`wrap.${action}`), kind: ready ? "outline" : "primary", data: { graduation: action } }) });
  const summary = t("wrap.prize") + " · " + formatMoney(c.prize) + " · " + t("wrap.money",
    { cash: formatMoney(c.roster.treasury), safe: formatMoney(c.roster.coachesSafe) });
  if (ready) return note + `<small>${esc(summary)}</small>`;
  const override = c.admin ? prizeForm("prize", c.prize, 100000,
    renderTextField({ id: "prize-reason", name: "reason", label: t("wrap.reason"), required: true })) : "";
  return note + `<details class="g-graduation"><summary>${esc(summary)}</summary>
    <p>${esc(t("wrap.depositHint"))}</p>${prizeForm("deposit", c.deposit, c.prize)}${override}</details>`;
}

// Read the book again after each write. The ordinary roster queue must never
// persist this working copy, even if the coach leaves while a roll is pending.
export async function saveClosing(saving, action) {
  const { visit, teamId } = saving;
  const c = visit.closing;
  if (!c || visit.graduating) throw new Error(t("administration.writing"));
  visit.graduating = true;
  try {
    const body = { ...action, seasonId: c.source, teamId, revision: c.revision };
    const result = await adminRequest("/api/seasons", { method: "POST", body });
    if (result.answer || result.unknown || result.code === "SEASON_CHANGED") {
      const latest = await readClosing(visit.team);
      if (latest.error) throw new Error(latest.error);
      visit.closing = latest.closing;
      const listed = state.myTeams.items.find(team => team.id === teamId);
      if (listed?.heldSeasonId === c.source) listed.heldPhase = latest.closing.status;
      state.season.loaded = false;
    }
    if (!result.answer) throw new Error(result.refusal);
    return visit.closing;
  } finally {
    visit.graduating = false;
  }
}

export function wireGraduation(root, saving) {
  const events = listenerGroup(root);
  async function update(action) {
    if (saving.visit.graduating) return;
    try { await saveClosing(saving, action); }
    catch (error) { toast(error.message, { tone: "error" }); }
    saving.draw();
  }
  events.on("click", "[data-graduation]", (_, button) => {
    const type = button.dataset.graduation;
    const input = root.querySelector('[data-prize="deposit"] input');
    if (type === "ready" && input && input.valueAsNumber !== saving.visit.closing.deposit) {
      input.closest("details").open = true;
      input.setCustomValidity(t("wrap.unsaved"));
      input.reportValidity();
      input.addEventListener("input", () => input.setCustomValidity(""), { once: true });
      return;
    }
    return update({ type });
  });
  events.on("submit", "[data-prize]", (event, form) => {
    event.preventDefault();
    const { amount, reason } = form.elements;
    return update({ type: form.dataset.prize, amount: amount.valueAsNumber, reason: reason?.value });
  });
  return events.release;
}

export function resumeGraduation(sheet, club, line) {
  const roll = pending(club, line.id);
  if (!roll || sheet.roll || sheet.step === "done" || sheet.asking) return;
  sheet.waiting = roll.purpose;
  if (PURPOSE_OF[sheet.type] !== roll.purpose) return;
  Object.assign(sheet, { roll, via: "site", waiting: "" }, sheet.type === "stat"
    ? { step: "stat", face: roll.result.roll }
    : { step: "skill", category: roll.params.category, skill: soleSkill(roll) });
}

export function graduationActions(saving, lent) {
  const { visit } = saving;
  async function ask(line, { purpose, category }) {
    try {
      const club = await saveClosing(saving, { type: "grad-roll", playerId: line.id, purpose, category });
      return { roll: pending(club, line.id) };
    } catch (error) { return { refusal: error.message }; }
  }
  async function take(line, { type, grant, roll, favouredRoll, favouredSkill }) {
    const { category, marks, face } = visit.sheet;
    const table = roll?.via === "table" ? { category, marks, face } : {};
    try {
      const club = await saveClosing(saving, { type: "grad-take", playerId: line.id, advancementType: type, grant, roll,
        ...table, favouredRoll, favouredSkill });
      return { ok: true, ...club.progress.taken.at(-1) };
    } catch (error) { return { refusal: error.message }; }
  }
  // Handlers are installed before the roster arrives.
  return { ...lent,
    get ask() { return visit.closing ? ask : undefined; },
    get take() { return visit.closing ? take : undefined; },
    get bind() { return visit.closing ? () => ({ refusal: t("after.bindLater") }) : undefined; },
  };
}
