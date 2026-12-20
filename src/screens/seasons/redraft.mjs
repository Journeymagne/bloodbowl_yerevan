import { listenerGroup, escapeHtml as esc } from "../../core/dom.mjs";
import { formatMoney } from "../../core/format.mjs";
import { getLocale, t } from "../../core/i18n.mjs";
import { playerProfile } from "../../domain/match/roster.mjs";
import { builderStaffMaximums, extendedContractCost, rosterSizeLimits } from "../../domain/league-rules.mjs";
import { hasReturningCaptain, redraftTotals, safeLimit } from "../../domain/redraft.mjs";
import { BUILD_STAFF_KEYS, staffAvailable } from "../../domain/roster/build.mjs";
import { staffUnitCost } from "../../domain/roster/costs.mjs";
import { playerInjuries } from "../../domain/roster/edits.mjs";
import { playerAdvancementLevel, playerAvailableSpp } from "../../domain/roster/progression.mjs";
import { costToNumber, rosterMax, rowCost, rowsForTeam } from "../../domain/roster/values.mjs";
import { renderButton } from "../../ui/button.mjs";
import { renderDie } from "../../ui/die.mjs";
import { renderKpiGrid } from "../../ui/kpi-tile.mjs";
import { renderStepDots } from "../../ui/progress-dots.mjs";
import { renderResourceCounter, wireResourceCounters } from "../../ui/resource-counter.mjs";
import { positionStatsLine } from "../../ui/stat-strip.mjs";

const stages = ["overview", "heal", "retain", "fans", "build", "summary"];
const words = (key, params) => esc(t(key, params));
const text = (key, params) => `<p>${words(key, params)}</p>`;
const action = (label, type, fields = {}, disabled = false, kind = "outline") =>
  renderButton({ label, data: { rd: JSON.stringify({ type, ...fields }) }, disabled, kind });
const next = (disabled = false) => action(t("after.step.next"), "rd-next", {}, disabled, "primary");
const name = p => `#${esc(p.number)} ${esc(p.name)}`;
// A sale or price correction may leave individual gold in the treasury.
const money = amount => !Number.isFinite(amount) || Number.isInteger(amount * 10) ? formatMoney(amount)
  : `${amount.toLocaleString(getLocale(), { maximumFractionDigits: 3 })}k`;

function overview({ draft, available, roster }) {
  return text("rd.intro") + renderKpiGrid([
    { label: t("newTeam.players"), value: roster.players.length },
    { label: t("after.treasury"), value: money(roster.treasury) },
    { label: t("rd.checks"), value: draft.heal.length },
    { label: t("rd.safeMax"), value: money(safeLimit(available)) },
  ], { row: true }) + text("rd.reset") + text("rd.formula") + next();
}

function checkLabel(check) {
  if (check.kind === "fan") return words("rd.level", { level: check.level });
  if (check.kind === "hatred") return words("rd.hatred", { keyword: check.keyword });
  const injury = check.stat ? words("rd.injury", { stat: t(`stats.${check.stat}`) }) : words("teamPlayer.fix.niggling");
  return check.bonus ? `${injury} · ${words("rd.bonus")}` : injury;
}

function outcome(check) {
  if (check.kind === "fan") return check.value <= 2 ? t("rd.fanLost") : t("rd.noLoss");
  if (check.value + check.bonus < 4) return t("rd.unchanged");
  if (check.kind === "hatred") return t("rd.forgotten");
  return check.stat ? t("rd.restored") : t("rd.healed");
}

function diceRows(roster, checks) {
  return checks.map((check, index) => {
    const player = roster.players.find(p => p.id === check.id);
    const result = check.value
      ? `<div><strong>${esc(outcome(check))}</strong><small>${check.source === "site" ? words("gettingEven.site") : words("gettingEven.table")}</small></div>`
      : `<div class="rd-actions">${action(t("gettingEven.roll"), "rd-roll", { index })}
          <details><summary>${words("gettingEven.enterTable")}</summary><div class="rd-actions">${[1, 2, 3, 4, 5, 6]
            .map(value => action(String(value), "rd-roll", { index, value })).join("")}</div></details></div>`;
    return `<div class="rd-row"><div class="rd-actions">${renderDie({ type: "D6", value: check.value })}
      <div><strong>${name(player)}</strong><small>${checkLabel(check)}</small></div></div>${result}</div>`;
  }).join("");
}

function rolls({ roster, draft }) {
  const fans = draft.stage === "fans";
  const checks = draft[draft.stage];
  const pending = checks.filter(c => !c.value).length;
  const lost = checks.filter(c => 2 >= c.value).length;
  const score = fans ? text("rd.fanCount", { start: roster.dedicatedFans, now: Math.max(0, roster.dedicatedFans - lost) }) : "";
  return (fans ? text("rd.fanRule") : text("rd.healRule")) + score
    + (checks.length ? text("rd.permanent") : text("rd.noChecks"))
    + (pending ? action(t("rd.rollAll", { count: pending }), "rd-roll-all", {}, false, "primary") : "")
    + diceRows(roster, checks) + next(Boolean(pending));
}

function budget({ draft, available }, totals) {
  const max = safeLimit(available);
  const editing = draft.stage !== "summary";
  const safe = editing && (max || draft.safe)
    ? `<div class="rd-actions"><label>${words("rd.fromSafe", { max: money(max) })}
       <input type="number" inputmode="numeric" min="0" max="${esc(max)}" step="1" required value="${esc(draft.safe)}" data-rd-safe></label>
       ${action(t("common.save"), "rd-safe")}</div>` : "";
  return renderKpiGrid([
    { label: t("newTeam.budget"), value: money(totals.budget) },
    { label: t("newTeam.spent"), value: money(totals.spent) },
    { label: t("after.treasury"), value: money(totals.left), accent: true },
    { label: t("newTeam.players"), value: totals.costs.playersCount, rest: `/ ${rosterSizeLimits.max}` },
  ], { row: true }) + text("rd.breakdown", { base: money(totals.base), safe: money(draft.safe) }) + safe;
}

function players({ race, draft, roster }) {
  const selecting = draft.stage === "retain";
  const building = draft.stage === "build";
  const fixedCaptain = hasReturningCaptain(roster, draft.keep);
  return draft.team.players.map(player => {
    const { id } = player;
    const row = rowsForTeam(race)[player.rowIndex];
    const { skills, stats: values, value: price } = playerProfile({ ...player, row });
    const injuries = playerInjuries(player);
    const details = [row.position, ...skills,
      ...(injuries.niggling ? [t("teamPlayer.niggling", { count: injuries.niggling })] : []),
      ...injuries.lasting.map(({ stat, count }) => `${t(`stats.${stat}`)} −${count}`)];
    const retained = draft.keep.includes(id);
    const buttons = [];
    if (selecting) buttons.push(action(retained ? t("rd.release") : t("rd.keep"), "rd-keep", { id }));
    if (building && !fixedCaptain && !player.isCaptain) buttons.push(action(t("rd.captain"), "rd-captain", { id }));
    if (building && !retained) buttons.push(action(t("prep.roster.remove"), "rd-drop", { id }));
    const stats = words("rd.experience", { spp: playerAvailableSpp(race, player), count: playerAdvancementLevel(player),
      fee: money((player.extendedContracts ?? 0) * extendedContractCost) });
    return `<div class="rd-row${retained ? " rd-row--kept" : ""}"><div><strong>${name(player)}</strong>
      ${player.isCaptain ? words("roster.captain") : ""}<small>${esc(details.join(" · "))}</small>
      ${values.ma ? `<small>${esc(positionStatsLine(values))}</small>` : ""}<small>${stats}</small></div>
      <div class="rd-actions"><b>${money(price)}</b>${buttons.join("")}</div></div>`;
  }).join("");
}

function contracts(context, totals) {
  const allowed = totals.left >= totals.minimum;
  const all = context.draft.keep.length === context.draft.team.players.length;
  return text("rd.fees") + action(all ? t("rd.clear") : t("rd.all"), "rd-keep-all") + players(context)
    + text("rd.reserve", { count: context.draft.keep.length, cost: money(totals.minimum), rolls: totals.rolls })
    + (allowed ? "" : text("error.RD_BUDGET")) + text("rd.irreversible")
    + action(t("rd.lock"), "rd-lock", {}, !allowed, "primary");
}

function purchases({ race, draft, trophy }) {
  const team = draft.team;
  const hires = rowsForTeam(race).map((row, rowIndex) => {
    const count = team.roster[rowIndex] ?? 0;
    const max = rosterMax(row.qty);
    return `<div class="rd-row"><div><strong>${esc(row.position)}</strong><small>${esc(count)} / ${esc(max)} · ${esc(row.skills?.join(", "))}</small>
      ${row.ma ? `<small>${esc(positionStatsLine(row))}</small>` : ""}</div>
      ${action(`${t("after.hire")} · ${money(costToNumber(rowCost(row)))}`, "rd-hire", { rowIndex },
        count >= max || team.players.length >= rosterSizeLimits.max)}</div>`;
  }).join("");
  const staff = BUILD_STAFF_KEYS.filter(key => key !== "dedicatedFans" && staffAvailable(race, key))
    .map(key => renderResourceCounter({ key, name: t(`savedRoster.${key}`), note: money(staffUnitCost(race, key)), value: team[key],
      decDisabled: team[key] <= (trophy && key === "startingRerolls" ? 1 : 0),
      incBlockedReason: team[key] >= builderStaffMaximums[key] ? t("prep.ind.limit") : "" })).join("");
  return `<div class="rd-shop"><section><h3>${words("teamRoster.hire.title")}</h3>${hires}</section>
    <section><h3>${words("newTeam.staff")}</h3>${staff}</section></div>`;
}

function build(context, totals) {
  const warnings = totals.violations.map(v => text(`validation.${v.code}`, v.params));
  if (!totals.captain) warnings.push(text("error.POST_CAPTAIN"));
  if (totals.left < 0) warnings.push(text("error.RD_BUDGET"));
  return purchases(context) + `<h3>${words("newTeam.players")}</h3>` + players(context) + warnings.join("") + next(!totals.ready);
}

function summary(context, totals) {
  const { draft, roster } = context;
  const staff = BUILD_STAFF_KEYS.filter(key => draft.team[key] > 0)
    .map(key => `${words(`savedRoster.${key}`)} × ${esc(draft.team[key])}`).join(" · ");
  const out = roster.players.filter(p => !draft.keep.includes(p.id)).map(name).join(", ");
  const checks = [...draft.heal, ...draft.fans];
  return `<p>${words("teamOverview.tile.value")} · <strong>${money(totals.costs.total)}</strong></p><p>${staff}</p>`
    + players(context) + (out ? `<p><strong>${words("rd.departures")}</strong> · ${out}</p>` : "")
    + (checks.length ? `<details><summary>${words("rd.results")}</summary>${diceRows(roster, checks)}</details>` : "")
    + text("rd.confirmNote") + `<div class="rd-actions">${action(t("common.back"), "rd-back")}
      ${action(t("rd.confirm"), "rd-register", {}, false, "primary")}</div>`;
}

export function redraftMarkup(context) {
  const { draft, trophy } = context;
  const step = stages.indexOf(draft.stage) + 1;
  const head = `<header class="rd-row"><h2>${words(`rd.${draft.stage}`)}</h2>${renderStepDots({ current: step, total: stages.length })}</header>`;
  let content;
  if (draft.stage === "overview") content = overview(context);
  else if (["heal", "fans"].includes(draft.stage)) content = rolls(context);
  else {
    const totals = redraftTotals(context);
    content = budget(context, totals) + (trophy ? text("rd.trophy") : "")
      + ({ retain: contracts, build, summary })[draft.stage](context, totals);
  }
  return `<section class="rd" data-rd-stage="${esc(draft.stage)}">${head}${content}</section>`;
}

export function wireRedraft(root, send) {
  const group = listenerGroup(root);
  let busy = false;
  async function submit(command) {
    if (busy) return;
    const field = root.querySelector("[data-rd-safe]");
    if (field && command.type !== "rd-safe" && field.value !== field.getAttribute("value")) {
      field.setCustomValidity(t("rd.saveFirst"));
      field.reportValidity();
      return;
    }
    busy = true;
    try { await send(command); }
    finally { busy = false; }
  }
  group.on("input", "[data-rd-safe]", (_, input) => input.setCustomValidity(""));
  group.on("keydown", "[data-rd-safe]", (event, input) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    input.setCustomValidity("");
    if (input.reportValidity()) submit({ type: "rd-safe", amount: input.valueAsNumber });
  });
  group.on("click", "[data-rd]", (_, button) => {
    if (button.disabled) return;
    const command = JSON.parse(button.getAttribute("data-rd"));
    if (command.type === "rd-safe") {
      const field = button.closest(".rd").querySelector("[data-rd-safe]");
      field.setCustomValidity("");
      if (!field.reportValidity()) return;
      command.amount = field.valueAsNumber;
    }
    return submit(command);
  });
  group.own(wireResourceCounters(root, ({ key, delta, element }) => {
    if (element.closest(".rd")) return submit({ type: "rd-staff", key, delta });
  }));
  return group.release;
}
