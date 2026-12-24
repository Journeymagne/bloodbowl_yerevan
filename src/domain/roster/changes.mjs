/**
 * What a write changed in a team: the two rosters compared, field by field, as the lines the administration's history
 * of edits keeps (`team_roster_edits`, migration 026).
 *
 * It only describes. Nothing here says whether a change is allowed, and no save is refused by it: coaches are trusted,
 * and the history says what they did (design spec, decision 5).
 *
 * A change is one plain object, in one of these shapes, which src/screens/team/roster/admin-edits.mjs puts words on:
 *
 * - `{ field, key?, from, to }` a value that was one thing and is another; `key` is the counter, the characteristic or
 *   the staff it is of. A logo is said as there or not, never as the picture. An `absence` carries its `note` too.
 * - `{ field, added?, removed?, more? }` a list, with the items that came and went: `{ type?, skill?, stat? }`; `more`
 *   is how many items were left out of a list longer than `MAX_ITEMS`.
 * - `{ field: "left"|"joined"|…, position }` a player who is on one roster only, and `{ field: "order" }`.
 *
 * A change of a player carries `player: { id, number, name }`, as he is after it.
 *
 * Both rosters are read through the same normalisation first, so an older shape read anew is no change. What is written
 * is bounded: a text is cut to `MAX_TEXT` characters and a list to `MAX_ITEMS`.
 */
import { PURCHASED_STAFF_FIELDS } from "./schema.mjs";
import { normalizeRosterPlayer, storedPlayerId } from "./players.mjs";
import { sppCounterDefinitions } from "../league-rules.mjs";
import { PLAYER_STATS, countToNumber, rowsForTeam } from "./values.mjs";

const MAX_TEXT = 100;
const MAX_ITEMS = 20;

/** The counts of a roster that are money or staff, in the order they are said. */
const TEAM_COUNTS = ["startingRerolls", "teamRerolls", "bribes", "dedicatedFans", "assistantCoaches", "cheerleaders",
  "apothecary", "mortuaryAssistant", "plagueDoctor", "treasury", "coachesSafe"];

/** A text as it is kept: well formed, and cut by characters, so no half of an emoji is left (jsonb refuses one). */
const clip = (value) => Array.from(String(value ?? "").toWellFormed()).slice(0, MAX_TEXT).join("");

/** The change of one value, or none. */
const scalar = (field, from, to, more = {}) => (from === to ? [] : [{ field, ...more, from, to }]);

/** The change of a text: compared whole and then cut, so a change past the cut is still one. */
const text = (field, from, to) => scalar(field, String(from ?? ""), String(to ?? "")).map((change) => ({ ...change, from: clip(from), to: clip(to) }));

/** The changes of a map of counts, over the keys the rules know. */
const counts = (field, keys, from, to) => keys.flatMap((key) => scalar(field, countToNumber(from?.[key]), countToNumber(to?.[key]), { key }));

/** The items of `list` that `other` has no pair for: two the same are two. */
function without(list, other) {
  const left = other.map((item) => JSON.stringify(item));
  return list.filter((item) => {
    const at = left.indexOf(JSON.stringify(item));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/** The change of a list, each item said by `say`; a list in another order is the same list. */
function listed(field, from, to, say) {
  const added = without(to ?? [], from ?? []), removed = without(from ?? [], to ?? []);
  if (!added.length && !removed.length) return [];
  const more = Math.max(0, added.length - MAX_ITEMS) + Math.max(0, removed.length - MAX_ITEMS);
  const said = (items) => items.slice(0, MAX_ITEMS).map(say);
  return [{ field, ...(added.length ? { added: said(added) } : {}), ...(removed.length ? { removed: said(removed) } : {}), ...(more ? { more } : {}) }];
}

const skillItem = (skill) => ({ ...(skill?.access && skill.access !== "favoured" ? { type: skill.access } : {}), skill: clip(skill?.name ?? skill) });
const advancementItem = ({ type, grants }) => ({ type, ...(grants?.skill ? { skill: clip(grants.skill) } : {}), ...(grants?.stat ? { stat: grants.stat } : {}) });

/** Why he misses the next match: the reason as one value, with the note he has now. */
function absenceChange(from, to) {
  if (JSON.stringify(from ?? null) === JSON.stringify(to ?? null)) return [];
  return [{ field: "absence", from: from?.code ?? null, to: to?.code ?? null, ...(to?.note ? { note: clip(to.note) } : {}) }];
}

/** An administrator's correction of a player: his price, null for the one counted, and the skills put on and taken off. */
function correctionChanges(from, to) {
  return [
    ...scalar("adminValue", from?.value ?? null, to?.value ?? null),
    ...listed("adminAdd", from?.add, to?.add, skillItem),
    ...listed("adminRemove", from?.remove, to?.remove, skillItem),
  ];
}

/** What differs between a player before and after, `position` being the name of the place he plays. */
function playerChanges(was, is, position) {
  return [
    ...text("number", was.number, is.number),
    ...text("name", was.name, is.name),
    ...scalar("position", position.was, position.is),
    ...scalar("captain", Boolean(was.isCaptain), Boolean(is.isCaptain)),
    ...counts("spp", sppCounterDefinitions.map(([key]) => key), was.spp, is.spp),
    ...listed("advancements", was.advancements, is.advancements, advancementItem),
    ...listed("skills", was.extraSkills, is.extraSkills, skillItem),
    ...listed("favouredSkills", was.favouredSkills, is.favouredSkills, skillItem),
    ...listed("hatreds", was.acquiredHatreds, is.acquiredHatreds, ({ keyword }) => ({ skill: clip(keyword) })),
    ...counts("statMods", PLAYER_STATS, was.statMods, is.statMods),
    ...scalar("niggling", countToNumber(was.nigglingInjuries), countToNumber(is.nigglingInjuries)),
    ...counts("injuryStatMods", PLAYER_STATS, was.injuryStatMods, is.injuryStatMods),
    ...scalar("skipNextGame", Boolean(was.skipNextGame), Boolean(is.skipNextGame)),
    ...absenceChange(was.absence, is.absence),
    ...scalar("retired", Boolean(was.temporarilyRetired), Boolean(is.temporarilyRetired)),
    ...scalar("contracts", countToNumber(was.extendedContracts), countToNumber(is.extendedContracts)),
    ...scalar("completedContracts", countToNumber(was.completedContracts), countToNumber(is.completedContracts)),
    ...scalar("purchased", Boolean(was.purchased), Boolean(is.purchased)),
    ...scalar("purchaseRefund", was.purchaseRefund ?? null, is.purchaseRefund ?? null),
    ...correctionChanges(was.adminEdit, is.adminEdit),
  ];
}

/** Who a change is of, as the line names him. */
const nameOf = (player) => ({ id: clip(player.id), number: clip(player.number), name: clip(player.name) });

/**
 * The players of one side, each `{ player, stored, known }`: normalised by its race (one nobody knows leaves them as they
 * are stored), as he is stored, and whether that has an id — normalisation gives one who has none another at every read.
 */
function playersOf({ race, roster }) {
  // A hole keeps its place: a player with no name or number of his own is named after where he stands.
  return (Array.isArray(roster?.players) ? roster.players : [])
    .map((player, at) => ({
      player: race ? normalizeRosterPlayer(player, rowsForTeam(race), at) : player,
      stored: player,
      known: storedPlayerId(player) !== null,
    }))
    .filter(({ player }) => player && typeof player === "object");
}

/** Whether they are one player: by the id, or, where none was stored, by his place, number and name. */
const isSame = (was, is) => (was.known ? String(was.player.id) === String(is.player.id)
  : ["rowIndex", "number", "name"].every((key) => was.player[key] === is.player[key]));

/**
 * One who stayed, as he is now. A name or a number nobody stored is made of the place he stands in, which moves when
 * another leaves: it is the one he had, not a change of his.
 */
const settled = (was, is) => ({ ...is.player, name: is.stored.name ? is.player.name : was.player.name, number: is.stored.number == null ? was.player.number : is.player.number });

/** The name of the place a player plays in his race's table. */
const positionIn = (race, player) => clip((race ? rowsForTeam(race)[player.rowIndex]?.position : "") ?? "");

/** A new player of the same place, as he would join with nothing of his own. */
const blankOf = ({ number, name, rowIndex, purchased, purchaseRefund }) => ({ number, name, rowIndex, purchased, purchaseRefund });

/**
 * The squad's changes: who left, who joined and with what, what changed in those who stayed, and their order. One is
 * paired with the first of his id, so of two players an old roster holds under one id each is accounted for.
 */
function squadChanges(before, after, words) {
  const were = playersOf(before), gone = [...were], stayed = [], joined = [];
  for (const now of playersOf(after)) {
    const at = gone.findIndex((was) => isSame(was, now));
    if (at < 0) joined.push(now.player);
    else {
      const [was] = gone.splice(at, 1);
      stayed.push([was, settled(was, now)]);
    }
  }
  const of = (player, changes) => changes.map((change) => ({ player: nameOf(player), ...change }));
  const place = (side, player) => positionIn(side.race, player);
  const order = stayed.map(([was]) => were.indexOf(was));
  return [
    ...gone.flatMap(({ player }) => of(player, [{ field: words.left, position: place(before, player) }])),
    ...joined.flatMap((player) => of(player, [
      { field: words.joined, position: place(after, player) },
      ...(words.joined === "joined" ? playerChanges(blankOf(player), player, { was: "", is: "" }) : []),
    ])),
    ...stayed.flatMap(([{ player: was }, is]) => of(is, playerChanges(was, is, { was: place(before, was), is: place(after, is) }))),
    ...(order.some((at, index) => index && at < order[index - 1]) ? [{ field: "order" }] : []),
  ];
}

/** Staff counted as bought after the start, said only where the count itself stayed: with it, it follows from it. */
function purchasedStaffChanges(from, to) {
  const alone = PURCHASED_STAFF_FIELDS.filter((key) => countToNumber(from[key]) === countToNumber(to[key]));
  return counts("purchasedStaff", alone, from.purchasedStaff, to.purchasedStaff);
}

/**
 * @typedef {{name: string, race: object|null, logo?: string|null, roster: object}} TeamSide a team before or after the
 *   write: its race's reference (`teamBySlug`), its logo, and its roster as `normalizeDraft` reads it
 *
 * @param {TeamSide} before
 * @param {TeamSide} after
 * @param {{left?: string, joined?: string}} [words] the `field` of a player who left and of one who joined: a death is
 *   `died` and its undo `returned`, who comes back with what he had, so that is not told again
 * @returns {object[]} the changes, none when the two say the same
 */
export function rosterChanges(before, after, { left = "left", joined = "joined" } = {}) {
  const from = before.roster ?? {}, to = after.roster ?? {};
  const logoChanged = (before.logo || null) !== (after.logo || null);
  return [
    ...text("name", before.name, after.name),
    ...scalar("race", before.race?.slug ?? null, after.race?.slug ?? null),
    ...(logoChanged ? [{ field: "logo", from: Boolean(before.logo), to: Boolean(after.logo) }] : []),
    ...text("league", from.selectedLeague, to.selectedLeague),
    ...text("favoured", from.favouredChoice, to.favouredChoice),
    ...TEAM_COUNTS.flatMap((key) => scalar(key, countToNumber(from[key]), countToNumber(to[key]))),
    ...purchasedStaffChanges(from, to),
    ...squadChanges(before, after, { left, joined }),
  ];
}
