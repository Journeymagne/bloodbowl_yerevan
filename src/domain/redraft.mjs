import { builderStaffCosts, extendedContractCost, rosterSizeLimits, startingBudget } from "./league-rules.mjs";
import { sumMoney } from "./money.mjs";
import { hirePlayer, stepStaff } from "./roster/build.mjs";
import { calculateRosterCosts } from "./roster/costs.mjs";
import { healInjuries, playerInjuries } from "./roster/edits.mjs";
import { syncRosterCountsFromPlayers } from "./roster/players.mjs";
import { playerAdvancementLevel } from "./roster/progression.mjs";
import { normalizePurchasedStaff, PURCHASED_STAFF_FIELDS } from "./roster/schema.mjs";
import { playerViolations, positionMinimum, validateRoster } from "./roster/validate.mjs";
import { costToNumber, rosterMax, rowCost, rowsForTeam } from "./roster/values.mjs";

function requireRule(ok, code = "RD_STEP") {
  if (!ok) throw Object.assign(new Error(code), { code });
}

export const safeLimit = (available = 0) => Math.max(0, Math.min(300, Math.floor(available)));

// Freeze the checks before healing. A new niggling injury from treatment
// therefore has no die until the next contract.
function recoveryChecks(roster) {
  const bonus = roster.apothecary > 0 ? 1 : 0;
  const checks = [];
  for (const player of roster.players) {
    const { id } = player;
    const { niggling, lasting } = playerInjuries(player);
    for (let i = 0; i < niggling; i++) checks.push({ id, kind: "niggling", bonus });
    for (const { stat, count } of lasting) {
      for (let i = 0; i < count; i++) checks.push({ id, kind: "lasting", stat, bonus });
    }
    for (const { id: origin, keyword } of player.acquiredHatreds ?? []) {
      checks.push({ id, kind: "hatred", origin, keyword, bonus: 0 });
    }
  }
  return checks;
}

function renewal(roster, checks, trophy) {
  const team = structuredClone(roster);
  for (const key of PURCHASED_STAFF_FIELDS) team[key] = 0;
  team.purchasedStaff = normalizePurchasedStaff();
  team.startingRerolls = trophy ? 1 : 0;
  team.treasury = 0;
  for (const player of team.players) {
    player.absence = null;
    player.skipNextGame = player.temporarilyRetired = player.purchased = false;
    delete player.purchaseRefund;
    player.nigglingInjuries = playerInjuries(player).niggling;
    for (const check of checks) {
      if (check.id !== player.id || check.value + check.bonus < 4) continue;
      if (check.kind === "niggling") player.nigglingInjuries--;
      if (check.kind === "lasting") {
        healInjuries(player, { lasting: { [check.stat]: 1 } });
        player.nigglingInjuries++;
      }
      if (check.kind === "hatred") {
        player.acquiredHatreds = player.acquiredHatreds.filter(item => item.id !== check.origin);
      }
    }
    player.niglingInjury = player.nigglingInjuries > 0;
    // Legacy rosters only recorded chargeable extensions. The first completed
    // contract is free. An explicit admin price already includes earlier fees.
    const oldFees = player.extendedContracts || 0;
    const completed = player.completedContracts ?? (oldFees ? oldFees + 1 : 0);
    player.completedContracts = completed + 1;
    player.extendedContracts = oldFees + (completed > 0 ? 1 : 0);
    if (completed > 0 && player.adminEdit?.value != null) {
      player.adminEdit.value = sumMoney(player.adminEdit.value, extendedContractCost);
    }
  }
  return team;
}

function fanChecks(team, keep) {
  return team.players.filter(p => !keep.includes(p.id)).flatMap(player =>
    Array.from({ length: playerAdvancementLevel(player) }, (_, i) => ({ id: player.id, kind: "fan", level: i + 1 })));
}

function rollChecks(checks, action, rng) {
  const all = action.type === "rd-roll-all";
  const pending = all ? checks.filter(c => !c.value) : [Number.isInteger(action.index) && checks[action.index]];
  requireRule(pending.length && pending.every(c => c && !c.value), "RD_ROLL");
  const manual = !all && Object.hasOwn(action, "value");
  for (const check of pending) {
    const value = manual ? action.value : rng(6);
    requireRule(Number.isInteger(value) && value >= 1 && value <= 6, "RD_ROLL");
    check.value = value;
    check.source = manual ? "table" : "site";
  }
}

function retained(draft) {
  const team = { ...draft.team, players: draft.team.players.filter(p => draft.keep.includes(p.id)) };
  syncRosterCountsFromPlayers(team);
  return team;
}

// Locking dismissals is irreversible. Reserve the cheapest legal way of
// finishing the roster before exposing a single fan roll.
function minimumHires(race, team) {
  let count = team.players.length;
  let cost = 0;
  const slots = [];
  for (const [index, row] of rowsForTeam(race).entries()) {
    const owned = team.roster[index] ?? 0;
    const max = rosterMax(row.qty);
    if (owned > max) return Infinity;
    const required = Math.max(0, positionMinimum(row.qty) - owned);
    const unit = costToNumber(rowCost(row));
    count += required;
    cost += unit * required;
    for (let n = owned + required; n < max; n++) slots.push(unit);
  }
  if (count > rosterSizeLimits.max || count + slots.length < rosterSizeLimits.min) return Infinity;
  return slots.sort((a, b) => a - b).slice(0, Math.max(0, rosterSizeLimits.min - count))
    .reduce((sum, unit) => sum + unit, cost);
}

export function redraftTotals({ roster, race, draft, trophy }) {
  const selecting = draft.stage === "retain";
  const team = selecting ? retained(draft) : draft.team;
  const base = Math.min(900, sumMoney(startingBudget, roster.treasury ?? 0));
  const budget = sumMoney(base, draft.safe);
  const costs = calculateRosterCosts(race, team);
  const spent = sumMoney(costs.total, trophy ? -builderStaffCosts.startingRerolls : 0);
  const left = sumMoney(budget, -spent);
  const minimum = selecting ? minimumHires(race, team) : 0;
  const rolls = selecting ? fanChecks(draft.team, draft.keep).length : draft.fans.length;
  const violations = validateRoster(race, team, costs);
  const captain = team.players.filter(p => p.isCaptain).length === 1;
  return { base, budget, spent, left, minimum, rolls, costs, violations, captain,
    ready: left >= 0 && !violations.length && captain };
}

function checkTeam(context) {
  const { left, violations, captain } = redraftTotals(context);
  requireRule(left >= 0, "RD_BUDGET");
  requireRule(!violations.length && !playerViolations(context.draft.team).length, "RD_TEAM");
  requireRule(captain, "RD_CAPTAIN");
  return left;
}

export const hasReturningCaptain = (roster, keep) => roster.players.some(p => p.isCaptain && keep.includes(p.id));

function editTeam({ team, keep }, race, action, trophy, roster) {
  const player = team.players.find(p => p.id === action.id);
  switch (action.type) {
    case "rd-hire":
      requireRule(Number.isInteger(action.rowIndex) && rowsForTeam(race)[action.rowIndex]
        && !hirePlayer(race, team, action.rowIndex), "RD_TEAM");
      break;
    case "rd-drop":
      requireRule(player && !keep.includes(player.id));
      team.players.splice(team.players.indexOf(player), 1);
      syncRosterCountsFromPlayers(team);
      break;
    case "rd-captain":
      requireRule(player && !hasReturningCaptain(roster, keep), "RD_CAPTAIN");
      for (const member of team.players) member.isCaptain = member === player;
      break;
    case "rd-staff":
      requireRule(action.key !== "dedicatedFans" && [-1, 1].includes(action.delta)
        && !stepStaff(race, team, action.key, action.delta)
        && team.startingRerolls >= (trophy ? 1 : 0), "RD_TEAM");
      break;
    default: requireRule(false);
  }
}

/** Only a persisted draft is accepted here. The caller owns revision checks,
 * eligibility, the safe reservation and the atomic registration on confirm. */
export function redraftStep({ roster, race, action, draft: saved, available, trophy, rng }) {
  const type = action?.type;
  if (type === "rd-start") {
    requireRule(!saved);
    return { draft: { stage: "overview", safe: 0, keep: [], heal: recoveryChecks(roster), fans: [] } };
  }
  requireRule(saved && type);
  const draft = structuredClone(saved);
  const context = { roster, race, draft, trophy };
  const { stage } = draft;
  if (type === "rd-safe" && ["retain", "build"].includes(stage)) {
    requireRule(Number.isInteger(action.amount) && action.amount >= 0
      && action.amount <= safeLimit(available), "RD_SAFE");
    draft.safe = action.amount;
  } else if (stage === "overview" && type === "rd-next") {
    draft.stage = "heal";
  } else if (stage === "heal" || stage === "fans") {
    const checks = draft[stage];
    if (type === "rd-next") {
      requireRule(checks.every(c => c.value), "RD_ROLL");
      if (stage === "heal") {
        draft.team = renewal(roster, checks, trophy);
        draft.stage = "retain";
      } else {
        const lost = checks.filter(c => 2 >= c.value).length;
        draft.team.dedicatedFans = Math.max(0, (roster.dedicatedFans ?? 0) - lost);
        draft.stage = "build";
      }
    } else {
      requireRule(type === "rd-roll" || type === "rd-roll-all");
      rollChecks(checks, action, rng);
    }
  } else if (stage === "retain" && type === "rd-keep-all") {
    draft.keep = draft.keep.length === draft.team.players.length ? [] : draft.team.players.map(p => p.id);
  } else if (stage === "retain" && type === "rd-keep") {
    requireRule(draft.team.players.some(p => p.id === action.id));
    if (draft.keep.includes(action.id)) draft.keep.splice(draft.keep.indexOf(action.id), 1);
    else draft.keep.push(action.id);
  } else if (stage === "retain" && type === "rd-lock") {
    const { left, minimum } = redraftTotals(context);
    requireRule(draft.safe <= safeLimit(available), "RD_SAFE");
    requireRule(left >= minimum, "RD_BUDGET");
    draft.fans = fanChecks(draft.team, draft.keep);
    draft.team = retained(draft);
    draft.stage = "fans";
  } else if (stage === "build") {
    if (type === "rd-next") {
      checkTeam(context);
      draft.stage = "summary";
    } else editTeam(draft, race, action, trophy, roster);
  } else if (stage === "summary" && type === "rd-back") {
    draft.stage = "build";
  } else if (stage === "summary" && type === "rd-register") {
    requireRule(draft.safe <= safeLimit(available), "RD_SAFE");
    const treasury = checkTeam(context);
    draft.stage = "confirmed";
    return { draft, roster: { ...draft.team, treasury }, spent: draft.safe };
  } else requireRule(false);
  return { draft };
}
