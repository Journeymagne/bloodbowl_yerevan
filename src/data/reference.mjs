/**
 * The reference content: teams, skills, traits, star players, rules pages.
 *
 * Built from the Markdown vault by scripts/build-data.mjs into one JSON file
 * per locale. Loaded once per locale and kept, so switching language back and
 * forth costs nothing after the first time.
 *
 * `local-preview.html` inlines both locales into `window.__REFERENCE_DATA__`
 * instead, so the offline preview needs no fetches.
 */

import { stripMarkdownFormatting } from "../core/markdown.mjs";

const cache = new Map();

/**
 * Give every page back its `text`.
 *
 * The built file used to carry it — the page's prose with the Markdown taken
 * out — alongside the `body` it is derived from. That was 0.19 MB of the file
 * saying something the file already said. Deriving it here is one pass over
 * 292 strings on load and nothing on the wire.
 *
 * It stays a plain field rather than a getter because search reads it for
 * every page on every keystroke, and a getter would redo the work each time.
 */
function deriveText(data) {
  for (const page of data.pages ?? []) {
    if (typeof page.text !== "string") page.text = stripMarkdownFormatting(page.body ?? "");
  }
  return data;
}

/** The collections that are stored as identifiers rather than as pages. */
const COLLECTIONS = [
  "teams", "skills", "traits", "rules", "cheatsheets", "inducements", "starPlayers", "otherPages",
];

/**
 * Turn each collection of identifiers back into an array of pages.
 *
 * The built file used to carry 276 of its 292 pages twice — once in `pages`
 * and once inside a collection, byte for byte — which was most of its weight.
 * It now stores identifiers, and this puts the references back.
 *
 * The arrays hold **the same objects** as `pages`, not copies: a screen that
 * has a team from `state.data.teams` and one from `state.data.pages` has one
 * object, so nothing can drift between them. That was not true before.
 *
 * Tolerates a file that already holds pages — the inline preview data in
 * local-preview.html is built the old way until it is regenerated, and an
 * unknown identifier is dropped rather than turned into a hole in the array.
 */
export function expandCollections(data) {
  const byId = new Map((data.pages ?? []).map((page) => [page.id, page]));
  for (const name of COLLECTIONS) {
    const collection = data[name];
    if (!Array.isArray(collection)) continue;
    data[name] = collection.map((entry) => (typeof entry === "string" ? byId.get(entry) : entry)).filter(Boolean);
  }
  return deriveText(data);
}

/**
 * @param {string} locale
 * @param {object} options
 * @param {string|Record<string, string>} options.version cache-busting token from index.html
 * @param {typeof fetch} [options.fetchFn]
 * @param {object} [options.inlineData] preloaded locales, keyed by locale
 */
export async function loadReferenceData(locale, { version, fetchFn = fetch, inlineData } = {}) {
  if (cache.has(locale)) return cache.get(locale);

  const inline = inlineData?.[locale];
  if (inline) {
    const expanded = expandCollections(inline);
    cache.set(locale, expanded);
    return expanded;
  }

  const response = await fetchFn(`public/data.${locale}.json?v=${typeof version === "string" ? version : version?.[locale] ?? "dev"}`);
  if (!response.ok) {
    // Without this a 404 fed an HTML error page to JSON.parse and the app
    // reported a parse error instead of a missing file.
    throw new Error(`Reference data for "${locale}" is missing (${response.status}).`);
  }
  const data = expandCollections(await response.json());
  cache.set(locale, data);
  return data;
}

/** Test seam. */
export function clearReferenceCache() {
  cache.clear();
}
