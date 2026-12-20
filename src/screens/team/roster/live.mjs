/** The kickoff sheet is immutable. Match-only information lives on this visit, never in a roster draft. */
import { apiRequest } from "../../../core/api-client.mjs";
import { delegate, escapeHtml } from "../../../core/dom.mjs";
import { t } from "../../../core/i18n.mjs";
import { formatMoney } from "../../../core/format.mjs";
import { preMatchUrl } from "../../../core/routes.mjs";
import { prayerEntries } from "../../../domain/match/weather.mjs";
import { weatherTable } from "../../matches/prep-model.mjs";
import { eventTotal } from "../../../domain/post-match/events.mjs";
import { PLAYER_STATS } from "../../../domain/roster/values.mjs";
import { renderActionStepper } from "../../../ui/action-stepper.mjs";
import { counterSlots } from "./model.mjs";

export async function followKickoff({ visit, teamId, draw }, gameId) {
  if (!gameId) { visit.kickoff = null; return; }
  if (visit.kickoff?.gameId === gameId && !visit.kickoff.failed) return;
  const sheet = { gameId, open: new Set() };
  visit.kickoff = sheet;
  try {
    const payload = await apiRequest(`/api/games/${encodeURIComponent(gameId)}/preparation`);
    const teams = Object.entries(payload.snapshots ?? {});
    const own = teams.find(([, side]) => side.team.id === teamId);
    if (!own || payload.fixture.id !== gameId || payload.preparation.status !== "in_progress") throw new Error("No kickoff sheet");
    sheet.own = own[1];
    sheet.other = teams.find(([key]) => key !== own[0])?.[1];
    sheet.base = payload.preparation;
  } catch {
    sheet.failed = true;
  }
  if (visit.here && visit.kickoff === sheet) draw();
}

export function wireKickoff(root, saving) {
  return delegate(root, "click", "[data-live-toggle]", (_, button) => {
    const sheet = saving.visit.kickoff;
    if (!sheet || sheet.gameId !== saving.visit.match) return;
    const key = button.getAttribute("data-live-toggle");
    if (sheet.open.has(key)) sheet.open.delete(key);
    else sheet.open.add(key);
    saving.draw();
  });
}

export function guestOf(visit, mode, id) {
  if (mode.kind !== "match" || visit.kickoff?.gameId !== mode.game.id) return null;
  return visit.kickoff.own?.players.find(p => p.temporary && p.id === id);
}

const who = p => `${p.number} · ${p.name}`;
const stats = player => PLAYER_STATS.map(key => `${t(`stats.${key}`)} ${player.stats?.[key] ?? "—"}`).join(" · ");

// Compare with the pre-effect profile, so the cause and the actual change are both visible.
function effectText(player, base) {
  if (!player.temporaryEffects?.length) return "";
  const gains = (player.skills ?? []).filter(skill => !base?.skills?.includes(skill));
  for (const stat of PLAYER_STATS) {
    const old = base?.stats?.[stat], now = player.stats?.[stat];
    if (old != null && now !== old) gains.push(`${t(`stats.${stat}`)} ${old} → ${now}`);
  }
  return [player.temporaryEffects.join(", "), gains.join(", ")].filter(Boolean).join(" · ");
}

function sideView(side, preparation) {
  const source = [preparation.home, preparation.away].find(team => team.team.id === side.team.id);
  const original = [...(source?.players ?? []), ...(source?.journeymen ?? [])];
  return { ...side, players: side.players.map(p => ({ ...p, effect: effectText(p, original.find(item => item.id === p.id)) })) };
}

export function liveView(visit, mode, outside) {
  const sheet = visit.kickoff;
  if (outside || mode.kind !== "match" || !sheet || sheet.gameId !== mode.game.id) return null;
  if (!sheet.own) return sheet;
  const events = [...visit.events, ...visit.pending].filter(row => !row.settledAt && row.pairingId === sheet.gameId);
  return { ...sheet, events, own: sideView(sheet.own, sheet.base), other: sheet.other && sideView(sheet.other, sheet.base) };
}

/** A display projection only. The saved roster and the advancement calculations keep the permanent values. */
export function liveLines(lines, live) {
  if (!live?.own) return lines;
  return lines.map(line => {
    const player = live.own.players.find(p => p.id === line.id);
    if (!player?.effect) return line;
    const stats = { ...line.stats };
    for (const key of PLAYER_STATS) {
      const text = String(player.stats?.[key] ?? stats[key].text);
      const order = Number.parseInt(text, 10);
      if (!Number.isFinite(order) || order === stats[key].order) continue;
      const better = ["ag", "pa"].includes(key) ? order < stats[key].order : order > stats[key].order;
      stats[key] = { text, order, change: better ? "up" : "down" };
    }
    return { ...line, stats, temporaryEffect: player.effect };
  });
}

function toggle(live, key, label, body) {
  const open = live.open.has(key);
  return `<button type="button" class="g-live__toggle" data-live-toggle="${escapeHtml(key)}" aria-expanded="${open}">${escapeHtml(label)}<span aria-hidden="true">${open ? "−" : "+"}</span></button>${open ? body : ""}`;
}

function teamMarkup(live, side, data, key) {
  const purchases = (side.purchases ?? []).map(p => `${p.title}${p.quantity > 1 ? " × " + p.quantity : ""} · ${formatMoney(p.cost * p.quantity)}`);
  const entries = prayerEntries(data);
  const prayers = (side.effects?.prayers ?? []).map(p => [p.roll, entries.find(entry => entry.roll === Number(p.roll))?.name].filter(Boolean).join(" · "));
  const rows = side.players.map(p => `<li><strong>${escapeHtml(who(p))}</strong><div>${escapeHtml(stats(p))}</div>${escapeHtml((p.skills ?? []).join(", "))}</li>`).join("");
  const effects = side.players.filter(p => p.effect).map(p => `<div class="g-live__effect">${escapeHtml(who(p))} · ${escapeHtml(p.effect)}</div>`).join("");
  return `<section><strong>${escapeHtml(side.team.name)}</strong> · ${escapeHtml(t("prep.fans.factor"))} ${escapeHtml(side.fanFactor)}`
    + `<div>${escapeHtml(t("matches.inducements"))} · ${escapeHtml(purchases.join(", ") || "—")}</div>`
    + (prayers.length ? `<div>${escapeHtml(t("prep.review.prayers", { rolls: prayers.join(", ") }))}</div>` : "")
    + effects + toggle(live, key, t("live.players", { n: side.players.length }), `<ul>${rows}</ul>`) + "</section>";
}

function guestMarkup(player, screen) {
  const { live, race } = screen;
  const { main, extra } = counterSlots(race);
  const total = key => eventTotal(live.events, player.id, key);
  const cells = [...main, ...extra].filter(({ key }) => key !== "mvps").map(({ key, spp }) => renderActionStepper({
    key, label: t(`teamRoster.counter.${key}`), name: t(`teamRoster.counterName.${key}`),
    spp: player.kind === "star" ? 0 : spp, value: total(key), player: player.name, data: { player: player.id },
    lockedReason: screen.lock || screen.sideLocked, compact: screen.phone,
  })).join("");
  const label = `${who(player)} · TD ${total("touchdowns")} · CAS ${total("casualties")}`;
  const profile = [stats(player), (player.skills ?? []).join(", "), player.effect].filter(Boolean).map(escapeHtml).join("<br>");
  return toggle(live, "guest-" + player.id, label, `<div>${profile}</div><div class="g-roster__counters">${cells}</div>`);
}

export function liveMarkup(screen) {
  const { live, data } = screen;
  if (!live || !data) return "";
  if (live.failed) return `<a href="${escapeHtml(preMatchUrl(live.gameId, "review"))}">${escapeHtml(t("live.fallback"))}</a>`;
  if (!live.own) return "";
  const weather = live.own.weather && weatherTable(data, live.own.weather).result?.name;
  const guests = live.own.players.filter(player => player.temporary);
  const teams = teamMarkup(live, live.own, data, "own") + (live.other ? teamMarkup(live, live.other, data, "other") : "");
  return `<div class="g-live"><strong>${escapeHtml([t("live.only"), weather].filter(Boolean).join(" · "))}</strong>${teams}`
    + (guests.length ? `<strong>${escapeHtml(t("live.guests"))}</strong>${guests.map(player => guestMarkup(player, screen)).join("")}` : "") + "</div>";
}
