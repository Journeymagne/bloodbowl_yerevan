/**
 * Roster players: normalisation and the view model the screens read.
 *
 * A roster is an array of players. The two earlier shapes this app used to
 * accept — `roster` counts plus `playerEdits`, and the fixed-length `slots`
 * array — are no longer supported: every saved team has been in the current
 * shape for a while, so reading them cost a migration pass on every single
 * read for nothing. `scripts/check-roster-shapes.mjs` verifies that against a
 * live database before this is deployed.
 */
import { advancementRanks, advancementStatCosts, advancementTypeLabels, sppCounterDefinitions } from "../league-rules.mjs";
import { countToNumber, makeRosterPlayerId, rosterMax, rowsForTeam } from "./values.mjs";
import { normalizeAbsence, sitsOut } from "./schema.mjs";
import { isMoneyAmount } from "../money.mjs";
import { normalizeAcquiredHatreds } from "../getting-even.mjs";

export function normalizeExtraSkill(skill) {
  if (!skill) return null;
  if (typeof skill === "string") return { name: skill, access: "primary" };
  if (typeof skill === "object" && skill.name) {
    return {
      name: String(skill.name),
      access: skill.access === "secondary" ? "secondary" : "primary",
    };
  }
  return null;
}

export function normalizePlayerExtraSkills(row, skills = []) {
  const seen = new Set(row.skills ?? []);
  return skills
    .map(normalizeExtraSkill)
    .filter(Boolean)
    .map((skill) => ({ ...skill, name: String(skill.name).trim() }))
    .filter((skill) => {
      if (!skill.name || seen.has(skill.name)) return false;
      seen.add(skill.name);
      return true;
    });
}

export function normalizeFavouredSkill(skill) {
  if (!skill) return null;
  if (typeof skill === "string") return { name: skill, access: "favoured" };
  if (typeof skill === "object" && skill.name) {
    return {
      name: String(skill.name),
      access: "favoured",
    };
  }
  return null;
}

export function normalizePlayerFavouredSkills(row, skills = []) {
  const seen = new Set(row.skills ?? []);
  return skills
    .map(normalizeFavouredSkill)
    .filter(Boolean)
    .map((skill) => ({ ...skill, name: String(skill.name).trim() }))
    .filter((skill) => {
      if (!skill.name || seen.has(skill.name)) return false;
      seen.add(skill.name);
      return true;
    });
}

/**
 * A player's id as a stored roster holds it, as text: what a path or an event names him by, so a 2.x roster's
 * `5` is the path's `"5"`. Null for an entry that is no player, and for a player with no id, whom
 * normalisation gives an id of his own (`normalizeRosterPlayer`) and nobody can have named.
 */
export function storedPlayerId(player) {
  return player && typeof player === "object" && player.id ? String(player.id) : null;
}

export function normalizeRosterPlayer(player, rows, fallbackIndex = 0) {
  if (!player || typeof player !== "object") return null;
  const rowIndex = Number(player.rowIndex);
  if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rows.length) return null;
  const row = rows[rowIndex];
  const skipNextGame = sitsOut(player);
  return {
    id: String(player.id || makeRosterPlayerId()),
    acquiredHatreds: normalizeAcquiredHatreds(player.acquiredHatreds),
    ...(player.adminEdit ? { adminEdit: structuredClone(player.adminEdit) } : {}),
    rowIndex,
    number: String(player.number ?? fallbackIndex + 1),
    name: String(player.name || `${row.position} ${fallbackIndex + 1}`),
    statMods: { ...(player.statMods ?? {}) },
    extraSkills: normalizePlayerExtraSkills(row, player.extraSkills ?? []),
    favouredSkills: normalizePlayerFavouredSkills(row, player.favouredSkills ?? []),
    skipNextGame,
    niglingInjury: Boolean(player.niglingInjury),
    nigglingInjuries: countToNumber(player.nigglingInjuries ?? (player.niglingInjury ? 1 : 0)),
    injuryStatMods: { ...(player.injuryStatMods ?? {}) },
    temporarilyRetired: Boolean(player.temporarilyRetired),
    isCaptain: Boolean(player.isCaptain ?? player.captain),
    extendedContracts: countToNumber(player.extendedContracts),
    ...(player.completedContracts != null ? { completedContracts: countToNumber(player.completedContracts) } : {}),
    spp: normalizeSppCounters(player.spp),
    advancements: normalizePlayerAdvancements(player.advancements),
    absence: normalizeAbsence(player.absence, skipNextGame),
    purchased: Boolean(player.purchased),
    ...(player.purchased && player.purchaseRefund != null && isMoneyAmount(player.purchaseRefund)
      ? { purchaseRefund: Number(player.purchaseRefund) } : {}),
  };
}

export function normalizeSppCounters(spp = {}) {
  return Object.fromEntries(sppCounterDefinitions.map(([key]) => [key, Math.max(0, countToNumber(spp?.[key]))]));
}

/**
 * An advancement is a type plus, optionally, the thing it granted.
 *
 * `grants` is what links spending SPP to actually getting something —
 * `{ skill: "Block" }` or `{ stat: "ma" }`. It is optional because every
 * advancement saved before the link existed has none; those stay readable and
 * simply record that SPP was spent. See domain/roster/progression.mjs for the
 * rules on which grant each type may carry.
 *
 * `roll` says how the result was rolled — on the site (`{ id, via: "site" }`,
 * `id` being `dice_rolls.id`) or at the table (`{ via: "table" }`). It is
 * optional, so every advancement saved before it reads unchanged.
 *
 * `favoured` names the god's skill the advancement's D8 brought a roster
 * «Favoured of…» (stage 09b, Task 10 review), which its undo takes back
 * (`removeAdvancement`). Optional too: one the D8 brought nothing, and every
 * advancement saved before it, has none.
 */
export function normalizePlayerAdvancements(advancements = []) {
  const source = Array.isArray(advancements) ? advancements : [];
  return source
    .map((advancement) => {
      const type = typeof advancement === "string" ? advancement : advancement?.type;
      if (!Object.hasOwn(advancementTypeLabels, type)) return null;
      const grants = normalizeAdvancementGrant(advancement?.grants);
      const roll = normalizeAdvancementRoll(advancement?.roll);
      const favoured = typeof advancement?.favoured === "string" ? advancement.favoured.trim() : "";
      return { type, ...(grants ? { grants } : {}), ...(roll ? { roll } : {}), ...(favoured ? { favoured } : {}) };
    })
    .filter(Boolean)
    .slice(0, advancementRanks.length);
}

/** A grant is one skill or one stat, never both, never neither. */
function normalizeAdvancementGrant(grants) {
  if (!grants || typeof grants !== "object") return null;
  const skill = typeof grants.skill === "string" ? grants.skill.trim() : "";
  const stat = typeof grants.stat === "string" ? grants.stat.trim().toLowerCase() : "";
  if (skill && !stat) return { skill };
  if (stat && !skill && Object.hasOwn(advancementStatCosts, stat)) return { stat };
  return null;
}

/** A roll is a site roll with the id of its `dice_rolls` row, or a table roll; nothing else is kept. */
function normalizeAdvancementRoll(roll) {
  if (!roll || typeof roll !== "object") return null;
  if (roll.via === "table") return { via: "table" };
  const id = typeof roll.id === "string" ? roll.id.trim() : "";
  return roll.via === "site" && id ? { id, via: "site" } : null;
}

/** Every player in the draft, normalised. */
export function normalizeDraftPlayers(team, draft) {
  const rows = rowsForTeam(team);
  return (Array.isArray(draft.players) ? draft.players : [])
    .map((player, index) => normalizeRosterPlayer(player, rows, index))
    .filter(Boolean);
}

export function ensureDraftPlayers(team, draft) {
  draft.players = normalizeDraftPlayers(team, draft);
  syncRosterCountsFromPlayers(draft);
  return draft.players;
}

export function syncRosterCountsFromPlayers(draft) {
  const counts = {};
  (draft.players ?? []).forEach((player) => {
    if (player && typeof player === "object") counts[player.rowIndex] = (counts[player.rowIndex] ?? 0) + 1; // a stored hole is nobody
  });
  draft.roster = counts;
}

export function rowCountInPlayers(draft, rowIndex) {
  return (draft.players ?? []).filter((player) => player.rowIndex === rowIndex).length;
}

export function canAddRowToDraft(row, rowIndex, draft, enforceMaximum = true) {
  if (!enforceMaximum) return true;
  return rowCountInPlayers(draft, rowIndex) < rosterMax(row.qty);
}

export function rosterPlayerView(team, player, index = 0) {
  const row = rowsForTeam(team)[player.rowIndex];
  if (!row) return null;
  const skipNextGame = sitsOut(player);
  return {
    ...player,
    key: player.id,
    index,
    row,
    rowIndex: player.rowIndex,
    copyIndex: index,
    number: String(player.number ?? index + 1),
    name: player.name || `${row.position} ${index + 1}`,
    statMods: player.statMods ?? {},
    extraSkills: normalizePlayerExtraSkills(row, player.extraSkills ?? []),
    favouredSkills: normalizePlayerFavouredSkills(row, player.favouredSkills ?? []),
    skipNextGame,
    absence: normalizeAbsence(player.absence, skipNextGame),
    niglingInjury: Boolean(player.niglingInjury),
    isCaptain: Boolean(player.isCaptain ?? player.captain),
    extendedContracts: countToNumber(player.extendedContracts),
    ...(player.completedContracts != null ? { completedContracts: countToNumber(player.completedContracts) } : {}),
    spp: normalizeSppCounters(player.spp),
    advancements: normalizePlayerAdvancements(player.advancements),
  };
}

export function baseSkillsForPlayer(row) {
  return (row.skills ?? []).map((name) => ({ name, access: "base" }));
}

/** What a position does on the pitch, from its tags, in this order; whatever is not named is a lineman's. */
const POSITION_KINDS = [["Big Guy", "big"], ["Thrower", "thrower"], ["Catcher", "catcher"], ["Blitzer", "blitzer"]];

/** @returns {"big"|"thrower"|"catcher"|"blitzer"|"lineman"} the colour of a position's badge */
export function positionKind(row) {
  const tags = row.tags ?? [];
  return POSITION_KINDS.find(([tag]) => tags.includes(tag))?.[1] ?? "lineman";
}

export function favouredSkillNames(row, player) {
  return new Set(normalizePlayerFavouredSkills(row, player.favouredSkills ?? []).map((skill) => skill.name));
}

/** The skill the captaincy brings, held for as long as the player is captain. */
export const CAPTAINS_SKILL = "Pro";

/**
 * The skills a player holds, in the order he came by them — his position's, the advancements', the favoured, the captain's
 * Pro — each once, with where it came from: `base` for the position's, `primary` or `secondary` for the access an advancement
 * took it at, `favoured`, `getting-even`, `captain`. Acquired Hatred keeps its origin, outside paid skills.
 * A name a source lists after an earlier one is the earlier source's.
 *
 * @returns {{name: string, access: "base"|"primary"|"secondary"|"favoured"|"getting-even"|"captain", origin?: object}[]}
 */
export function skillsForPlayer(row, player) {
  const seen = new Set(player.adminEdit?.remove ?? []);
  return [
    ...baseSkillsForPlayer(row),
    ...normalizePlayerExtraSkills(row, player.extraSkills ?? []),
    ...normalizePlayerFavouredSkills(row, player.favouredSkills ?? []),
    ...normalizeAcquiredHatreds(player.acquiredHatreds).map(item => ({ name: `Hatred (${item.keyword})`, access: 'getting-even', origin: item })),
    ...(player.isCaptain ? [{ name: CAPTAINS_SKILL, access: "captain" }] : []),
    ...(player.adminEdit?.add ?? []).map(name => ({ name, access: "admin" })),
  ].filter(({ name }) => {
    if (!name || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

export function skillNamesForPlayer(row, player) {
  return skillsForPlayer(row, player).map(({ name }) => name);
}

/**
 * A skill's name without its parameter: the Rat Ogre's `Mighty Blow (+1)` is the
 * Skill Table's `Mighty Blow`. For comparing only — display names stay as written.
 */
export function canonicalSkillName(name) {
  return String(name).replace(/\s*\([+-]?\d+\)\s*$/, "").trim();
}

/**
 * The skills a player already holds, by canonical name, for asking whether a
 * Skill Table skill is one of them. Both the random roll and the list of skills
 * an advancement may grant go through here, so neither offers a held skill.
 */
export function heldSkillKeys(row, player) {
  return new Set(skillNamesForPlayer(row, player).map(canonicalSkillName));
}

export function setRosterCaptain(draft, playerId, isCaptain = true) {
  if (!Array.isArray(draft.players)) return;
  draft.players.forEach((player) => {
    player.isCaptain = Boolean(isCaptain && player.id === playerId);
  });
}


export function selectedRosterPlayers(team, draft) {
  return (Array.isArray(draft.players) ? draft.players : [])
    .map((player, index) => rosterPlayerView(team, player, index))
    .filter(Boolean);
}

