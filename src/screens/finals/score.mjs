import { withAutoRoll } from "../../ui/auto-roll.mjs";
import { escapeHtml } from "../../core/dom.mjs";
import { t } from "../../core/i18n.mjs";
import { scoreShootout } from "../../domain/post-match/shootout.mjs";
import { renderButton } from "../../ui/button.mjs";
import { renderCallout } from "../../ui/callout.mjs";
import { renderSegmentedControl } from "../../ui/segmented-control.mjs";
import { renderSheet } from "../../ui/sheet.mjs";
import { renderTextField } from "../../ui/text-field.mjs";
import { teamName } from "./admin.mjs";
import { opponentLabel } from "./board.mjs";

const sides = ["home", "away"];
const fields = ["homeTouchdowns", "awayTouchdowns", "homeCasualties", "awayCasualties"];
const tied = (draft) => draft.homeTouchdowns !== "" && draft.homeTouchdowns === draft.awayTouchdowns;

export function resultDraft(pair) {
  const technical = pair.resultType === "technical";
  const draft = {
    pairingId: pair.id,
    mode: technical ? "technical" : "played",
    winner: technical ? (pair.homeTouchdowns > pair.awayTouchdowns ? "home" : "away") : "",
    technicalReason: pair.technicalReason ?? "",
    rolls: [...(pair.shootout?.rolls ?? [])],
    next: {},
  };
  for (const side of sides) {
    const score = pair[`${side}Touchdowns`];
    draft[`${side}Touchdowns`] = score == null || technical ? "" : score - (pair.shootout?.winner === side ? 1 : 0);
    draft[`${side}Casualties`] = pair[`${side}Casualties`] ?? 0;
  }
  return draft;
}

/** The server adds the shootout touchdown. Send only field scores and the original pairs of dice. */
export function resultBody(draft) {
  const { mode, pairingId, winner, technicalReason } = draft;
  if (mode === "technical") {
    if (!sides.includes(winner) || !["no_team", "other"].includes(technicalReason)) return null;
    return { pairingId, mode, winner, technicalReason };
  }
  const body = { pairingId, mode };
  for (const key of fields) {
    const value = draft[key];
    if (!Number.isInteger(value) || value < 0 || value > 99) return null;
    body[key] = value;
  }
  if (tied(draft)) {
    try {
      const series = scoreShootout(draft.rolls);
      if (!series.winner) return null;
      body.rolls = series.rolls;
    } catch {
      return null;
    }
  }
  return body;
}

function choose(attribute, label, options, selected) {
  const choices = options.map(([value, text]) => `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(text)}</option>`);
  return `<label>${escapeHtml(label)}<select ${attribute}><option value="">—</option>${choices.join("")}</select></label>`;
}

function technicalMarkup(names, draft) {
  return choose("data-technical-winner", t("adminSeason.winner"), sides.map((side) => [side, names[side]]), draft.winner)
    + choose("data-technical-reason", t("adminSeason.reason"), [
      ["no_team", t("adminSeason.reason.no_team")], ["other", t("adminSeason.reason.other")],
    ], draft.technicalReason);
}

function diceMarkup(names, draft) {
  const series = scoreShootout(draft.rolls);
  const number = series.rolls.length + 1;
  const dice = [1, 2, 3, 4, 5, 6].map((face) => [face, face]);
  const next = sides.map((side) => {
    const label = t("finals.roll", { number, team: names[side] });
    return withAutoRoll(choose(`data-face="${side}"`, label, dice, draft.next[side]), 6, label);
  });
  const pair = series.winner ? renderCallout({ title: t("finals.seriesWinner", { team: names[series.winner] }) })
    : `<div class="g-finals__fields">${next.join("")}</div>`;
  const rolls = series.rolls.map(({ home, away }) => `${home}–${away}`).join(" · ");
  const undo = rolls && renderButton({ label: t("finals.undoRoll"), data: { undoRoll: "" } });
  return `<h3>${escapeHtml(t("shootout.title"))}</h3><p>${escapeHtml(t("finals.rollsHelp"))}</p>`
    + `<b aria-live="polite">${escapeHtml(t("finals.shootout", { home: series.homeWins, away: series.awayWins }))}</b>`
    + `<small>${escapeHtml(rolls)}</small>${pair}${undo}`;
}

function playedMarkup(names, draft) {
  const rows = sides.map((side) => {
    const fields = ["Touchdowns", "Casualties"].map((stat) => {
      const field = `${side}${stat}`;
      const name = t(stat === "Touchdowns" ? "adminSeason.td" : "adminSeason.cas");
      return `<label>${escapeHtml(name)}<input type="number" min="0" max="99" required inputmode="numeric" `
        + `data-score-field="${field}" value="${escapeHtml(draft[field])}" aria-label="${escapeHtml(t("adminSeason.counter", { team: names[side], counter: name }))}"></label>`;
    });
    return `<div class="g-finals__scores"><b>${escapeHtml(names[side])}</b>${fields.join("")}</div>`;
  });
  return `<p>${escapeHtml(t("finals.scoreNote"))}</p>${rows.join("")}${tied(draft) ? diceMarkup(names, draft) : ""}`;
}

export function actionReason(draft) {
  const reason = draft.reason?.trim();
  return reason && reason.length <= 500 ? reason : "";
}

function editorMarkup({ action, title, sub, content = "", draft, busy, error, disabled = false }) {
  const decision = ["rollback", "reopen", "force"].includes(action);
  const reason = decision ? renderTextField({ id: "finals-reason", name: "reason", label: t("finals.reason"),
    value: draft.reason, required: true, multiline: true, readonly: busy, help: t("finals.reasonHelp"),
    error: draft.reason && !actionReason(draft) ? t("error.FINALS_REASON") : "" }) : "";
  const note = error ? `<div role="alert">${renderCallout({ tone: "danger", title: error })}</div>` : "";
  return renderSheet({
    id: "finals-editor", title, sub,
    bodyHtml: `<div class="g-finals__editor">${content}${reason}${note}</div>`,
    footHtml: renderButton({ label: decision ? title : t("adminSeason.save"), kind: decision ? "danger" : "primary",
      data: { finalsAction: action }, busy, dialog: decision, disabled: disabled || (decision && !actionReason(draft)) }),
  });
}

export function decisionMarkup({ action, draft }, finals, busy, error) {
  const title = t(`finals.${action}`, { round: finals.currentRound });
  const content = renderCallout({ tone: "warn", title: t(`finals.${action}Warning`, { round: finals.currentRound }) });
  return editorMarkup({ action, title, sub: finals.name, content, draft, busy, error });
}

export function opponentEditor(pair, pairs, entries) {
  const others = pair.awayEntryId ? [] : pairs.filter(other =>
    !other.slot && !other.awayEntryId && other.id !== pair.id && !entries.find(e => e.id === other.homeEntryId)?.withdrawnAt);
  const mode = pair.awayEntryId ? "" : pair.proxy ? "proxy" : "bye";
  return { action: "opponent", pair, others, draft: { mode, otherMode: "" } };
}

export function opponentBody({ pair, others, draft }) {
  const { mode, otherMode } = draft;
  const base = { pairingId: pair.id, entryId: pair.homeEntryId };
  const choices = ["bye", "proxy"];
  if (pair.awayEntryId) {
    return choices.includes(mode) && choices.includes(otherMode) ? { ...base, mode, otherMode } : null;
  }
  if (others.some(other => mode === `pair:${other.id}`)) return { ...base, mode: "pair", otherPairingId: mode.slice(5) };
  return choices.includes(mode) && mode !== (pair.proxy ? "proxy" : "bye") ? { ...base, mode } : null;
}

export function opponentMarkup(sheet, entries, busy, error) {
  const { pair, others, draft } = sheet;
  const name = id => teamName(entries.find(entry => entry.id === id));
  const table = item => t("finals.swapTable", { table: item.tableNumber });
  const options = ["bye", "proxy"].map(mode => [mode, opponentLabel(mode)]);
  const matches = others.map(other => [`pair:${other.id}`, `${table(other)} · ${name(other.homeEntryId)}`]);
  const home = choose("data-opponent", name(pair.homeEntryId), [...options, ...matches], draft.mode);
  const away = pair.awayEntryId ? choose("data-other-opponent", name(pair.awayEntryId), options, draft.otherMode) : "";
  const intro = away ? t("finals.splitHint") : others.length ? t("finals.pairHint") : "";
  const content = (intro ? `<p>${escapeHtml(intro)}</p>` : "") + home + away
    + `<p>${escapeHtml(t("finals.byeHint"))}</p><p>${escapeHtml(t("finals.proxyHint"))}</p>`;
  return editorMarkup({ action: sheet.action, title: t("finals.opponent"), sub: table(pair),
    content, busy, error, disabled: !opponentBody(sheet) });
}

function sideNames(pair, entries) {
  const teams = sides.map((side) => entries.find((entry) => entry.id === pair[`${side}EntryId`]));
  if (pair.proxy) return { home: teamName(teams[0]), away: t("finals.proxy") };
  const duplicate = teams[0].team.name.trim().toLowerCase() === teams[1].team.name.trim().toLowerCase();
  return Object.fromEntries(teams.map(({team, user}, index) => [sides[index],
    duplicate ? t("adminSeason.entryOption", { team: team.name, coach: user.login }) : team.name]));
}

export function forceConfirmation({ pair, draft }, entries) {
  const names = sideNames(pair, entries);
  const series = draft.mode === "played" && tied(draft) ? scoreShootout(draft.rolls) : null;
  const score = draft.mode === "technical" ? t("finals.technicalWinner", { team: names[draft.winner] })
    : t("adminSeason.score", { home: draft.homeTouchdowns + Number(series?.winner === "home"),
      away: draft.awayTouchdowns + Number(series?.winner === "away"), homeCas: draft.homeCasualties, awayCas: draft.awayCasualties });
  return t("finals.forceConfirm", { teams: t("adminSeason.vs", names), score });
}

export function resultMarkup(pair, entries, draft, busy = false, error = "", action = "result") {
  const names = sideNames(pair, entries);
  const mode = renderSegmentedControl({ label: t("adminSeason.mode"), selected: draft.mode, data: { segGroup: "score" },
    items: [{ value: "played", label: t("adminSeason.mode.played") }, { value: "technical", label: t("adminSeason.mode.technical") }] });
  const warning = action === "force" ? renderCallout({ tone: "warn", title: t("finals.forceWarning") }) : "";
  const title = action === "force" ? t("finals.force") : t(pair.resultStatus === "confirmed" ? "finals.correction" : "adminSeason.col.action");
  const fields = draft.mode === "technical" ? technicalMarkup(names, draft) : playedMarkup(names, draft);
  return editorMarkup({ action, title, sub: t("adminSeason.vs", names), content: warning + mode + fields,
    draft, busy, error, disabled: !resultBody(draft) });
}
