/**
 * «Edit history» of the admin's block (admin-block.mjs): who changed the team, when, and what, as the server keeps it
 * (`GET /api/admin/teams/:id/edits`, server/api/roster-edits.mjs).
 *
 * It is closed until the administrator asks for it, and read then: most visits are for something else. Open, it shows
 * what it read — the newest page and those asked for after it — until «Refresh» reads it anew: the administrator's own
 * steps on the roster are edits too, and a list that moved under the reader with each of them could not be read. One
 * read goes at a time, and a press during it does nothing. A visit starts with it closed, and an answer that comes to
 * a visit that is over is dropped.
 */
import { escapeHtml, focusLost } from "../../../core/dom.mjs";
import { formatDay, formatMoment, formatMoney } from "../../../core/format.mjs";
import { t } from "../../../core/i18n.mjs";
import { adminRequest } from "../../../data/admin.mjs";
import { raceTitleOf } from "../../../data/teams.mjs";
import { advancementTypeLabels } from "../../../domain/league-rules.mjs";
import { PLAYER_STATS } from "../../../domain/roster/values.mjs";
import { renderFoldButton } from "../../../ui/button.mjs";

/** How many edits a page holds. */
const PAGE = 20;
const TITLE_ID = "admin-team-edits-title";

/** What each visit holds of the history, by team: replaced when a visit starts, so the last visit's answer finds it gone. */
const histories = new Map();
const closed = () => ({ open: false, edits: [], next: null, since: null, loaded: false, loading: false, error: "" });

/* ---- The words of a change ---- */

const word = (key, params) => t(`adminTeam.edits.${key}`, params);
/** The name of what changed. */
const label = (name, params) => t(`adminTeam.edits.field.${name}`, params);
const ABSENT = () => word("absent");
const plain = (value) => (value === null || value === undefined || value === "" ? ABSENT() : String(value));
const money = (value) => (typeof value === "number" ? formatMoney(value) : ABSENT());
/** A step of a characteristic, with its sign (a real minus, U+2212). */
const signed = (value) => (value > 0 ? `+${value}` : String(value).replace("-", "−"));
/** The reasons of an absence that are an injury's. */
const INJURIES = ["miss", "niggling", "lasting"];
const reason = (code, key) => (code ? (INJURIES.includes(code) ? t(`teamRoster.injury.${code}`) : t("adminTeam.edits.absence.other")) + (key ? ` (${statName(key)})` : "") : ABSENT());
/** A characteristic; the keys a roster keeps that are none are said together. */
const statName = (key) => (PLAYER_STATS.includes(key) ? t(`stats.${key}`) : t("adminTeam.edits.otherStats"));

/** «label: was → is», each side as `say` puts it. */
const moved = (name, { from, to }, say = plain) => word("value", { label: name, from: say(from), to: say(to) });
const field = (name, say) => (change) => moved(label(name), change, say);
const staff = (change) => moved(t(`savedRoster.${change.field}`), change);
const stat = (change) => moved(label(change.field, { stat: statName(change.key) }), change, signed);
const mark = (change) => t(`adminTeam.edits.${change.field}.${change.to ? "on" : "off"}`);
const place = ({ field: name, position }) => word(name, { position: plain(position) });

/** One item of a list: the skill or the characteristic, and how it was taken. */
function itemWords({ type, skill, stat: key }) {
  const how = Object.hasOwn(advancementTypeLabels, type ?? "") ? t(`teamAdvance.typeShort.${type}`) : "";
  const what = skill ?? (key ? statName(key) : "");
  return what && how ? `${what} (${how})` : what || how;
}

function list({ field: name, added = [], removed = [], more = 0 }) {
  const items = [...added.map((item) => `+ ${itemWords(item)}`), ...removed.map((item) => `− ${itemWords(item)}`), ...(more ? [word("left_out", { count: more })] : [])];
  return word("list", { label: label(name), items: items.join(", ") });
}

const logo = ({ from, to }) => t(`adminTeam.edits.logo.${from && to ? "changed" : to ? "added" : "removed"}`);
const why = ({ from, to, fromStat, toStat, note }) => word("value", { label: label("absence"), from: reason(from, fromStat), to: reason(to, toStat) }) + (note ? ` («${note}»)` : "");

/** The words of each kind of change src/domain/roster/changes.mjs names, by its `field`. */
const WORDS = {
  name: (change) => moved(label(change.player ? "playerName" : "name"), change),
  race: field("race", (slug) => raceTitleOf(slug) || plain(slug)),
  logo, order: () => word("order"),
  league: field("league"), favoured: field("favoured"),
  startingRerolls: staff, teamRerolls: staff, bribes: staff, dedicatedFans: staff, assistantCoaches: staff, cheerleaders: staff,
  apothecary: staff, mortuaryAssistant: staff, plagueDoctor: staff,
  purchasedStaff: (change) => moved(label("purchasedStaff", { staff: t(`savedRoster.${change.key}`) }), change),
  treasury: field("treasury", money),
  coachesSafe: (change) => moved(t("treasury.safeTitle"), change, money),
  left: place, joined: place, died: place, returned: place,
  number: field("number"), position: field("position"), captain: mark,
  spp: (change) => moved(t(`teamRoster.counter.${change.key}`), change),
  advancements: list, skills: list, favouredSkills: list, hatreds: list, adminAdd: list, adminRemove: list,
  statMods: stat, injuryStatMods: stat, niggling: field("niggling"),
  skipNextGame: mark, retired: mark, purchased: mark, absence: why, absenceNote: field("absenceNote"),
  advancementOrder: () => word("advancementOrder"), advancementDetail: () => word("advancementDetail"),
  contracts: field("contracts"), completedContracts: field("completedContracts"),
  purchaseRefund: field("purchaseRefund", money),
  adminValue: field("adminValue", (value) => (value === null ? word("counted") : money(value))),
};

/**
 * A change in words, without whose it is. One of a kind this page does not know (a server newer than the page) is said
 * to be another change.
 * @param {object} change one of the shapes src/domain/roster/changes.mjs names
 * @returns {string}
 */
export function changeWords(change) {
  return Object.hasOwn(WORDS, change?.field) ? WORDS[change.field](change) : word("other");
}

/* ---- The card ---- */

/** The lines of an edit: each change of the team's own is one, and a player's that stand together are one under his name. */
function linesOf(changes) {
  const lines = [];
  for (const change of changes) {
    const last = lines.at(-1), id = change?.player?.id ?? null;
    if (id !== null && last?.id === id) last.words.push(changeWords(change));
    else lines.push({ id, player: change?.player, words: [changeWords(change)] });
  }
  return lines;
}

function lineMarkup({ player, words }) {
  const who = player ? `<b class="g-adminedits__player">${escapeHtml(word("player", { number: player.number, name: player.name }))}</b>: ` : "";
  return `<li class="g-adminedits__change">${who}${escapeHtml(words.join("; "))}</li>`;
}

/**
 * One edit: when, by whom — and that it was on the administration's page —, and its changes.
 * @param {{id: string, author: string|null, byAdmin: boolean, createdAt: string, changes: object[]}} edit
 */
export function editMarkup({ id, author, byAdmin, createdAt, changes }) {
  const role = byAdmin ? ` · ${word("byAdmin")}` : "";
  return `<li class="g-adminedits__edit" data-key="edit-${escapeHtml(id)}"><p class="g-adminedits__head"><span class="g-adminedits__author">${escapeHtml(author ?? word("noAuthor"))}</span>`
    + `${escapeHtml(role)} · <time datetime="${escapeHtml(createdAt)}">${escapeHtml(formatMoment(createdAt))}</time></p>`
    + `<ul class="g-adminedits__changes">${linesOf(Array.isArray(changes) ? changes : []).map(lineMarkup).join("")}</ul></li>`;
}

const button = (action, label) => `<button type="button" class="g-link-btn g-more" data-key="edits-${action}" data-admin-edits="${action}">${escapeHtml(label)}</button>`;

/** What is said of the read: on its way, failed, or that there is nothing. */
function stateOf({ edits, loaded, loading, error }) {
  if (loading) return word("loading");
  if (error) return word("failed", { reason: error });
  return loaded && !edits.length ? word("empty") : "";
}

/**
 * The card under the block's band.
 * @param {string} teamId
 * @returns {string}
 */
export function editsMarkup(teamId) {
  const history = histories.get(teamId) ?? closed();
  const { open, edits, next, since } = history;
  const list = open && edits.length ? `<ol class="g-adminedits">${edits.map(editMarkup).join("")}</ol>` : "";
  const kept = open && since ? `<p class="g-admin__note">${escapeHtml(t("treasury.history.since", { date: formatDay(since, { year: true }) }))}</p>` : "";
  const status = `<p class="g-admin__note" role="status" data-key="edits-state">${escapeHtml(open ? stateOf(history) : "")}</p>`;
  const fold = renderFoldButton({ label: word(open ? "hide" : "show"), expanded: open, data: { key: "edits-toggle", adminEdits: "toggle" } });
  return `<section class="g-admin__card g-adminteam__edits" aria-labelledby="${TITLE_ID}" data-key="admin-team-edits">`
    + `<div class="g-admin__cardhead"><h2 id="${TITLE_ID}" tabindex="-1">${escapeHtml(word("title"))}</h2></div>`
    + `<p class="g-admin__note">${escapeHtml(word("note"))}</p>${list}${status}`
    + `<div class="g-adminedits__actions" data-key="edits-actions">${open && next ? button("more", word("more")) : ""}${open ? button("refresh", t("common.refresh")) : ""}${fold}</div>${kept}</section>`;
}

/* ---- What its presses do ---- */

const isPage = (answer) => Array.isArray(answer?.edits) && answer.edits.every((edit) => edit && typeof edit === "object");

/** The first page, or with `more` the one after what is held; the history says it is being read, then what came or why not. */
async function read({ teamId, visit, draw }, history, { more = false } = {}) {
  Object.assign(history, { loading: true, error: "" });
  draw();
  const after = more ? `&before=${encodeURIComponent(history.next)}` : "";
  const { answer, refusal } = await adminRequest(`/api/admin/teams/${encodeURIComponent(teamId)}/edits?limit=${PAGE}${after}`);
  history.loading = false;
  if (!visit.here || histories.get(teamId) !== history) return;
  if (isPage(answer)) {
    Object.assign(history, { edits: more ? [...history.edits, ...answer.edits] : answer.edits, next: answer.next ?? null, since: answer.since ?? null, loaded: true });
  } else history.error = refusal ?? t("request.noAnswer");
  draw();
}

/**
 * The card's buttons (wire.mjs, `[data-admin-edits]`): «Show the history», which reads it, and hides it again;
 * «Refresh»; «Earlier edits». The focus on a button that goes with its press goes to the card's title.
 * @param {{teamId: string, visit: object, draw: () => void}} saving the visit, which starts with the history closed
 */
export function editsHandlers(saving) {
  const history = closed();
  histories.set(saving.teamId, history);
  return {
    onAdminEdits: async (action, pressed) => {
      if (!saving.visit.here || (history.loading && action !== "toggle")) return;
      const page = pressed.ownerDocument, held = page.activeElement === pressed;
      if (action === "toggle") history.open = !history.open;
      if (!history.open || history.loading) return saving.draw();
      if (action === "more" && !history.next) return undefined;
      await read(saving, history, { more: action === "more" });
      if (held && saving.visit.here && focusLost(page.activeElement)) page.getElementById(TITLE_ID)?.focus();
      return undefined;
    },
  };
}
