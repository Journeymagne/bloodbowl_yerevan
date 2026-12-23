/**
 * A limit read from the environment.
 *
 * `Number(process.env.X || fallback)` turns a typo into NaN, and every comparison with NaN is false. A
 * ceiling read that way is then never reached, or reached at once, and says nothing either way. So a limit
 * is a whole number of at least one, and a value that is not one is named in the log while the fallback
 * stands.
 */
// Importing this is what guarantees the env file is loaded first; see its note.
import "./env.mjs";

/**
 * @param {string} name the variable
 * @param {number} fallback what the limit is when the variable is unset, empty, or no such number
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function positiveIntegerFromEnv(name, fallback, env = process.env) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value > 0) return value;
  // The value itself stays out of the log: a line pasted into the wrong variable may be a secret.
  console.error(`[config] ${name} is not a whole number of at least 1; using ${fallback}`);
  return fallback;
}
