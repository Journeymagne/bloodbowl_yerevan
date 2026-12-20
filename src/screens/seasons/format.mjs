import { t } from "../../core/i18n.mjs";
import { escapeHtml as esc } from "../../core/dom.mjs";
import { renderTextField } from "../../ui/text-field.mjs";
import { minFinalsRounds, playoffSizes } from "../../domain/finals-format.mjs";

const number = (name, label, value, min, disabled) =>
  `<label>${esc(label)}<input type="number" inputmode="numeric" name="${name}" required min="${min}" max="99"`
  + ` value="${value}"${disabled ? " disabled" : ""}></label>`;

export function formatFields(s = {}, minimum = 1) {
  const {name="", playoffPlaces:size=8, lateRegistration=true, finalsRounds=3} = s;
  const locked = Boolean(s.finalsStatus);
  const options = [null,...playoffSizes].map(n =>
    `<option value="${n ?? ""}"${n===size?" selected":""}>${n ?? esc(t("format.none"))}</option>`).join("");
  const title = renderTextField({id:"format-name", name:"name", label:t("wrap.name"), value:name, required:true});
  return `<div class="season-format">${title}`
    + number("regularRounds", t("format.regular"), s.regularRounds ?? Math.max(minimum,10), minimum, locked)
    + `<label for="admin-playoff-places">${esc(t("adminSeason.playoffPlaces"))}`
    + `<select id="admin-playoff-places" name="playoffPlaces"${locked?" disabled":""}>${options}</select></label>`
    + number("finalsRounds",t("format.swiss"),finalsRounds,minFinalsRounds(size),!size)
    + `<label class="season-format__late"><input type="checkbox" name="lateRegistration"${lateRegistration?" checked":""}`
    + `${locked?" disabled":""}>${esc(t("format.late"))}</label>`
    + `<small>${esc(t(locked?"format.locked":"adminSeason.playoffNote"))}</small></div>`;
}

export function syncFormat(form) {
  const size = Number(form.querySelector('[name="playoffPlaces"]').value);
  const rounds = form.querySelector('[name="finalsRounds"]');
  rounds.disabled = !size;
  rounds.min = String(minFinalsRounds(size));
  if (size && Number(rounds.value) < Number(rounds.min)) rounds.value = rounds.min;
}

export function readFormat(form) {
  const field = name => form.querySelector(`[name="${name}"]`);
  const body = {name:field("name").value.trim()};
  if (!field("regularRounds").disabled) {
    body.regularRounds = Number(field("regularRounds").value);
    body.playoffPlaces = Number(field("playoffPlaces").value) || null;
    body.lateRegistration = field("lateRegistration").checked;
  }
  if (field("playoffPlaces").value && !field("finalsRounds").disabled) body.finalsRounds = Number(field("finalsRounds").value);
  return body;
}
