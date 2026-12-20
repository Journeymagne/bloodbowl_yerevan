import { teamUrl } from "../../core/routes.mjs";
import { t } from "../../core/i18n.mjs";
import { renderCallout } from "../../ui/callout.mjs";

export function seasonHoldMarkup(team, roster = "") {
  if (!team?.heldSeasonId) return "";
  if (["grading", "ready"].includes(team.heldPhase)) {
    return renderCallout({ title: t(team.heldPhase === "ready" ? "wrap.ready" : "wrap.grading"),
      sub: t("graduation.roster"), href: roster || teamUrl(team.id, "roster") });
  }
  return renderCallout({
    title: t("graduation.held"), sub: t("graduation.club"), tone: "warn",
    href: `#/seasons/${encodeURIComponent(team.heldSeasonId)}/club/${encodeURIComponent(team.id)}`,
  });
}
