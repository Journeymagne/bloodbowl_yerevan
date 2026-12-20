import { escapeHtml } from "../../core/dom.mjs";
import { t } from "../../core/i18n.mjs";
import { gameUrl, teamUrl } from "../../core/routes.mjs";
import { renderButton } from "../../ui/button.mjs";
import { renderCallout } from "../../ui/callout.mjs";
import { icon } from "../../ui/icons.mjs";
import { renderSegmentedControl } from "../../ui/segmented-control.mjs";
import { renderTeamLogo } from "../../ui/team-logo.mjs";

import { bracketStages } from "../../domain/finals-format.mjs";
const names = {
  R: { key: "finals.last16", short: "finals.last16Short" },
  Q: { key: "finals.quarter", short: "finals.quarterShort" },
  S: { key: "finals.semi", short: "finals.semiShort" },
  F: { key: "finals.final" },
};
const confirmed = (pair) => pair?.resultStatus === "confirmed";
const technical = (pair) => confirmed(pair) && pair.resultType === "technical";
export const activePost = (pair) => Boolean(pair.postMatchStatus) && !["not_started", "completed", "adjudicated"].includes(pair.postMatchStatus);
const bye = pair => !pair.awayEntryId && !pair.proxy;
export const pendingGame = pair => !bye(pair) && (!confirmed(pair) || activePost(pair));
export const opponentLabel = mode => mode === "proxy" ? t("finals.proxy") : t("adminSeason.status.bye").toUpperCase();
const draftTag = pair => pair.slot || (!pair.awayEntryId && opponentLabel(pair.proxy ? "proxy" : "bye"));
const sideIds = (pair) => [pair.homeEntryId, pair.awayEntryId];
const members = (finals) => new Map(finals.entries.map((entry) => [entry.id, entry]));
const scores = (pair) => [pair.homeTouchdowns, pair.awayTouchdowns];

export function teamMarkup(entry, detail = "") {
  const { team, user } = entry;
  const status = entry.withdrawn || entry.withdrawnAt ? t("finals.withdrawn") : "";
  const meta = [user.login, detail, status].filter(Boolean).join(" · ");
  return `<span class="g-finals__team">${renderTeamLogo(team, { size: "sm", fallbackHtml: icon("shield", 21) })}`
    + `<span>${escapeHtml(team.name)}<small>${escapeHtml(meta)}</small></span></span>`;
}

/** Stored TDs include the extra one earned in a shootout. Only confirmed totals advance an entry. */
export function winnerId(pair) {
  if (!confirmed(pair) || !pair.awayEntryId) return null;
  const [home, away] = scores(pair);
  if (home == null || away == null || home === away) return null;
  return home > away ? pair.homeEntryId : pair.awayEntryId;
}

function seriesText(series) {
  return t("finals.shootout", { home: series.homeWins, away: series.awayWins });
}

function statusOf(pair) {
  if (pair.roundStatus === "draft") return t("finals.draft");
  if (bye(pair)) return t("finals.byePlus", { points: pair.homePoints });
  if (activePost(pair)) return t("adminSeason.status.post");
  if (technical(pair)) return t("league.technical.other");
  if (confirmed(pair)) return pair.shootout ? seriesText(pair.shootout) : t("adminSeason.status.confirmed");
  if (pair.resultStatus === "awaiting_confirmation") return t("adminSeason.status.awaiting");
  if (pair.preparationStatus === "in_progress") return t("finals.live");
  return t("adminSeason.status.pending");
}

function slotSide(entry, source, won, score) {
  const seed = entry?.seed ?? (typeof source === "number" ? source : null);
  const pending = seed ? "—" : t("finals.winnerOf", { slot: source });
  const logo = entry ? renderTeamLogo(entry.team, { size: "sm", fallbackHtml: icon("shield", 20) }) : "";
  return `<span class="g-finals__side"${won ? " data-winner" : ""}>`
    + `<span class="g-finals__seed">${seed ? `#${escapeHtml(seed)}` : ""}</span>${logo}`
    + `<span class="g-finals__name">${escapeHtml(entry?.team.name || pending)}</span>`
    + `${won ? icon("check", 14) : ""}<b>${escapeHtml(score ?? "–")}</b></span>`;
}

function slotMarkup(slot, pairs, entries, seeded, userId, sources) {
  const pair = pairs.get(slot);
  const winner = winnerId(pair);
  const teams = sources[slot].map((from, i) => {
    if (pair) return entries.get(sideIds(pair)[i]);
    return typeof from === "number" ? seeded.get(from) : entries.get(winnerId(pairs.get(from)));
  });
  const sides = teams.map((entry, i) => slotSide(entry, sources[slot][i], entry && winner === entry.id,
    confirmed(pair) ? scores(pair)[i] : null)).join("");
  const loser = winner && teams.find((entry) => entry && entry.id !== winner);
  const status = pair ? statusOf(pair) : "";
  const transfer = slot !== "F" && loser && !loser.withdrawnAt
    ? `<span class="g-finals__drop">${escapeHtml(t("finals.toSwiss", { team: loser.team.name }))}</span>` : "";
  const tag = pair ? "button" : "div";
  const target = pair ? ` type="button" data-show-pair="${escapeHtml(pair.id)}"` : "";
  const mine = userId && teams.some((entry) => entry?.user.id === userId);
  const flags = (winner ? " data-decided" : "") + (mine ? " data-my-path" : "") + (teams.some(Boolean) ? " data-filled" : "");
  return `<div class="g-finals__node" data-slot="${slot}"${flags}><${tag} class="g-finals__match"${target}>`
    + `<span class="g-finals__matchhead"><b>${slot}</b>${escapeHtml(status)}</span>${sides}${transfer}</${tag}></div>`;
}

export function bracketMarkup(finals, stage, userId) {
  const pairs = new Map(finals.rounds.flatMap((round) => round.pairings
    .filter((pair) => pair.slot).map((pair) => [pair.slot, { ...pair, roundStatus: round.status }])));
  const entries = members(finals);
  const seeded = new Map(finals.entries.map((entry) => [entry.seed, entry]));
  const stages = bracketStages(finals.playoffSize).map(s => ({ ...s, ...names[s.value] }));
  const active = stages.filter(s => pairs.has(s.slots[0])).at(-1) ?? stages[0];
  const selected = stages.some(s => s.value === stage) ? stage : active.value;
  const tabs = renderSegmentedControl({ label: t("finals.bracket"), selected, data: { segGroup: "stage" },
    items: stages.map(({ value, key, short }) => ({ value, label: t(short ?? key) })) });
  const columns = stages.map(({ value, key, slots, sources }) =>
    `<div class="g-finals__stage" data-stage="${value}"${value === selected ? " data-visible" : ""}>`
    + `<h3>${escapeHtml(t(key))}</h3><div class="g-finals__nodes">`
    + slots.map((slot) => slotMarkup(slot, pairs, entries, seeded, userId, sources)).join("")
    + "</div></div>").join("");
  return `<section class="g-finals__draw"><h2>${escapeHtml(t("finals.bracket"))}</h2>${tabs}`
    + `<div class="g-finals__tree">${columns}</div><p>${escapeHtml(t("finals.drop"))}</p></section>`;
}

function seriesDetails(pair) {
  if (!confirmed(pair) || !pair.shootout) return "";
  const field = Math.min(...scores(pair));
  const rolls = pair.shootout.rolls.map(({ home, away }) => `${home}–${away}`).join(" · ");
  return `<small>${escapeHtml(t("finals.field", { home: field, away: field }))} · ${escapeHtml(rolls)}</small>`;
}

function rowMarkup(pair, entries, { userId, admin }, current) {
  const home = entries.get(pair.homeEntryId);
  const away = entries.get(pair.awayEntryId);
  const mine = userId && [home, away].some((entry) => entry?.user.id === userId);
  const eligible = current && admin && !bye(pair) && !home.withdrawnAt && !away?.withdrawnAt;
  const canEdit = eligible && ["not_started", "adjudicated"].includes(pair.postMatchStatus) && pair.preparationStatus !== "in_progress";
  const canForce = eligible && !confirmed(pair) && (activePost(pair) ||
    (pair.preparationStatus === "in_progress" && pair.postMatchStatus === "not_started"));
  const action = canForce ? renderButton({ label: t("finals.force"), kind: "danger-quiet", dialog: true, data: { forceScore: pair.id } })
    : canEdit ? renderButton({ label: t(confirmed(pair) ? "finals.correction" : "adminSeason.result"),
      dialog: true, data: { editScore: pair.id } }) : "";
  const open = mine && !bye(pair) && pair.roundStatus !== "draft"
    ? renderButton({ label: t("finals.openGame"), href: gameUrl(pair.id) })
    : mine && current && pair.byeAwarded ? renderButton({ label: t("teamRoster.heading"), href: teamUrl(home.team, "roster") }) : "";
  const score = confirmed(pair) && !bye(pair)
    ? `<strong>${escapeHtml(t("adminSeason.score", { home: pair.homeTouchdowns, away: pair.awayTouchdowns,
      homeCas: pair.homeCasualties, awayCas: pair.awayCasualties }))}</strong>`
      + `<small>${escapeHtml(t("finals.points", { home: pair.homePoints, away: pair.awayPoints }))}</small>`
    : pair.byeAwarded ? `<strong>${escapeHtml(pair.homeTouchdowns)}–${escapeHtml(pair.awayTouchdowns)}</strong>` : "";
  const opponent = pair.proxy ? `<span class="g-finals__team">${escapeHtml(t("finals.proxy"))}</span>` : away ? teamMarkup(away) : "";
  const award = pair.byeAwarded ? `<small>${escapeHtml(t("finals.byeMvp"))}</small>` : "";
  const status = technical(pair) && pair.technicalReason === "no_team" ? t("league.technical.no_team") : statusOf(pair);
  const place = `${pair.slot || t("finals.swissShort")} · ${t("adminSeason.tableN", { table: pair.tableNumber })}`;
  return `<li class="g-finals__pair" data-pair-row="${escapeHtml(pair.id)}" tabindex="-1"${mine ? " data-mine" : ""}>`
    + `<div><small>${escapeHtml(place)}</small>${teamMarkup(home)}${opponent}</div>`
    + `<div>${score}<small>${escapeHtml(status)}</small>${award}${seriesDetails(pair)}</div>`
    + (open || action ? `<div class="g-finals__actions">${open}${action}</div>` : "") + "</li>";
}

function draftCard(entry, pair, group, visit, selected) {
  const label = teamMarkup(entry);
  if (!group || entry.withdrawnAt) return `<div class="g-finals__card">${label}</div>`;
  const picked = visit.swapEntry === entry.id;
  const target = selected && selected !== pair;
  const swapped = visit.lastSwap?.ids.includes(entry.id);
  const table = t("finals.swapTable", { table: pair.tableNumber });
  const name = [table, entry.team.name, entry.user.login, draftTag(pair)]
    .filter(Boolean).join(" · ");
  return `<button type="button" class="g-finals__card" data-swap-team="${escapeHtml(entry.id)}"`
    + ` data-swap-group="${group}" data-swap-table="${escapeHtml(pair.tableNumber)}" aria-label="${escapeHtml(name)}"`
    + ` aria-pressed="${picked}"${target ? " data-swap-target" : ""}${swapped ? " data-swapped" : ""}`
    + `${visit.busy ? " disabled" : ""}>${label}<span class="g-finals__grip" aria-hidden="true"></span></button>`;
}

function draftTables(pairs, entries, visit, title, group) {
  if (!pairs.length) return "";
  const selected = group && pairs.find(pair => sideIds(pair).includes(visit.swapEntry));
  const tables = pairs.map(pair => {
    const cards = sideIds(pair).filter(Boolean).map(id => draftCard(entries.get(id), pair, group, visit, selected)).join("");
    const table = t("finals.swapTable", { table: pair.tableNumber });
    const tag = draftTag(pair);
    const edit = !pair.slot && !sideIds(pair).some(id => entries.get(id)?.withdrawnAt)
      ? renderButton({ label: t(pair.awayEntryId ? "finals.split" : "finals.opponent"), dialog: true,
        data: { editOpponent: pair.id }, disabled: !!visit.busy }) : "";
    return `<li class="g-finals__table" data-pair-row="${escapeHtml(pair.id)}" tabindex="-1">`
      + `<div class="g-finals__tablehead">${escapeHtml(table)}${tag ? `<b>${escapeHtml(tag)}</b>` : ""}${edit}</div>${cards}</li>`;
  }).join("");
  return `<section class="g-finals__group"><h3>${escapeHtml(title)}</h3><ul class="g-finals__tables">${tables}</ul></section>`;
}

function draftHint(visit, entries) {
  const { swapEntry, lastSwap, busy } = visit;
  const hint = busy === "swap" ? t("finals.swapSaving")
    : swapEntry ? t("finals.swapPicked", { team: entries.get(swapEntry).team.name })
    : lastSwap ? t("finals.swapSaved", lastSwap)
    : visit.swapUndone ? t("finals.swapUndone") : t("finals.swapHint");
  const action = swapEntry ? renderButton({ kind: "outline", label: t("common.cancel"), data: { cancelSwap: "" }, disabled: !!busy })
    : lastSwap ? renderButton({ kind: "outline", label: t("finals.swapUndo"), data: { undoSwap: "" }, disabled: !!busy }) : "";
  return `<div class="g-finals__bar g-finals__hint"><p role="status">${escapeHtml(hint)}</p>${action}</div>`;
}

function draftMarkup(round, entries, visit) {
  const sorted = [...round.pairings].sort((a, b) => a.tableNumber - b.tableNumber);
  const upper = sorted.filter(pair => pair.slot);
  const swiss = sorted.filter(pair => !pair.slot);
  const opening = round.roundNumber === 1 && upper.length > 1;
  const title = names[upper[0]?.slot[0]]?.key;
  return (opening || swiss.length > 1 ? draftHint(visit, entries) : "")
    + draftTables(upper, entries, visit, title && t(title), opening && upper[0].slot[0])
    + draftTables(swiss, entries, visit, t("finals.swissShort"), swiss.length > 1 && "swiss");
}

export function roundsMarkup(finals, visit) {
  const rounds = [...finals.rounds].sort((a, b) => b.roundNumber - a.roundNumber);
  const selected = rounds.find((r) => r.roundNumber === visit.round) ?? rounds[0];
  if (!selected) return "";
  const options = rounds.map(({ roundNumber, status }) => {
    const key = { started: "adminSeason.roundOn", completed: "adminSeason.roundOver", draft: "adminSeason.roundDraft" }[status];
    return `<option value="${escapeHtml(roundNumber)}"${selected.roundNumber === roundNumber ? " selected" : ""}>`
      + `${escapeHtml(t(key, { round: roundNumber }))}</option>`;
  }).join("");
  const entries = members(finals);
  const editable = selected === rounds[0] && selected.status === "started" && finals.status === "running";
  const draft = selected === rounds[0] && selected.status === "draft" && visit.admin && finals.canSwap;
  const list = draft ? draftMarkup(selected, entries, visit)
    : `<ul class="g-finals__pairs">` + [...selected.pairings].sort((a, b) => a.tableNumber - b.tableNumber)
      .map((pair) => rowMarkup({ ...pair, roundStatus: selected.status }, entries, visit, editable)).join("") + "</ul>";
  const rematches = selected.rematches ? `<p>${escapeHtml(t("finals.rematches", { count: selected.rematches }))}</p>` : "";
  return `<section class="g-finals__panel"><div class="g-finals__bar"><h2>${escapeHtml(t("finals.pairs"))}</h2>`
    + `<select data-round aria-label="${escapeHtml(t("finals.pairs"))}">${options}</select></div>${rematches}`
    + `${list}</section>`;
}

export function coachMatchMarkup(finals, userId) {
  if (!userId) return "";
  const entries = members(finals);
  const pair = finals.rounds.find((r) => r.status === "started")?.pairings.find((p) =>
    pendingGame(p) && sideIds(p).some((id) => entries.get(id)?.user.id === userId));
  if (!pair) return "";
  return renderCallout({ title: t("finals.mine", { table: pair.tableNumber }), href: gameUrl(pair.id),
    sub: sideIds(pair).map((id) => id ? entries.get(id).team.name : t("finals.proxy")).join(" — ") });
}

function standingMarkup(row, userId) {
  const dropped = { RF: "finals.fromR", QF: "finals.fromQ", SF: "finals.fromS" }[row.droppedFrom];
  const details = [dropped && t(dropped), row.byes && `${t("adminSeason.status.bye")} × ${row.byes}`].filter(Boolean).join(" · ");
  const stats = [row.games, row.wins, row.losses, row.touchdowns, row.casualties, row.points];
  return `<tr${userId && userId === row.user.id ? " data-mine" : ""}><td>${escapeHtml(row.rank ?? "—")}</td>`
    + `<th scope="row">${teamMarkup(row, details)}</th>${stats.map((n) => `<td>${escapeHtml(n)}</td>`).join("")}</tr>`;
}

/** Both tables follow the server's order, including withdrawn entries and the bronze decision. */
export function standingsMarkup(rows, userId, overall = false) {
  const columns = ["rank", "team", "games", "wins", "losses", "td", "cas", "points"];
  const header = columns.map((key) => {
    const stat = key === "cas" || key === "td";
    const label = t(stat ? `adminSeason.${key}` : `league.col.${key}`);
    const name = stat ? label : t(`league.colName.${key}`);
    return `<th scope="col" aria-label="${escapeHtml(name)}">${escapeHtml(label)}</th>`;
  }).join("");
  const title = t(overall ? "finals.overall" : "finals.swiss");
  const order = rows.length ? t("finals.swissNote") + " " + t("league.order") : t("finals.noSwiss");
  const note = overall ? "" : `<p>${escapeHtml(order)}</p>`;
  const body = rows.map((row) => standingMarkup(row, userId)).join("");
  const table = `<div class="g-finals__scroll"><table aria-label="${escapeHtml(title)}"><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table></div>`;
  return `<section class="g-finals__panel"><h2>${escapeHtml(title)}</h2>${note}${rows.length ? table : ""}</section>`;
}

export function podiumMarkup(finals) {
  const medals = ["finals.champion", "finals.runnerUp", "finals.bronze"];
  const places = medals.map((key, i) => {
    const row = finals.ranking.find((r) => r.rank === i + 1);
    if (!row || (i === 2 && finals.bronzeTies.length && finals.status !== "completed")) return "";
    return `<li><b>${i + 1}</b><div><small>${escapeHtml(t(key))}</small>${teamMarkup(row)}</div></li>`;
  }).join("");
  return places ? `<ol class="g-finals__podium">${places}</ol>` : "";
}
