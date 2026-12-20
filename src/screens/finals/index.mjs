import { wireAutoRolls } from "../../ui/auto-roll.mjs";
import { escapeHtml, focusLost, listenerGroup } from "../../core/dom.mjs";
import { t } from "../../core/i18n.mjs";
import { onScreenLeave } from "../../core/screen-lifecycle.mjs";
import { state } from "../../core/state.mjs";
import { view } from "../../core/view.mjs";
import { adminRequest } from "../../data/admin.mjs";
import { invalidateGames } from "../../data/games.mjs";
import { renderButton } from "../../ui/button.mjs";
import { renderCallout } from "../../ui/callout.mjs";
import { renderPageHead } from "../../ui/page-head.mjs";
import { wireSegmentedControls } from "../../ui/segmented-control.mjs";
import { confirmAction, patchWithModal, wireSheets } from "../../ui/sheet.mjs";
import { adminHeadMarkup, adminRefusalMarkup, isAdminViewer } from "../admin/frame.mjs";
import { attendanceMarkup, auditMarkup, controlsMarkup, selectedEntries, teamName } from "./admin.mjs";
import { bracketMarkup, coachMatchMarkup, podiumMarkup, roundsMarkup, standingsMarkup } from "./board.mjs";
import { wireDraftCards } from "./swap.mjs";
import { actionReason, decisionMarkup, forceConfirmation, opponentBody, opponentEditor, opponentMarkup,
  resultBody, resultDraft, resultMarkup } from "./score.mjs";

const url = (id, admin) => (admin ? "#/administration/finals" : "#/finals") + (id ? `/${encodeURIComponent(id)}` : "");
const endpoint = (id) => "/api/finals" + (id ? `/${encodeURIComponent(id)}` : "");
const unavailable = (code) => ["NOT_AUTHORIZED", "ADMIN_REQUIRED", "OTHER_TAB", "FINALS_NOT_FOUND"].includes(code);

function navigation(visit) {
  const { id, admin, data } = visit;
  const archive = data?.archive ?? [];
  const options = archive.map((entry) => `<option value="${escapeHtml(entry.id)}"${id === entry.id ? " selected" : ""}>${escapeHtml(entry.name)}</option>`);
  const selector = archive.length ? `<select data-archive aria-label="${escapeHtml(t("finals.archive"))}">`
    + `<option value="">${escapeHtml(t("finals.current"))}</option>${options.join("")}</select>` : "";
  const seasons = renderButton({ label: t("wrap.title"), href: "#/seasons" });
  const link = isAdminViewer() ? renderButton({ label: t(admin ? "finals.public" : "finals.manage"), href: url(id, !admin) }) : "";
  const refresh = renderButton({ label: t(visit.error ? "administration.again" : "common.refresh"), data: { finalsReload: "" }, busy: visit.busy === "read" });
  return `<div class="g-finals__actions">${selector}${seasons}${link}${refresh}</div>`;
}

function content(visit) {
  const { data, admin, userId } = visit;
  if (!data) return visit.error ? "" : `<p role="status">${escapeHtml(t("administration.reading"))}</p>`;
  const { finals } = data;
  const log = admin ? auditMarkup(data.audit, visit.auditOpen) : "";
  if (!finals) {
    if (data.season?.playoffPlaces === null) return renderCallout({
      title: t("format.none"), sub: t("format.standings"),
      href: admin ? "#/seasons/" + data.season.id : "#/season",
    });
    if (admin && data.season) return log + attendanceMarkup(data, visit);
    return renderCallout({ title: t(data.season ? "finals.empty" : "finals.noSeason"), sub: t("finals.format", { size: data.season?.playoffPlaces ?? 8 }) });
  }
  const completed = finals.status === "completed";
  const podium = podiumMarkup(finals);
  const controls = admin ? controlsMarkup(finals, visit) : "";
  const tie = !admin && finals.bronzeTies.length ? renderCallout({ title: t("finals.bronzeTie"), tone: "warn" }) : "";
  const board = bracketMarkup(finals, visit.stage, userId);
  const rounds = roundsMarkup(finals, visit);
  const swiss = standingsMarkup(finals.swiss, userId);
  const ranking = completed ? standingsMarkup(finals.ranking, userId, true) : "";
  return coachMatchMarkup(finals, userId) + podium + controls + log + tie
    + (admin && !completed ? rounds + board + swiss : board + ranking + swiss + rounds);
}

function page(visit) {
  if (visit.admin && !isAdminViewer()) return adminRefusalMarkup();
  const { data, admin, sheet, error } = visit;
  const finals = data?.finals;
  const name = finals?.name ?? data?.season?.name;
  const progress = finals?.status === "running" ? t("finals.progress", { round: finals.currentRound, total: finals.swissRounds }) : "";
  const sub = [name, finals?.status === "completed" ? t("finals.completed") : progress].filter(Boolean).join(" · ");
  const head = { title: t(admin ? "finals.manage" : "finals.title"), sub, phone: true };
  const heading = admin ? adminHeadMarkup({ ...head, section: "finals" }) : renderPageHead({ ...head, metaHtml: navigation(visit) });
  const failure = error && !sheet ? renderCallout({ title: error, tone: "danger" }) : "";
  const dialog = !sheet ? "" : sheet.action === "opponent" ? opponentMarkup(sheet, finals.entries, !!visit.busy, error)
    : sheet.pair ? resultMarkup(sheet.pair, finals.entries, sheet.draft, !!visit.busy, error, sheet.action)
    : decisionMarkup(sheet, finals, !!visit.busy, error);
  return `<div class="g-finals" data-screen="${admin ? "admin-finals" : "finals"}">${heading}`
    + `<div class="g-finals__body">${admin ? navigation(visit) : ""}<div role="alert">${failure}</div>${content(visit)}</div>${dialog}</div>`;
}

function draw(visit) {
  if (!visit.here) return;
  patchWithModal(view, page(visit), visit.sheet ? "#finals-editor" : "");
  const tree = view.querySelector(".g-finals__tree");
  if (tree?.clientWidth && tree.scrollWidth > tree.clientWidth) tree.scrollLeft = tree.querySelector("[data-visible]").offsetLeft;
}

function accept(visit, data) {
  // An authenticated administrator gets drafts from the API, including while previewing the public page.
  if (!visit.admin && data.finals) {
    const finals = data.finals;
    data = { ...data, finals: finals.status === "draft" ? null : { ...finals, rounds: finals.rounds.filter((r) => r.status !== "draft") } };
  }
  Object.assign(visit, { data, limit: data.finals?.swissRounds ?? data.season?.finalsRounds ?? 3, round: null, stage: "", sheet: null,
    withdraw: "", bronze: "", swapEntry: "", lastSwap: null, swapUndone: false, late: "", restore: "", selected: new Set() });
}

async function read(visit, warning = "") {
  if (visit.busy || !visit.here) return;
  Object.assign(visit, { busy: "read", error: warning });
  draw(visit);
  const { answer, refusal, code } = await adminRequest(endpoint(visit.id) + (visit.admin ? "?admin=1" : ""));
  if (!visit.here) return;
  if (visit.admin && (unavailable(code) ||
    (answer?.season && !answer.finals && !Array.isArray(answer.candidates)))) {
    Object.assign(visit, { data: null, sheet: null, error: refusal || t("error.ADMIN_REQUIRED") });
  } else if (answer && typeof answer === "object" && "finals" in answer) accept(visit, answer);
  else visit.error = refusal || t("request.noAnswer");
  visit.busy = "";
  draw(visit);
}

function requestFor(visit, action, swap) {
  const { candidates, finals } = visit.data;
  const swissRounds = visit.limit;
  if (action === "create") {
    const entryIds = selectedEntries(candidates, visit.selected).map((entry) => entry.id);
    return { path: endpoint(), body: { entryIds, swissRounds } };
  }
  const body = { revision: finals.revision };
  if (["rollback", "reopen", "force"].includes(action)) {
    body.reason = actionReason(visit.sheet.draft);
    if (!body.reason) return null;
  }
  if (action === "result" || action === "force") {
    const result = resultBody(visit.sheet.draft);
    if (!result) return null;
    Object.assign(body, result);
  }
  if (action === "swap") Object.assign(body, { entryId: swap.ids[0], otherEntryId: swap.ids[1] });
  if (action === "opponent") {
    const change = opponentBody(visit.sheet);
    if (!change) return null;
    Object.assign(body, change);
  }
  if (["withdraw", "late", "restore"].includes(action)) body.entryId = visit[action];
  if (action === "finish" && visit.bronze) body.bronzeEntryId = visit.bronze;
  if (action === "limit") body.swissRounds = swissRounds;
  return { path: `${endpoint(finals.id)}/${action}`, body };
}

function confirmMessage(visit, action) {
  const { finals } = visit.data;
  if (action === "finish") return t("finals.finishConfirm");
  if (action === "rollback" || action === "reopen") {
    return t(`finals.${action}Confirm`, { name: finals.name, round: finals.currentRound });
  }
  if (action === "force") return forceConfirmation(visit.sheet, finals.entries);
  if (action === "discard") return t("finals.discardConfirm", { round: finals.currentRound + 1 });
  const name = (id) => teamName(finals.entries.find(entry => entry.id === id));
  if (action === "late") return t("finals.lateConfirm", { team: teamName(visit.data.lateCandidates.find(entry => entry.id === visit.late)) });
  if (action === "restore" || action === "withdraw") return t(`finals.${action}Confirm`, { team: name(visit[action]) });
  return "";
}

async function send(visit, button, swap = null) {
  if (!visit.here || visit.busy || button.hasAttribute("disabled") || !isAdminViewer()) return;
  const action = swap ? "swap" : button.dataset.finalsAction;
  const request = requestFor(visit, action, swap);
  if (!request) return;
  const message = confirmMessage(visit, action);
  const destructive = ["withdraw", "discard", "rollback", "reopen", "force"].includes(action);
  if (message && !await confirmAction({ message, confirmLabel: button.textContent, destructive })) return;
  if (!visit.here || visit.busy || !isAdminViewer()) return;
  Object.assign(visit, { busy: action, error: "" });
  draw(visit);
  const outcome = await adminRequest(request.path, { method: "POST", body: request.body });
  const reread = outcome.unknown || ["FINALS_CHANGED", "FINALS_LOCKED", "POST_RESULT_LOCKED"].includes(outcome.code)
    || (outcome.answer && (typeof outcome.answer !== "object" || !("finals" in outcome.answer)));
  // A commissioner may also be playing. Refresh the shell even after navigation or a lost reply.
  const affectsGames = ["start", "result", "withdraw", "late", "restore", "swap", "opponent", "force", "reopen", "rollback"].includes(action);
  if (affectsGames && (outcome.answer || reread)) void invalidateGames();
  if (!visit.here) return;
  visit.busy = "";
  if (reread || unavailable(outcome.code)) Object.assign(visit, { data: null, sheet: null });
  if (reread) return read(visit, outcome.refusal || t("administration.mayHaveWritten"));
  if (outcome.answer) {
    if (action === "discard" && !outcome.answer.finals && visit.id) {
      location.hash = url("", true);
      return;
    }
    accept(visit, outcome.answer);
    if (swap && outcome.answer.finals?.revision === request.body.revision + 1) {
      if (swap.undo) visit.swapUndone = true;
      else visit.lastSwap = swap;
    }
  } else visit.error = outcome.refusal;
  draw(visit);
  if (visit.error) (view.querySelector('dialog [role="alert"]') ?? view.querySelector('[role="alert"]'))?.scrollIntoView?.({ block: "nearest" });
  else if (swap) {
    const moved = [...view.querySelectorAll("[data-swap-team]")].find(card => card.dataset.swapTeam === swap.ids[0]);
    moved?.focus({ preventScroll: true });
  } else if (action === "opponent") {
    const edited = [...view.querySelectorAll("[data-edit-opponent]")].find(button => button.dataset.editOpponent === request.body.pairingId);
    (edited ?? view.querySelector("h1"))?.focus();
  } else if (focusLost(document.activeElement)) {
    const home = request.body.pairingId ? [...view.querySelectorAll("[data-edit-score]")].find((node) => node.dataset.editScore === request.body.pairingId) : null;
    (home ?? view.querySelector("h1"))?.focus();
  }
}

function update(visit, changed) {
  if (visit.busy) return;
  visit.error = "";
  Object.assign(visit, changed);
  draw(visit);
}

function editorEvents(visit, events) {
  events.on("click", "[data-finals-dialog]", (_, button) => {
    if (button.hasAttribute("disabled")) return;
    update(visit, { sheet: { action: button.dataset.finalsDialog, draft: { reason: "" } } });
  });
  const open = (action, id) => {
    const pair = visit.data.finals.rounds.flatMap(round => round.pairings).find(item => item.id === id);
    if (pair) update(visit, { sheet: { action, pair, draft: resultDraft(pair) } });
  };
  events.on("click", "[data-edit-score]", (_, button) => open("result", button.dataset.editScore));
  events.on("click", "[data-force-score]", (_, button) => open("force", button.dataset.forceScore));
  events.on("click", "[data-edit-opponent]", (_, button) => {
    if (button.hasAttribute("disabled")) return;
    const { entries, rounds } = visit.data.finals;
    const pairs = rounds.find(round => round.status === "draft")?.pairings;
    const pair = pairs?.find(item => !item.slot && item.id === button.dataset.editOpponent);
    if (pair) update(visit, { sheet: opponentEditor(pair, pairs, entries), swapEntry: "" });
  });
  events.own(wireSheets(view, { onClose: () => { visit.sheet = null; visit.error = ""; draw(visit); } }));
  const edit = (values) => {
    if (!visit.sheet || visit.busy) return;
    Object.assign(visit.sheet.draft, values);
    update(visit, {});
  };
  events.own(wireSegmentedControls(view, (mode) => edit({ mode }), { group: "score" }));
  events.on("change", "[data-opponent]", (_, input) => edit({ mode: input.value }));
  events.on("change", "[data-other-opponent]", (_, input) => edit({ otherMode: input.value }));
  events.on("input", "#finals-reason", (_, input) => edit({ reason: input.value }));
  events.on("input", "[data-score-field]", (_, input) => edit({ [input.dataset.scoreField]: input.value === "" ? "" : Number(input.value) }));
  events.on("change", "[data-technical-winner]", (_, input) => edit({ winner: input.value }));
  events.on("change", "[data-technical-reason]", (_, input) => edit({ technicalReason: input.value }));
  events.on("click", "[data-undo-roll]", () => edit({ next: {}, rolls: visit.sheet.draft.rolls.slice(0, -1) }));
  events.on("change", "[data-face]", (_, input) => {
    const draft = visit.sheet.draft;
    const next = { ...draft.next, [input.dataset.face]: Number(input.value) };
    if (!next.home || !next.away) return edit({ next });
    input.value = "";
    edit({ rolls: [...draft.rolls, next], next: {} });
    view.querySelector('[data-face="home"]')?.focus();
  });
}

function adminEvents(visit, events) {
  events.on("click", "[data-finals-action]", (_, button) => void send(visit, button));
  events.on("click", "[data-finals-audit]", () => update(visit, { auditOpen: !visit.auditOpen }));
  events.on("change", "[data-attend]", (_, input) => {
    if (visit.busy) return;
    if (input.checked) visit.selected.add(input.dataset.attend);
    else visit.selected.delete(input.dataset.attend);
    update(visit, {});
  });
  events.on("click", "[data-check-all]", (_, button) => update(visit, {
    selected: new Set(button.dataset.checkAll === "yes" ? visit.data.candidates.map((entry) => entry.id) : []),
  }));
  events.on("input", "[data-round-limit]", (_, input) => update(visit, { limit: input.value ? Number(input.value) : "" }));
  wireDraftCards(view, events, visit, id => update(visit, { swapEntry: id }),
    (button, swap) => void send(visit, button, swap));
  for (const field of ["withdraw", "bronze", "late", "restore"]) {
    events.on("change", `[data-${field}]`, (_, input) => update(visit, { [field]: input.value }));
  }
  editorEvents(visit, events);
}

function boardEvents(visit, events) {
  events.on("click", "[data-show-pair]", (_, button) => {
    const id = button.dataset.showPair;
    const round = visit.data.finals.rounds.find((item) => item.pairings.some((p) => p.id === id));
    if (!round || visit.busy) return;
    update(visit, { round: round.roundNumber, swapEntry: "" });
    const row = [...view.querySelectorAll("[data-pair-row]")].find((item) => item.dataset.pairRow === id);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "center" });
  });
  events.own(wireSegmentedControls(view, (stage) => update(visit, { stage }), { group: "stage" }));
  // A swipe on the horizontal bracket updates the selection once it snaps to a column.
  const settle = ({ target }) => {
    if (!target.matches?.(".g-finals__tree") || target.scrollWidth <= target.clientWidth) return;
    const distance = (column) => Math.abs(column.offsetLeft - target.scrollLeft);
    const nearest = [...target.querySelectorAll("[data-stage]")].sort((a, b) => distance(a) - distance(b))[0];
    if (nearest && !nearest.hasAttribute("data-visible")) update(visit, { stage: nearest.dataset.stage });
  };
  view.addEventListener("scrollend", settle, true);
  events.own(() => view.removeEventListener("scrollend", settle, true));
}

export async function renderFinals(id = "", admin = false) {
  const visit = { id, admin, userId: state.auth.currentUser?.id, here: true };
  const events = listenerGroup(view);
  events.own(wireAutoRolls(view));
  onScreenLeave("finals", () => { visit.here = false; events.release(); });
  draw(visit);
  globalThis.scrollTo?.(0, 0);
  view.querySelector("h1")?.focus();
  if (admin && !isAdminViewer()) return;
  events.on("click", "[data-finals-reload]", () => void read(visit));
  events.on("change", "[data-archive]", (_, input) => { location.hash = url(input.value, admin); });
  events.on("change", "[data-round]", (_, input) => update(visit, { round: Number(input.value), swapEntry: "" }));
  boardEvents(visit, events);
  if (admin) adminEvents(visit, events);
  await read(visit);
}
