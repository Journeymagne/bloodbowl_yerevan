import { isMoneyAmount } from "../money.mjs";

// Keep corrections separate from the advancement, injury and match history.
export const validPlayerValue = value => typeof value === "number" && value <= 999999 && isMoneyAmount(value);

export function validAdminEdit(edit) {
  if (!edit || Array.isArray(edit) || typeof edit !== "object") return false;
  if (Object.keys(edit).some(key => !["add", "remove", "value"].includes(key))) return false;
  if (edit.value !== undefined && !validPlayerValue(edit.value)) return false;
  const names = new Set();
  for (const list of [edit.add, edit.remove]) {
    if (!Array.isArray(list) || list.length > 160) return false;
    for (const skill of list) {
      if (typeof skill !== "string" || !skill || skill.length > 120 || skill !== skill.trim() || skill.includes("\0") || names.has(skill)) return false;
      names.add(skill);
    }
  }
  return true;
}

export function adminEditOf({ add, remove, price }) {
  const raw = price.trim().replace(",", ".");
  const value = raw === "" ? undefined : /^\d+(\.\d{1,3})?$/.test(raw) ? Number(raw) : NaN;
  return { add, remove, ...(value === undefined ? {} : { value }) };
}
