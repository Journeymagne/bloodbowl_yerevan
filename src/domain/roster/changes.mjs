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
 * - `{ field: "left"|"joined"|…, position }` a player who is on one roster only.
 * - `{ field }` alone: the `order` of the players or of a player's advancements (`advancementOrder`), what one of these
 *   keeps besides what it gave (`advancementDetail`).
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

/** The changes of a map of counts, over `keys`. */
const counts = (field, keys, from, to) => keys.flatMap((key) => scalar(field, countToNumber(from?.[key]), countToNumber(to?.[key]), { key }));

/**
 * The changes of a map of characteristics. A roster may keep keys that are none, and a sale's price adds up all there
 * are: those are said together, as `other`, by their sum.
 */
function statChanges(field, from, to) {
  const others = (map) => Object.entries(map ?? {}).filter(([key]) => !PLAYER_STATS.includes(key));
  const sum = (map) => others(map).reduce((total, [, value]) => total + countToNumber(value), 0);
  const differ = JSON.stringify(others(from)) !== JSON.stringify(others(to));
  return [...counts(field, PLAYER_STATS, from, to), ...(differ ? [{ field, key: "other", from: sum(from), to: sum(to) }] : [])];
}

/**
 * Two lists of items, matched one to one: what came, what went, and what stayed as each side orders it (the indexes).
 * Two the same are two. Counted by the item's text, so a list as long as a body may carry costs no more than reading it.
 */
function matched(from, to) {
  const keysOf = (items) => items.map((item) => JSON.stringify(item));
  const kept = (keys, others) => {
    const left = new Map();
    for (const key of others) left.set(key, (left.get(key) ?? 0) + 1);
    return keys.map((key) => {
      const count = left.get(key) ?? 0;
      if (count) left.set(key, count - 1);
      return count > 0;
    });
  };
  const was = keysOf(from), is = keysOf(to), stays = kept(was, is), stayed = kept(is, was);
  const before = was.flatMap((key, at) => (stays[at] ? [at] : [])), after = is.flatMap((key, at) => (stayed[at] ? [at] : []));
  return {
    added: to.filter((_, at) => !stayed[at]), removed: from.filter((_, at) => !stays[at]),
    before, after, reordered: before.some((at, place) => was[at] !== is[after[place]]),
  };
}

/** What came and went, cut to what a line holds: none when neither did. */
function listChange(field, { added, removed }) {
  if (!added.length && !removed.length) return [];
  const more = Math.max(0, added.length - MAX_ITEMS) + Math.max(0, removed.length - MAX_ITEMS);
  const said = (items) => items.slice(0, MAX_ITEMS).map((item) => (item.skill === undefined ? item : { ...item, skill: clip(item.skill) }));
  return [{ field, ...(added.length ? { added: said(added) } : {}), ...(removed.length ? { removed: said(removed) } : {}), ...(more ? { more } : {}) }];
}

const arrayOf = (value) => (Array.isArray(value) ? value : []);

/** The change of a list whose order means nothing, each item said by `say`. */
const listed = (field, from, to, say) => listChange(field, matched(arrayOf(from).map(say), arrayOf(to).map(say)));

const skillItem = (skill) => ({ ...(skill?.access && skill.access !== "favoured" ? { type: skill.access } : {}), skill: String(skill?.name ?? skill) });
const advancementItem = ({ type, grants }) => ({ type, ...(grants?.skill ? { skill: grants.skill } : {}), ...(grants?.stat ? { stat: grants.stat } : {}) });

/**
 * The change of the advancements. Their order is said as well: what one costs is by its place. So is what an advancement
 * keeps besides what it gave — its roll, the god's skill it brought — when that is all that changed in one that stayed.
 */
function advancementChanges(from = [], to = []) {
  const match = matched(from.map(advancementItem), to.map(advancementItem));
  const kept = (items, places) => JSON.stringify(places.map((at) => items[at]));
  const detail = !match.reordered && kept(from, match.before) !== kept(to, match.after);
  return [
    ...listChange("advancements", match),
    ...(match.reordered ? [{ field: "advancementOrder" }] : []),
    ...(detail ? [{ field: "advancementDetail" }] : []),
  ];
}

/** Why he misses the next match: the reason with its characteristic, and the note he has now; or the note alone. */
function absenceChange(from, to) {
  const said = (absence) => [absence?.code ?? null, absence?.stat ?? null].join();
  if (said(from) === said(to)) return text("absenceNote", from?.note, to?.note);
  const stats = { ...(from?.stat ? { fromStat: from.stat } : {}), ...(to?.stat ? { toStat: to.stat } : {}) };
  return [{ field: "absence", from: from?.code ?? null, to: to?.code ?? null, ...stats, ...(to?.note ? { note: clip(to.note) } : {}) }];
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
    ...advancementChanges(was.advancements, is.advancements),
    ...listed("skills", was.extraSkills, is.extraSkills, skillItem),
    ...listed("favouredSkills", was.favouredSkills, is.favouredSkills, skillItem),
    ...listed("hatreds", was.acquiredHatreds, is.acquiredHatreds, ({ keyword }) => ({ skill: keyword })),
    ...statChanges("statMods", was.statMods, is.statMods),
    ...scalar("niggling", countToNumber(was.nigglingInjuries), countToNumber(is.nigglingInjuries)),
    ...statChanges("injuryStatMods", was.injuryStatMods, is.injuryStatMods),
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

/** The lists of a player a stored roster may hold as something else, which no reader of it expects. */
const LISTS = ["extraSkills", "favouredSkills", "acquiredHatreds", "advancements"];

/**
 * One stored player as the comparison reads him, normalised by his place in the race. One whose place the race does not
 * have, or whose race nobody knows, is read without a place, which normalisation would drop him for.
 */
function readPlayer(stored, rows, at) {
  const lists = Object.fromEntries(LISTS.map((name) => [name, arrayOf(stored[name])]));
  const player = { ...stored, ...lists };
  return normalizeRosterPlayer(player, rows, at) ?? { ...normalizeRosterPlayer({ ...player, rowIndex: 0 }, [{ position: "" }], at), rowIndex: player.rowIndex };
}

/**
 * The players of one side, each `{ player, stored, known }`: as the comparison reads him (`readPlayer`), as he is
 * stored, and whether that has an id — normalisation gives one who has none another at every read.
 */
function playersOf({ race, roster }) {
  const rows = race ? rowsForTeam(race) : [];
  // A hole keeps its place: a player with no name or number of his own is named after where he stands.
  return arrayOf(roster?.players).flatMap((stored, at) => (stored && typeof stored === "object"
    ? [{ player: readPlayer(stored, rows, at), stored, known: storedPlayerId(stored) !== null }] : []));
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

/**
 * Staff counted as bought after the start, which is what is paid back for it. It moves with the count: a purchase adds to
 * both, a sale takes from it what there is. Said only where it moved otherwise.
 */
function purchasedStaffChanges(from, to) {
  const apart = PURCHASED_STAFF_FIELDS.filter((key) => {
    const was = countToNumber(from.purchasedStaff?.[key]), step = countToNumber(to[key]) - countToNumber(from[key]);
    return countToNumber(to.purchasedStaff?.[key]) !== Math.max(0, was + step);
  });
  return counts("purchasedStaff", apart, from.purchasedStaff, to.purchasedStaff);
}

/**
 * @typedef {{name: string, race: object|null, slug?: string, logo?: string|null, roster: object}} TeamSide a team before or after the
 *   write: its race's reference (`teamBySlug`) and the slug it is stored
 *   under, which may name none, its logo, and its roster as `normalizeDraft` reads it
 *
 * @param {TeamSide} before
 * @param {TeamSide} after
 * @param {{left?: string, joined?: string}} [words] the `field` of a player who left and of one who joined: a death is
 *   `died` and its undo `returned`, who comes back with what he had, so that is not told again
 * @returns {object[]} the changes, none when the two say the same
 */
export function rosterChanges(before, after, { left = "left", joined = "joined" } = {}) {
  const from = before.roster ?? {}, to = after.roster ?? {};
  const slugOf = ({ race, slug }) => race?.slug ?? slug ?? null;
  const logoChanged = (before.logo || null) !== (after.logo || null);
  return [
    ...text("name", before.name, after.name),
    ...scalar("race", slugOf(before), slugOf(after)),
    ...(logoChanged ? [{ field: "logo", from: Boolean(before.logo), to: Boolean(after.logo) }] : []),
    ...text("league", from.selectedLeague, to.selectedLeague),
    ...text("favoured", from.favouredChoice, to.favouredChoice),
    ...TEAM_COUNTS.flatMap((key) => scalar(key, countToNumber(from[key]), countToNumber(to[key]))),
    ...purchasedStaffChanges(from, to),
    ...squadChanges(before, after, { left, joined }),
  ];
}
