/** Every result, name, image and value here belongs to the selected book. */
import { escapeHtml as esc } from "../../core/dom.mjs";
import { formatDay, formatMoney as money } from "../../core/format.mjs";
import { t } from "../../core/i18n.mjs";
import { playerTeamUrl } from "../../core/routes.mjs";
import { renderButton } from "../../ui/button.mjs";
import { renderTeamLogo } from "../../ui/team-logo.mjs";

const word = (key, params) => t(`arx.${key}`, params);
const day = iso => formatDay(iso, { year: true });
const url = (book, page) => `#/seasons/${encodeURIComponent(book.id)}/archive/${encodeURIComponent(page)}`;
const link = (book, page, label) => `<a href="${esc(url(book, page))}">${esc(label)}</a>`;
const empty = () => `<p>${esc(word("empty"))}</p>`;
const panel = (title, body) => `<section class="g-archive__panel"><h2>${esc(title)}</h2>${body || empty()}</section>`;
const muted = text => text ? `<small>${esc(text)}</small>` : "";
const columns = items => `<div class="g-archive__cards">${items.join("")}</div>`;
const teamOf = (book, id) => book.teams.find(team => team.teamId === id);
const teamLink = (book, id) => link(book, "team-" + id, teamOf(book, id)?.name ?? "—");
const counters = ["touchdowns", "casualties", "knockouts", "completions", "interceptions", "mvps", "catches", "throws", "landings", "bonus"];
const versions = ["start", "end", "before", "after"];

function table(headings, rows) {
  if (!rows.length) return empty();
  return `<div class="g-archive__scroll" tabindex="0"><table><thead><tr>`
    + headings.map(text => `<th scope="col">${esc(text)}</th>`).join("") + "</tr></thead><tbody>"
    + rows.map(row => `<tr>${row.map((cell, i) => i ? `<td>${cell}</td>` : `<th scope="row">${cell}</th>`).join("")}</tr>`).join("")
    + "</tbody></table></div>";
}

function tabs(book, items, current) {
  return `<nav class="g-archive__tabs">` + items.map(([page, label]) =>
    `<a href="${esc(url(book, page))}"${page === current ? ' aria-current="page"' : ""}>${esc(label)}</a>`).join("") + "</nav>";
}

function standings(book, rows) {
  const labels = ["team", "points", "games", "wins", "draws", "losses", "td"].map(key => t("league.col." + key));
  return table([...labels, word("casualties"), word("byes")], rows.map(row => [
    `${esc(row.rank)} · ${teamLink(book, row.team.id)}` + muted([row.user.login, row.withdrawn && t("league.withdrawn"),
      row.seed && word("seed", { number: row.seed })].filter(Boolean).join(" · ")),
    `<b>${esc(row.points)}</b>`, esc(row.games), esc(row.wins), esc(row.draws), esc(row.losses),
    esc(row.touchdowns + "–" + row.conceded), esc(row.casualties + "–" + row.suffered), esc(row.byes),
  ]));
}

function podium(book) {
  if (!book.snapshot.podium.length) return "";
  const titles = ["finals.champion", "finals.runnerUp", "finals.bronze"];
  return columns(book.snapshot.podium.map((id, index) => {
    const team = teamOf(book, id);
    return `<article class="g-archive__medal"><small>${esc(t(titles[index]))}</small>`
      + `<strong>${renderTeamLogo({ logoData: team?.logo })}${teamLink(book, id)}</strong>${muted(team?.login)}</article>`;
  }));
}

function labelOf(match) {
  return [match.finals ? t("finals.title") : "", word("round", { round: match.roundNumber, table: match.tableNumber }),
    match.slot, match.confirmedAt && day(match.confirmedAt)].filter(Boolean).join(" · ");
}

function sideName(book, match, side) {
  return teamOf(book, match[side]?.teamId)?.name || (match.proxy ? t("finals.proxy") : word("bye"));
}

function fixture(book, match) {
  const { homeTouchdowns: home, awayTouchdowns: away, shootout } = match;
  const mode = match.home?.mode ?? match.away?.mode;
  const notes = [labelOf(match), mode?.startsWith("conceded") && t("after.mode." + mode),
    match.resultType === "technical" && t("league.technical." + (match.technicalReason || "other")),
    shootout && t("finals.shootout", { home: shootout.homeWins, away: shootout.awayWins })];
  const score = home != null && away != null ? home + "–" + away : word("bye");
  return `<a class="g-archive__game" href="${esc(url(book, "match-" + match.id))}">${muted(notes.filter(Boolean).join(" · "))}`
    + `<span>${esc(sideName(book, match, "home"))}</span><b>${esc(score)}</b><span>${esc(sideName(book, match, "away"))}</span></a>`;
}

function finalsView(book) {
  const finals = book.snapshot.finals;
  if (!finals) return empty();
  const games = book.snapshot.matches.filter(m => m.finals);
  const tree = [["R", "last16"], ["Q", "quarter"], ["S", "semi"], ["F", "final"]].slice(-Math.log2(finals.playoffSize ?? 8)).map(([prefix, title]) =>
    `<div><h3>${esc(t("finals." + title))}</h3>`
    + games.filter(m => m.slot?.startsWith(prefix)).map(m => fixture(book, m)).join("")
    + "</div>");
  const out = finals.entrants.filter(e => e.withdrawnAt).map(e => teamLink(book, e.teamId));
  return podium(book) + panel(t("finals.overall"), standings(book, finals.ranking)
    + (out.length ? `<p>${esc(t("finals.withdrawn"))} · ${out.join(", ")}</p>` : ""))
    + panel(t("finals.bracket"), columns(tree)) + panel(t("finals.swiss"), standings(book, finals.swiss))
    + panel(t("finals.pairs"), games.filter(m => !m.slot).map(m => fixture(book, m)).join(""));
}

function injuryText(injury) {
  if (!injury) return "";
  return [t("after.injury." + injury.code), injury.stat?.toUpperCase()].filter(Boolean).join(" ");
}

function profile(player) {
  const data = player.archive ?? player;
  const flags = [player.isCaptain && word("captain"), player.temporarilyRetired ? t("teamRoster.skips.retired")
    : player.skipNextGame && t("teamRoster.skips.heading"), player.nigglingInjuries && "NI × " + player.nigglingInjuries,
    player.extendedContracts && word("contracts", { count: player.extendedContracts }), injuryText(player.injury)];
  const stats = ["ma", "st", "ag", "pa", "ar"].filter(key => data.stats?.[key])
    .map(key => key.toUpperCase() + " " + data.stats[key]);
  const lines = [flags.filter(Boolean).join(" · "), stats.join(" · "), data.skills?.join(", ")];
  return `<div class="g-archive__profile"><div><b>${esc([player.number, player.name].filter(Boolean).join(" · "))}</b>`
    + muted(data.position) + `</div><strong>${money(data.value)}</strong>` + lines.map(muted).join("") + "</div>";
}

function counterText(row) {
  return counters.filter(key => row[key]).map(key => t("teamRoster.counter." + key) + " " + row[key]).join(" · ");
}

function matchSide(book, side) {
  const heading = teamLink(book, side.teamId);
  if (!side.players) return `<div>${heading}${empty()}</div>`;
  const purchases = side.purchases.map(p => `${p.quantity} × ${p.title} · ${money(p.cost * p.quantity)}`);
  const records = side.events.map(event => {
    const player = side.players.find(p => p.id === event.playerId);
    const what = event.injury ? injuryText(event.injury) : t("teamRoster.counter." + event.counter);
    const ge = event.gettingEven;
    return `<li>${esc([player?.name, (event.delta > 0 ? "+" : "−") + what,
      ge && [t("gettingEven.title"), ge.roll, ge.keyword].filter(Boolean).join(" ")].filter(Boolean).join(" · "))}</li>`;
  });
  const roster = side.players.map(player => `<article>${profile(player)}`
    + (side.adjudicated ? "" : muted([counterText(player.counters), player.spp + " SPP"].filter(Boolean).join(" · "))) + "</article>");
  return `<div><h3>${heading}</h3>${muted(word("kickoff", { ctv: money(side.ctv), fans: side.fans ?? "—" }))}`
    + (purchases.length ? `<p>${esc(t("matches.inducements"))} · ${esc(purchases.join(", "))}</p>` : "")
    + (side.adjudicated ? muted(t("finals.audit.force")) : "") + roster.join("")
    + (records.length ? `<details><summary>${esc(t("matches.records", { count: records.length }))}</summary><ol>${records.join("")}</ol></details>` : "")
    + "</div>";
}

function matchView(book, match) {
  if (!match) return empty();
  const { shootout, homeTouchdowns, awayTouchdowns, byeMvps } = match;
  const score = [match.homeCasualties != null && `CAS ${match.homeCasualties}–${match.awayCasualties ?? "—"}`,
    match.homePoints != null && `${t("league.colName.points")} ${match.homePoints}–${match.awayPoints ?? "—"}`];
  if (shootout) {
    const field = Math.min(homeTouchdowns, awayTouchdowns);
    score.push(t("finals.field", { home: field, away: field }), shootout.rolls.map(r => r.home + "–" + r.away).join(" · "));
  }
  if (byeMvps?.length) score.push("MVP · " + byeMvps.map(id =>
    book.snapshot.players.find(p => p.teamId === match.home.teamId && p.playerId === id)?.name ?? id).join(", "));
  const sides = [match.home, match.away].filter(Boolean).map(side => matchSide(book, side));
  return panel(t("gamePage.title"), fixture(book, match) + muted(score.filter(Boolean).join(" · ")) + columns(sides));
}

function playerName(book, teamId, playerId) {
  const team = teamOf(book, teamId);
  return book.snapshot.players.find(p => p.teamId === teamId && p.playerId === playerId)?.name
    || versions.flatMap(v => team?.[v]?.players ?? []).find(p => p.id === playerId)?.name
    || book.snapshot.fallen.find(p => p.teamId === teamId && p.playerId === playerId)?.name || playerId;
}

function awardsView(book) {
  const awards = [...(book.awards ?? []), ...book.snapshot.awards];
  return podium(book) + panel(word("awards"), awards.map(a => {
    const name = a.name || (a.playerId && playerName(book, a.teamId, a.playerId));
    return `<article class="g-archive__row"><strong>${esc(a.title || word(a.category) + " · " + a.value)}</strong>`
      + `<div>${name ? esc(name) + " · " : ""}${teamLink(book, a.teamId)}</div></article>`;
  }).join(""));
}

function fallen(book, teamId) {
  const rows = book.snapshot.fallen.filter(p => !teamId || p.teamId === teamId);
  return rows.map(p => `<article class="g-archive__row"><div>${esc(p.name)}${muted([p.position, p.cause].filter(Boolean).join(" · "))}</div>`
    + `<div>${teamLink(book, p.teamId)} · ${p.pairingId ? link(book, "match-" + p.pairingId, day(p.diedAt)) : day(p.diedAt)}</div></article>`).join("");
}

function playerTable(book, players) {
  const labels = [t("teamRoster.column.player"), word("spp"), t("league.col.games"), ...counters.map(key => t("teamRoster.counter." + key))];
  return table(labels, players.map(p => [
    link(book, "player-" + book.snapshot.players.indexOf(p), p.name) + muted(teamOf(book, p.teamId)?.name),
    esc(p.spp), esc(p.games), ...counters.map(key => esc(p[key])),
  ]));
}

function playerView(book, player) {
  if (!player) return empty();
  const history = [];
  for (const match of book.snapshot.matches) {
    const side = [match.home, match.away].find(s => s?.teamId === player.teamId);
    if (!side) continue;
    if (side.adjudicated) continue;
    const line = side.players?.find(p => (p.keptId || p.id) === player.playerId);
    const mvps = match.byeMvps?.filter(id => id === player.playerId).length;
    if (!line && !mvps) continue;
    const info = line ? [counterText(line.counters), injuryText(line.injury), line.spp + " SPP"] : [word("bye"), "MVP × " + mvps];
    history.push(fixture(book, match) + muted(info.filter(Boolean).join(" · ")));
  }
  return panel(player.name, teamLink(book, player.teamId) + playerTable(book, [player]))
    + panel(t("teamPlayer.career.byMatch"), history.join(""));
}

function teamsView(book) {
  const rows = book.teams.map(team => [teamLink(book, team.teamId) + muted(team.login), esc(word(team.status)),
    money(team.prize), ...versions.map(v => team[v] ? link(book, "team-" + team.teamId + "-" + v, money(team[v].archiveTV)) : "—")]);
  return panel(word("teams"), muted(word("versions")) + table([t("league.col.team"), word("transfer"), word("prize"),
    ...versions.map(v => word(v))], rows));
}

const staff = ["startingRerolls", "teamRerolls", "dedicatedFans", "bribes", "assistantCoaches",
  "cheerleaders", "apothecary", "mortuaryAssistant", "plagueDoctor"];

function resources(roster) {
  const lines = ["TV " + money(roster.archiveTV), word("count", { count: roster.players.length })];
  if (roster.treasury != null) lines.push(t("after.treasury") + " " + money(roster.treasury));
  if (roster.coachesSafe != null) lines.push(t("treasury.safeTitle") + " " + money(roster.coachesSafe));
  return lines.join(" · ");
}

function rosterView(roster) {
  if (!roster) return empty();
  const members = roster.players.map(player => `<article>${profile(player)}`
    + muted(player.archive && word("sppLine", player.archive)) + muted(counterText(player.spp ?? {})) + "</article>");
  return `<strong>${esc(resources(roster))}</strong>` + muted(staff.map(k => t("savedRoster." + k) + " " + roster[k]).join(" · "))
    + columns(members);
}

function compare(team) {
  const found = versions.filter(v => team[v]);
  const labels = [t("league.col.team"), ...found.map(v => word(v))];
  const rows = [["TV", ...found.map(v => money(team[v].archiveTV))],
    [word("players"), ...found.map(v => esc(team[v].players.length))]];
  for (const key of ["treasury", "coachesSafe", ...staff]) {
    if (!found.some(v => team[v][key] != null)) continue;
    const label = key === "treasury" ? t("after.treasury") : key === "coachesSafe" ? t("treasury.safeTitle") : t("savedRoster." + key);
    rows.push([esc(label), ...found.map(v => staff.includes(key) ? esc(team[v][key]) : money(team[v][key]))]);
  }
  const members = new Map(found.flatMap(v => team[v].players.map(p => [p.id, p.name])));
  for (const [id, name] of members) {
    rows.push([esc(name), ...found.map(v => {
      const p = team[v].players.find(player => player.id === id);
      if (!p) return "—";
      return money(p.archive?.value) + muted(p.archive && word("sppLine", p.archive))
        + muted(p.archive?.skills?.join(", ")) + muted(p.temporarilyRetired ? t("teamRoster.skips.retired")
          : p.skipNextGame && t("teamRoster.skips.heading"));
    })]);
  }
  return table(labels, rows);
}

function teamView(book, section) {
  const team = book.teams.find(team => section === "team-" + team.teamId || section.startsWith("team-" + team.teamId + "-"));
  if (!team) return empty();
  const prefix = "team-" + team.teamId + "-";
  const selected = section.slice(prefix.length) || (team.before ? "before" : "end");
  const choices = [...versions.filter(v => team[v]), "compare"];
  const pages = choices.map(v => [prefix + v, word(v)]);
  const view = selected === "compare" ? compare(team) : versions.includes(selected) ? rosterView(team[selected]) : empty();
  const links = [renderButton({ label: word("career"), href: `#/seasons/${encodeURIComponent(book.id)}/career/${encodeURIComponent(team.teamId)}` }),
    renderButton({ label: word("live"), href: playerTeamUrl(team.userId, team.teamId) })].join("");
  const identity = [team.login, team.end?.archiveRace ?? team.baseTeamSlug, word(team.status), word("prize") + " " + money(team.prize)];
  const header = `<div class="g-archive__row">${renderTeamLogo({ logoData: team.logo })}${esc(identity.join(" · "))}${links}</div>`;
  const history = book.snapshot.matches.filter(m => [m.home, m.away].some(side => side?.teamId === team.teamId));
  const players = book.snapshot.players.filter(p => p.teamId === team.teamId);
  const lost = fallen(book, team.teamId);
  return panel(team.name, header + tabs(book, pages, prefix + selected) + view)
    + panel(word("players"), playerTable(book, players)) + (lost ? panel(t("teamRoster.fallen.heading"), lost) : "")
    + panel(word("matches"), history.map(m => fixture(book, m)).join(""));
}

function rulesView({ snapshot: { rules, finals }, settings }) {
  const points = rules.seasonPoints;
  const notes = [word("version", rules), t("league.points", { ...points, bonus: points.bigWinBonus,
    margin: points.bigWinMargin, casualties: points.casualtyThreshold }),
    t("league.technicalPoints", { technical: points.technicalWin, bonus: points.noTeamBonus }),
    t("league.order"), ...(finals ? [t("finals.format", {size: finals.playoffSize ?? 8}), t("finals.rollsHelp")] : [t("format.standings")])];
  const params = Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, money(value)]));
  const terms = [word("funds", params), word("medals", params), word("ordinary", params),
    word(settings.includeFinals ? "both" : "regular"), word(settings.includeTechnical ? "include" : "exclude")];
  if (settings.trophy) terms.push(t("rd.trophy"));
  const lines = items => items.map(item => `<p>${esc(item)}</p>`).join("");
  return panel(word("rules"), lines(notes)) + panel(word("transfer"), lines(terms));
}

function body(book, page) {
  const { snapshot } = book;
  if (page.startsWith("match-")) return matchView(book, snapshot.matches.find(m => m.id === page.slice(6)));
  if (page.startsWith("team-")) return teamView(book, page);
  if (/^player-[0-9]+$/.test(page)) return playerView(book, snapshot.players[Number(page.slice(7))]);
  if (page === "teams") return teamsView(book);
  if (page === "finals") return finalsView(book);
  if (page === "rules") return rulesView(book);
  if (page === "awards") return awardsView(book);
  if (page === "matches") return panel(word("matches"), snapshot.matches.map(m => fixture(book, m)).join(""));
  if (page === "players") return panel(word("players"), muted(word("scope")) + playerTable(book, snapshot.players))
    + panel(t("teamRoster.fallen.heading"), fallen(book));
  return podium(book) + panel(word("standings"), standings(book, snapshot.standings));
}

export function archiveMarkup(book, section) {
  const page = section || "standings";
  const selected = page.startsWith("team-") ? "teams" : page.startsWith("match-") ? "matches"
    : page.startsWith("player-") ? "players" : page;
  const sections = ["standings", ...(book.snapshot.finals ? ["finals"] : []), "matches", "teams", "players", "awards", "rules"];
  return `<div class="g-archive"><header class="g-archive__row"><div><small>${esc(word("archive"))}`
    + `${book.closedAt ? " · " + day(book.closedAt) : ""}</small><h1>${esc(book.name)}</h1></div>`
    + renderButton({ href: "#/seasons", label: word("all") }) + "</header>"
    + tabs(book, sections.map(key => [key, word(key)]), selected)
    + body(book, page) + "</div>";
}
