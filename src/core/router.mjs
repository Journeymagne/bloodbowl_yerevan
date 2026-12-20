/**
 * The route table, and what a route change has to tear down.
 *
 * `core/routes.mjs` stays pure — it turns a hash into a name and parameters,
 * and decides where an address leads (`resolveRedirect`); both are covered by
 * ordinary tests. This module is the half that needs the DOM: it applies the
 * redirect, maps the names onto screen modules and runs the dispatch. The 3.0
 * names draw the 2.x screens until their own stage (plan stage 05, "Маршруты
 * этапа 05").
 *
 * Leaving a screen is core/screen-lifecycle.mjs' job; the router only says
 * when.
 */
import { SPLIT_SECTIONS, TEAM_ROUTES, matchRoute, resolveRedirect, routeFromHash, teamUrl, teamsUrl } from "./routes.mjs";
import { peekReturn, setReturn } from "./return-to.mjs";
import { releaseCurrentScreen } from "./screen-lifecycle.mjs";
import { escapeHtml } from "./dom.mjs";
import { t } from "./i18n.mjs";
import { state } from "./state.mjs";
import { view } from "./view.mjs";
import { announce } from "../components/live-region.mjs";
import { toast } from "../components/toast.mjs";
import { prepareTeamRoute, syncActiveTeam } from "../data/active-team.mjs";
import { loadMyTeams } from "../data/teams.mjs";
import { renderGuestHome } from "../screens/home/guest.mjs";
import { renderLogin } from "../screens/auth/login.mjs";
import { renderNoTeam } from "../screens/team/empty.mjs";
import { renderTeamOverview } from "../screens/team/overview.mjs";
import { renderTeamManage } from "../screens/team/manage/index.mjs";
import { renderTeamRoster } from "../screens/team/roster/index.mjs";
import { renderTeamPlayer } from "../screens/team/player/index.mjs";
import { renderSettings } from "../screens/settings/index.mjs";
import { renderLegal, renderOverviewArticle, renderReferencePage } from "../screens/ref/article.mjs";
import { renderRef } from "../screens/ref/index.mjs";
import { renderRefSection } from "../screens/ref/list.mjs";
import { renderTeams } from "../screens/teams/index.mjs";
import { renderNewTeam } from "../screens/teams/new.mjs";
import { renderSeasons } from "../screens/seasons/index.mjs";
import { renderFinals } from "../screens/finals/index.mjs";
import { renderSeasonRoute } from "../screens/season/league.mjs";
import { renderTeamChallenges } from "../screens/matches/challenges.mjs";
import { renderTeamMatches } from "../screens/matches/index.mjs";
import { renderPreMatch } from "../screens/matches/prep.mjs";
import { renderGame } from "../screens/matches/game.mjs";
import { renderPostMatch } from "../screens/matches/post.mjs";
import { renderAdminCoaches } from "../screens/admin/coaches.mjs";
import { renderAdminCoach } from "../screens/admin/coach.mjs";
import { renderAdminSeason } from "../screens/admin/season.mjs";
import { renderAdminTeam } from "../screens/admin/team.mjs";
import { renderCoachProfile } from "../screens/coaches/profile.mjs";
import { renderCoachTeam } from "../screens/coaches/team.mjs";
import { refreshShell } from "../shell/shell.mjs";

/**
 * A coach's `#/` with no team active (one with a team active never gets here: resolveRedirect sends
 * `#/` on to it). A coach with teams has one settled and goes on to it, the address replaced as
 * resolveRedirect would have; nothing is drawn, the team's screen comes with the hashchange. A coach
 * with none, or whose list could not be read, gets the overview of no team (screens/team/empty.mjs),
 * which goes on by itself once a team appears.
 */
function renderCoachHome() {
  const { items } = state.myTeams;
  if (!items.length) return renderNoTeam();
  // With a team in the list the sync always settles on one (the first, when nothing names another), so it cannot be null here.
  location.replace(teamUrl(syncActiveTeam()));
  return undefined;
}

const screens = {
  home: () => (state.auth.currentUser ? renderCoachHome() : renderGuestHome()),
  login: () => renderLogin("login"),
  register: () => renderLogin("register"),
  settings: () => renderSettings(),
  overview: ({ slug }) => renderOverviewArticle(slug),
  teams: () => renderTeams(),
  teamNew: () => renderNewTeam(),
  team: ({ teamId }) => renderTeamOverview(teamId),
  teamManage: ({ teamId }) => renderTeamManage(teamId),
  teamSettings: ({ teamId }) => renderTeamManage(teamId, { settings: true }),
  teamRoster: ({ teamId }) => renderTeamRoster(teamId),
  teamPlayer: ({ teamId, playerId }) => renderTeamPlayer(teamId, playerId),
  teamMatches: ({ teamId }) => renderTeamMatches(teamId),
  teamChallenges: ({ teamId, userId }) => renderTeamChallenges(teamId, userId),
  coach: ({ userId }) => renderCoachProfile(userId),
  coachTeam: ({ userId, teamId }) => renderCoachTeam(userId, teamId),
  ref: () => renderRef(),
  refSection: ({ section }) => renderRefSection(section),
  game: ({ gameId }) => renderGame(gameId),
  preMatch: ({ gameId, step }) => renderPreMatch(gameId, step),
  postMatch: ({ gameId, step }) => renderPostMatch(gameId, step),
  seasons: renderSeasons,
  finals: ({ id }) => renderFinals(id),
  adminFinals: ({ id }) => renderFinals(id,true),
  season: ({ tab }) => renderSeasonRoute(tab),
  adminTeamEdit: ({ ownerId, teamId }) => renderAdminTeam({ ownerId, teamId }),
  adminTeamPlayer: ({ ownerId, teamId, playerId }) => renderAdminTeam({ ownerId, teamId, playerId }),
  adminUserProfile: ({ userId }) => renderAdminCoach(userId),
  administration: () => renderAdminCoaches(),
  adminSeason: ({ tab }) => renderAdminSeason(tab),
  legal: () => renderLegal(),
  page: ({ slug }) => renderReferencePage(slug),
  league: ({ league }) => renderReferencePage("leagues", { league }),
};

/** Counts route changes, so a screen that finishes drawing after the next one started is not announced. */
let ticket = 0;

/** The place drawn last: another one starts at the top of the page (`renderRoute`). */
let shownRoute = "";

// An item of a split list counts as its list's place: opening or closing its card must not scroll the list to the top.
function placeOf(name, params) {
  const [section, item, ...rest] = name === "page" ? String(params.slug).split("/") : [];
  return SPLIT_SECTIONS.has(section) && item && !rest.length ? "refSection" : name;
}

/** Read the coach's list again with the screen saying so: the one before is released, and must not stay clickable. */
function reloadTeams() {
  view.innerHTML = `<p class="g-loading" role="status">${escapeHtml(t("myTeams.loadingTeam"))}</p>`;
  return loadMyTeams(true);
}

/**
 * A team's screen opens only on one of the coach's own teams, which it makes the active
 * one. A team missing from the list may be the one the builder saved a moment ago, so the
 * list is read once more before the coach is told it is not there — or that the list
 * could not be read — and sent to My Teams.
 */
async function renderTeamScreen(name, params, current) {
  const found = await prepareTeamRoute(params.teamId, { reload: reloadTeams });
  if (current !== ticket) return undefined;
  if (!found) {
    toast(state.myTeams.error || t("error.TEAM_NOT_FOUND"), { tone: "error" });
    location.replace(teamsUrl());
    return undefined;
  }
  syncActiveTeam({ routeTeamId: params.teamId });
  return screens[name](params);
}

/**
 * Draw the screen the hash names, unless resolveRedirect sends the address on:
 * then `location.replace` swaps it (the redirected address does not stay in
 * history) and the hashchange that follows draws the target.
 *
 * The 2.x screens still set their own nav highlight on the way in, which
 * lights nothing now; the 3.0 frame takes its tabs and items from the route
 * name (shell/navigation.mjs), redrawn here before the screen.
 *
 * Nothing resets the window's scroll on a hash change, so another route than
 * the one drawn last starts at the top of the page, before it is drawn. The
 * same route drawn again (another player, another team, a language switch)
 * leaves the place to its screen, which starts over itself when it draws
 * another screen (core/dom.mjs, `drawScreen`). An address sent on scrolls
 * nothing: its target is the route that comes next.
 */
export function renderRoute() {
  const current = ++ticket;
  const startedAt = location.hash;
  const route = routeFromHash(location.hash);
  const { target, returnTo } = resolveRedirect(route, {
    signedIn: Boolean(state.auth.currentUser),
    activeTeamId: state.activeTeamId ?? null,
    returnTo: peekReturn(),
    hash: location.hash,
  });
  setReturn(returnTo);
  if (target) {
    location.replace(target);
    return undefined;
  }
  releaseCurrentScreen();
  const { name, params } = matchRoute(route);
  const place = placeOf(name, params);
  if (place !== shownRoute) globalThis.scrollTo?.(0, 0);
  shownRoute = place;
  refreshShell({ name, params });
  const rendered = TEAM_ROUTES.has(name) ? renderTeamScreen(name, params, current) : screens[name](params);
  // A sighted reader sees the screen change; #app-view no longer says so
  // (step 15.5), so the heading is announced instead — after the screen has
  // put one there, which for anything that waits on a fetch is not yet. A
  // screen that sent the address on drew nothing: the heading still in the
  // view is the screen before's, and the hashchange to come announces the next.
  Promise.resolve(rendered).then(() => {
    if (current !== ticket || location.hash !== startedAt) return;
    // A sheet the address opened over the screen (a reference item on a phone) is what the coach is reading.
    const named = view.querySelector("dialog[open] .g-sheet__title") ?? view.querySelector("h1, h2");
    const heading = named?.textContent?.trim() ?? "";
    announce(heading);
    titleWindow(heading);
  });
  return rendered;
}

function titleWindow(heading) {
  if (typeof document === "undefined") return;
  document.title = heading ? `${heading} · ${t("app.title")}` : t("app.title");
}
