import { apiRequest } from "../../../core/api-client.mjs";
import { refusalText } from "../../../core/api.mjs";
import { delegate, escapeHtml } from "../../../core/dom.mjs";
import { t } from "../../../core/i18n.mjs";
import { toast } from "../../../components/toast.mjs";
import { renderButton } from "../../../ui/button.mjs";
import { SAVE_STATUS } from "../../../data/roster-store.mjs";
import { savedRevision, saveState } from "./save.mjs";

const ready = save => !save.waiting && [SAVE_STATUS.IDLE, SAVE_STATUS.SAVED].includes(save.status);

export function byeMarkup({ admin, mode, team, lines, lock, save }) {
  const bye = team?.finalsByes?.[0];
  if (!bye || admin || mode.kind === "match") return "";
  const options = lines.filter(p => p.id).map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.number)} · ${escapeHtml(p.name)}</option>`).join("");
  const select = number => {
    const label = escapeHtml(t("teamRoster.bye.slot", { number }));
    return `<label>${label}<select class="g-field__input" data-bye-slot="${number}"><option value="">—</option>${options}</select></label>`;
  };
  const button = renderButton({ label: t("teamRoster.bye.assign"), data: { claimBye: bye.id }, disabled: Boolean(lock) || !ready(save) });
  return `<div class="g-live"><strong>${escapeHtml(t("teamRoster.bye.title", bye))}</strong>`
    + (options ? escapeHtml(t("teamRoster.bye.hint")) + select(1) + select(2) + button : escapeHtml(t("teamRoster.bye.empty"))) + "</div>";
}

export function wireBye(root, saving, reload) {
  const { teamId, visit, draw } = saving;
  return delegate(root, "click", "[data-claim-bye]", async (_, button) => {
    const id = button.getAttribute("data-claim-bye");
    if (button.disabled || visit.claimingBye || id !== visit.team?.finalsByes?.[0]?.id || !ready(saveState(teamId))) return;
    const mvps = [1, 2].map(n => root.querySelector(`[data-bye-slot="${n}"]`).value);
    if (mvps.some(value => !value)) return toast(t("error.POST_MVP"));
    visit.claimingBye = true;
    draw();
    try {
      await apiRequest(`/api/teams/${encodeURIComponent(teamId)}/finals-bye/${encodeURIComponent(id)}`,
        { method: "POST", body: JSON.stringify({ mvps, revision: savedRevision(teamId) }) });
      if (visit.here) toast(t("teamRoster.bye.saved"));
    } catch (error) {
      if (visit.here) toast(refusalText(error), { tone: "error" });
    } finally {
      if (visit.here) await reload(saving);
      visit.claimingBye = false;
      if (visit.here) draw();
    }
  });
}
