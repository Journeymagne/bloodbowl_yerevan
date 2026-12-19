import { escapeHtml } from "../../core/dom.mjs";
import { getLocale, t } from "../../core/i18n.mjs";
import { adminSeasonUrl } from "../../core/routes.mjs";
import { renderButton, renderFoldButton } from "../../ui/button.mjs";
import { renderCallout } from "../../ui/callout.mjs";
import { activePost, bracketMarkup, teamMarkup, winnerId } from "./board.mjs";

export function selectedEntries(candidates, selected) {
  return candidates.filter((entry) => selected.has(entry.id)).map((entry, i) => ({ ...entry, seed: i + 1 }));
}

function command(visit, action, label, { disabled = false, kind = "primary" } = {}) {
  return renderButton({ kind, label, data: { finalsAction: action }, busy: visit.busy === action,
    disabled: disabled || Boolean(visit.busy && visit.busy !== action) });
}

function minimumRounds(finals) {
  return Math.max(3, finals.currentRound, ...finals.rounds.map((round) => round.roundNumber));
}

function invalidLimit(value, min) {
  return !Number.isInteger(value) || value < min || value > 99;
}

function limitMarkup(value, min, button) {
  const hint = t("finals.limitHint", { min });
  return `<div class="g-finals__actions"><label class="g-finals__limit">${escapeHtml(t("finals.limit"))}`
    + `<input type="number" inputmode="numeric" min="${min}" max="99" required data-round-limit value="${escapeHtml(value)}" `
    + `aria-describedby="finals-limit-hint"></label>${button}</div>`
    + `<small id="finals-limit-hint">${escapeHtml(hint)}</small>`;
}

export function attendanceMarkup(data, visit) {
  const { candidates, ready } = data;
  const entries = selectedEntries(candidates, visit.selected);
  const seeds = new Map(entries.map((entry) => [entry.id, entry.seed]));
  const all = entries.length === candidates.length;
  const rows = candidates.map((entry, i) => {
    const seed = seeds.get(entry.id);
    const label = seed && (seed <= 8 ? `#${seed}` : t("finals.swissShort"));
    return `<label class="g-finals__check"><input type="checkbox" data-attend="${escapeHtml(entry.id)}"${seed ? " checked" : ""}>`
      + `<span>${i + 1}</span>${teamMarkup(entry)}<b>${escapeHtml(label)}</b></label>`;
  }).join("");
  const toggle = renderButton({ label: t(all ? "finals.clear" : "finals.selectAll"), data: { checkAll: !all ? "yes" : "no" } });
  const title = t("finals.attendance", { count: entries.length, total: candidates.length });
  const button = command(visit, "create", t("finals.create"), { disabled: !ready || entries.length < 8 || invalidLimit(visit.limit, 3) });
  const warning = !ready ? renderCallout({ tone: "warn", title: t("finals.incomplete"), href: adminSeasonUrl() }) : "";
  const preview = entries.length ? bracketMarkup({ entries, rounds: [] }, visit.stage) : "";
  return `${warning}<section class="g-finals__panel"><div class="g-finals__bar"><h2 aria-live="polite">${escapeHtml(title)}</h2>${toggle}</div>`
    + `<p>${escapeHtml(t("finals.attendanceHint"))}</p><div class="g-finals__candidates">${rows}</div>`
    + `${limitMarkup(visit.limit, 3, button)}${entries.length < 8 ? `<p>${escapeHtml(t("finals.minTeams"))}</p>` : ""}</section>${preview}`;
}

export function teamName({ team, user }) {
  return t("adminSeason.entryOption", { team: team.name, coach: user.login });
}

function teamSelect(entries, selected, attribute, label) {
  const options = entries.map((entry) => `<option value="${escapeHtml(entry.id)}"${selected === entry.id ? " selected" : ""}>`
    + `${escapeHtml(entry.option ?? teamName(entry))}</option>`).join("");
  return `<select ${attribute} aria-label="${escapeHtml(label)}"><option value="">${escapeHtml(label)}</option>${options}</select>`;
}

function swapMarkup(finals, visit, latest) {
  if (!finals.canSwap || latest?.status !== "draft") return "";
  const teams = new Map(finals.entries.map(entry => [entry.id, entry]));
  const swiss = latest.pairings.filter(pair => !pair.slot);
  const quarters = latest.roundNumber === 1 ? latest.pairings.filter(pair => pair.slot?.startsWith("Q")) : [];
  const choices = [quarters, swiss].filter(group => group.length > 1).flatMap(group => group.flatMap(pair => {
    const table = t("adminSeason.tableN", { table: pair.tableNumber });
    const position = pair.slot || (pair.awayEntryId ? t("finals.swissShort") : t("adminSeason.status.bye").toUpperCase());
    return [pair.homeEntryId, pair.awayEntryId].filter(Boolean).map(id => ({
      id, pair, group, option: `${position} · ${table} · ${teamName(teams.get(id))}`,
    }));
  }));
  if (!choices.length) return "";
  const first = choices.find(entry => entry.id === visit.swapEntry);
  const others = choices.filter(entry => entry.group === first?.group && entry.pair !== first.pair);
  const from = teamSelect(choices, visit.swapEntry, "data-swap-entry", t("finals.swapEntry"));
  const to = teamSelect(others, visit.swapOther, first ? "data-swap-other" : "data-swap-other disabled", t("finals.swapOther"));
  const button = command(visit, "swap", t("finals.swap"), { kind: "outline", disabled: !others.some(entry => entry.id === visit.swapOther) });
  return `<div class="g-finals__actions">${from}${to}${button}</div>`;
}

function enrollmentMarkup(finals, visit, latest) {
  if (!finals.canEnroll || finals.status !== "running" || latest?.status === "draft") return "";
  const options = [["late", visit.data.lateCandidates ?? []], ["restore", finals.entries.filter(entry => entry.withdrawnAt)]];
  return options.map(([action, entries]) => {
    if (!entries.length) return "";
    const select = teamSelect(entries, visit[action], `data-${action}`, t(`finals.${action}Team`));
    const button = command(visit, action, t(`finals.${action}`), {
      kind: "outline", disabled: !entries.some(entry => entry.id === visit[action]),
    });
    return `<div class="g-finals__actions">${select}${button}</div>`;
  }).join("");
}

function finishMarkup(finals, visit) {
  const ties = finals.entries.filter((entry) => finals.bronzeTies.includes(entry.id));
  const decision = ties.length ? teamSelect(ties, visit.bronze, "data-bronze", t("finals.award")) : "";
  const alert = ties.length ? renderCallout({ tone: "warn", title: t("finals.bronzeTie") }) : "";
  const finish = command(visit, "finish", t("finals.finish"), { disabled: ties.length > 0 && !ties.some((entry) => entry.id === visit.bronze) });
  return `${alert}<div class="g-finals__actions">${decision}${finish}</div>`;
}

function progressMarkup(finals, visit, latest) {
  if (latest?.status === "draft") {
    const discard = finals.canDiscard && command(visit, "discard", t("finals.discard"), { kind: "danger-quiet" });
    return `<div class="g-finals__actions">${command(visit, "start", t("adminSeason.start"))}${discard || ""}</div>`;
  }
  if (finals.canFinish) return finishMarkup(finals, visit);
  if (finals.canGenerate) {
    return command(visit, "generate", t("finals.generate", { round: (latest?.roundNumber ?? 0) + 1 }));
  }
  const count = latest?.pairings.filter((pair) => pair.awayEntryId && (pair.resultStatus !== "confirmed" || activePost(pair))).length;
  return count ? `<p>${escapeHtml(t("finals.pending", { count }))}</p>` : "";
}

function withdrawalMarkup(finals, visit, latest) {
  if (finals.status !== "running" || latest?.status === "draft") return "";
  const locked = new Set();
  for (const pair of finals.rounds.flatMap((round) => round.pairings)) {
    if (pair.slot === "F" || activePost(pair) || (pair.resultStatus !== "confirmed" && pair.preparationStatus === "in_progress")) {
      locked.add(pair.homeEntryId).add(pair.awayEntryId);
    }
    if (pair.slot?.startsWith("S")) locked.add(winnerId(pair));
  }
  const active = finals.entries.filter((entry) => !entry.withdrawnAt);
  if (active.length <= 3) return "";
  const available = active.filter((entry) => !locked.has(entry.id));
  if (!available.length) return "";
  const label = t("finals.withdraw");
  const select = teamSelect(available, visit.withdraw, "data-withdraw", t("adminSeason.chooseTeam"));
  const button = command(visit, "withdraw", label, { kind: "danger-quiet", disabled: !visit.withdraw });
  return `<div class="g-finals__actions">${select}${button}</div>`;
}

function roundDecision(finals, visit, latest) {
  const completed = finals.status === "completed";
  const blocked = finals.status === "running" && latest?.status === "draft";
  if (completed ? !finals.canReopen : !finals.canRollback && !blocked) return "";
  const action = completed ? "reopen" : "rollback";
  const button = renderButton({ label: t(`finals.${action}`, { round: finals.currentRound }),
    kind: "danger-quiet", disabled: blocked || Boolean(visit.busy), dialog: true, data: { finalsDialog: action } });
  const hint = blocked ? `<small>${escapeHtml(t("finals.rollbackDraft"))}</small>` : "";
  return `<div class="g-finals__actions">${button}${hint}</div>`;
}

export function controlsMarkup(finals, visit) {
  const latest = [...finals.rounds].sort((a, b) => b.roundNumber - a.roundNumber)[0];
  const decision = roundDecision(finals, visit, latest);
  if (finals.status === "completed") return decision;
  const min = minimumRounds(finals);
  const disabled = invalidLimit(visit.limit, min) || visit.limit === finals.swissRounds;
  const save = command(visit, "limit", t("common.save"), { disabled, kind: "outline" });
  const key = latest?.status === "draft" ? "adminSeason.roundDraft" : "finals.progress";
  const title = latest ? t(key, { round: latest.roundNumber, total: finals.swissRounds }) : t("adminSeason.noRounds");
  return `<section class="g-finals__panel"><div class="g-finals__bar"><h2>${escapeHtml(title)}</h2>`
    + `${progressMarkup(finals, visit, latest)}</div><div class="g-finals__bar"><div>${limitMarkup(visit.limit, min, save)}</div>`
    + `${withdrawalMarkup(finals, visit, latest)}</div>`
    + `${swapMarkup(finals, visit, latest)}${enrollmentMarkup(finals, visit, latest)}${decision}</section>`;
}

function auditDetails(action, details) {
  const { table, otherTable, team, otherTeam, opponent, before, after, rounds, count, previousScore, score, technicalReason } = details;
  const at = number => number && t("adminSeason.tableN", { table: number });
  const parts = [];
  if (action === "swap") parts.push(at(table), team, "↔", at(otherTable), otherTeam);
  else if (action === "finish" && team) parts.push(t("finals.bronze"), team);
  else parts.push(at(table), opponent ? t("adminSeason.vs", { home: team, away: opponent }) : team);
  if (count != null) parts.push(t(action === "create" ? "finals.audit.teams" : "finals.audit.matches", { count }));
  if (rounds) parts.push(t("finals.audit.rounds", { count: rounds }));
  if (before != null && after != null) parts.push(`${before} → ${after}`);
  if (score) parts.push(previousScore ? `${previousScore} → ${score}` : score);
  if (technicalReason) parts.push(t(technicalReason === "no_team" ? "league.technical.no_team" : "league.technical.other"));
  return parts.filter(Boolean).join(" · ");
}

export function auditMarkup(rows, expanded = false) {
  if (!rows?.length) return "";
  const label = t("finals.audit", { count: rows.length });
  const toggle = renderFoldButton({ label, expanded, controls: "finals-audit", data: { finalsAudit: "" } });
  const clock = new Intl.DateTimeFormat(getLocale() === "ru" ? "ru-RU" : "en-GB", { dateStyle: "medium", timeStyle: "short" });
  const list = expanded ? rows.map(({ action, actor, createdAt, roundNumber, details = {} }) => {
    const key = `finals.audit.${action}`;
    const title = t(key) === key ? t("finals.audit.other") : t(key);
    const round = roundNumber && t("teamOverview.round", { round: roundNumber });
    const when = Date.parse(createdAt);
    const time = Number.isFinite(when) ? `<time datetime="${escapeHtml(createdAt)}">${escapeHtml(clock.format(when))}</time>` : "";
    const description = auditDetails(action, details);
    const reason = details.reason ? `<p>${escapeHtml(details.reason)}</p>` : "";
    return `<li><small>${time} · ${escapeHtml(actor)}</small><b>${escapeHtml([round, title].filter(Boolean).join(" · "))}</b>`
      + `${description ? `<div>${escapeHtml(description)}</div>` : ""}${reason}</li>`;
  }).join("") : "";
  return `<div class="g-finals__panel">${toggle}<ol id="finals-audit" class="g-finals__audit" `
    + `aria-label="${escapeHtml(label)}" ${expanded ? 'tabindex="0"' : "hidden"}>${list}</ol></div>`;
}
