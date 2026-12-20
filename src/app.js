import { initTheme } from "./core/theme.mjs";
import { applyStaticI18n, getLocale, initLocale, isSupportedLocale, loadTranslations, onLocaleChange, setLocale, storedLocale, t } from "./core/i18n.mjs";
import { loadReferenceData } from "./data/reference.mjs";
import { setOnUnauthorized } from "./core/api-client.mjs";
import { setLocaleHandler } from "./core/locale-request.mjs";
import { renderRoute } from "./core/router.mjs";
import { state } from "./core/state.mjs";
import { view } from "./core/view.mjs";
import { toast } from "./components/toast.mjs";
import { onActiveTeamChange, syncActiveTeam } from "./data/active-team.mjs";
import { loadGames } from "./data/games.mjs";
import { syncThemeWithAccount } from "./data/preferences.mjs";
import { followSessionAcrossTabs, loadSession, onSessionChange, sessionEnded, sessionFailureText } from "./data/session.mjs";
import { loadSeason } from "./screens/season/season-data.mjs";
import { openNewTeamSheet } from "./screens/teams/new-sheet.mjs";
import { mountShell, refreshShell } from "./shell/shell.mjs";
import { renderCallout } from "./ui/callout.mjs";

// The built page versions data independently of code.
const assets = document.documentElement.dataset ?? {};
const referenceDataOptions = { version: { en: assets.refEn, ru: assets.refRu }, inlineData: globalThis.__REFERENCE_DATA__ };

/** The page's text in the language: the static attributes, and the frame, which is drawn. */
function applyLocaleChrome() {
  applyStaticI18n();
  refreshShell();
}

/**
 * Switch language without reloading: fetch that locale's content, then
 * re-render the current route. If the content cannot be loaded the locale goes
 * back to what it was, so the interface never disagrees with the data.
 */
async function switchLocale(nextLocale) {
  if (!isSupportedLocale(nextLocale) || nextLocale === getLocale()) return;
  const previous = getLocale();
  try {
    state.data = await loadReferenceData(nextLocale, referenceDataOptions);
  } catch (error) {
    console.error(error);
    return;
  }
  setLocale(nextLocale);
  state.locale = nextLocale;
  if (previous !== nextLocale) renderRoute();
}

function handleHistoryBack(event) {
  const trigger = event.target instanceof Element ? event.target.closest("[data-history-back]") : null;
  if (!trigger) return;
  event.preventDefault();
  const fallback = trigger.dataset.historyFallback || "#/";
  if (window.history.length > 1) {
    window.history.back();
  } else {
    location.hash = fallback;
  }
}

function wireFrame() {
  view.addEventListener("click", handleHistoryBack);
  document.querySelector("[data-skip-to-content]")?.addEventListener("click", () => view.focus());
  // A step of a roster still waiting for its answer asks before the tab closes: 3.0's own guard (screens/team/roster/save.mjs).
  window.addEventListener("hashchange", renderRoute);
}

/** Every change of session, the first load included (it draws the first screen): theme, active team, games and table, screen. */
function afterSessionChange() {
  void syncThemeWithAccount(); // repaints at once; the account is written in the background
  syncActiveTeam(); // before the route: a coach's `#/` is their active team
  // The frame's match card and place wait on these; the screen does not.
  void Promise.allSettled([loadGames(true), loadSeason()]).then(() => refreshShell());
  renderRoute();
}

function wireSession() {
  setOnUnauthorized(sessionEnded);
  setLocaleHandler(switchLocale); // screens and the SideNav ask for a language; this file reloads the data
  mountShell({ onNewTeam: openNewTeamSheet }); // before the session: its first change draws the first screen, and the frame with it
  onSessionChange(afterSessionChange);
  onActiveTeamChange(() => refreshShell());
  onLocaleChange(applyLocaleChrome);
}

async function init() {
  wireSession();
  initTheme();
  state.locale = initLocale(storedLocale());
  const ready = Promise.all([
    loadReferenceData(state.locale, referenceDataOptions),
    loadTranslations({ en: assets.dictEn, ru: assets.dictRu }),
  ]).then(([data]) => {
    state.data = data;
    followSessionAcrossTabs(window);
  });
  const session = await loadSession(ready);
  if (session === "offline") toast(sessionFailureText(), { tone: "error" });
  applyLocaleChrome();
  wireFrame();
}

init().catch((error) => {
  console.error(error);
  view.innerHTML = renderCallout({ tone: "danger", title: t("app.dataLoadError") });
});
