import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

import { bundleLeague } from "./lib/bundle-league.mjs";
import { inlineCssImports } from "./lib/inline-css.mjs";
import { minifyCss } from "./lib/minify-css.mjs";
import { pruneStale } from "./lib/prune-dir.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(rootDir, "dist");

/** Every file this build writes under dist/: what is not in it after the build is stale (lib/prune-dir.mjs). */
const written = new Set();

/** Write `file` and remember it as this build's. */
async function writeBuilt(file, content) {
  await fs.writeFile(file, content);
  written.add(file);
}

async function copyDir(from, to) {
  await fs.mkdir(to, { recursive: true });
  const entries = await fs.readdir(from, { withFileTypes: true });

  for (const entry of entries) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await copyDir(source, target);
    } else if (entry.isFile()) {
      await fs.copyFile(source, target);
      written.add(target);
    }
  }
}

/** The unbundled /play prototype still uses one release token for its module graph. */
async function assetVersion() {
  const hash = crypto.createHash("sha256");
  const files = [
    path.join(rootDir, "index.html"),
    path.join(rootDir, "public", "play.html"),
    ...(await sourceFiles(path.join(rootDir, "src"))),
    ...["data.en.json", "data.ru.json"].map((name) => path.join(rootDir, "public", name)),
  ];
  for (const file of files.sort()) hash.update(await fs.readFile(file));
  return `gata-${hash.digest("hex").slice(0, 10)}`;
}

/** Every script and stylesheet under a directory, recursively. */
async function sourceFiles(dir) {
  const found = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await sourceFiles(full)));
    else if (/\.(mjs|js|css)$/.test(entry.name)) found.push(full);
  }
  return found;
}

/** Version unbundled imports for /play. Never rewrite a content-addressed chunk from a previous build. */
async function stampImports(dir, version) {
  for (const file of await sourceFiles(dir)) {
    if (file.endsWith(".css") || !written.has(file)) continue;
    const source = await fs.readFile(file, "utf8");
    const stamped = source.replace(
      /(from\s*["'])(\.[^"']+\.(?:mjs|js))(["'])/g,
      (whole, before, specifier, after) => `${before}${specifier}?v=${version}${after}`,
    );
    if (stamped !== source) await fs.writeFile(file, stamped);
  }
}

const fingerprint = (bytes) => "gata-" + crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12);
const fileVersion = async (file) => fingerprint(await fs.readFile(path.join(distDir, file)));

async function buildLeaguePage() {
  const chunks = await bundleLeague(rootDir);
  const dir = path.join(distDir, "src/chunks");
  await fs.mkdir(dir, { recursive: true });
  const entry = chunks.find(chunk => chunk.isEntry);
  for (const chunk of chunks) await writeBuilt(path.join(dir, chunk.fileName), chunk.code);
  // A coach may have the previous entry open and navigate to an uncached screen
  // after the deploy. Retain just that generation, including across repeat builds.
  await keepPreviousChunks(dir, entry.fileName, chunks.map(chunk => chunk.fileName));

  let html = await fs.readFile(path.join(rootDir, "index.html"), "utf8");
  const preloads = [entry.fileName, ...entry.imports].map(file => `<link rel="modulepreload" href="src/chunks/${file}">`);
  const versions = [];
  for (const locale of ["en", "ru"]) {
    const dict = "src/i18n/" + locale + ".json";
    const version = await fileVersion(dict);
    versions.push(`data-dict-${locale}="${version}"`, `data-ref-${locale}="${await fileVersion("public/data." + locale + ".json")}"`);
    preloads.push(`<link rel="preload" as="fetch" crossorigin href="${dict}?v=${version}">`);
  }
  html = html.replace('<html lang="en">', '<html lang="en" ' + versions.join(" ") + ">")
    .replace(/src\/app\.js\?v=[^"]+/, "src/chunks/" + entry.fileName)
    .replace("    <!-- League preloads -->", "    " + preloads.join("\n    "));
  for (const [attribute, prefix, file] of html.matchAll(/((?:src|href)=")([^"?]+)\?v=[^"]+"/g)) {
    if (!file.endsWith(".json")) html = html.replace(attribute, prefix + file + '?v=' + await fileVersion(file) + '"');
  }
  return html;
}

async function keepPreviousChunks(dir, entry, files) {
  const manifest = path.join(distDir, ".league-chunks.json");
  const old = await fs.readFile(manifest, "utf8").then(JSON.parse, error => {
    if (error.code !== "ENOENT") throw error;
    return {};
  });
  const previous = (old.entry === entry ? old.previous : old.files) ?? [];
  for (const file of previous) {
    if (/^[\w-]+\.js$/.test(file)) written.add(path.join(dir, file));
  }
  await writeBuilt(manifest, JSON.stringify({ entry, files, previous }));
}

/**
 * The offline preview inlines the reference data so no fetch is needed.
 *
 * Inline means a <script> block, which the deployed site refuses since step
 * 17.5 — its Content-Security-Policy allows no inline script at all. So this
 * file is for a local static server, not for the deployed host: opened there
 * it would load the page and no data.
 */
function buildLocalPreview(html, enDataJson, ruDataJson) {
  const scriptPattern = /<script type="module" src="(src\/chunks\/league-[\w-]+\.js)"><\/script>/;
  const match = html.match(scriptPattern);
  if (!match) {
    throw new Error("build-site: could not find the module script tag in index.html; update buildLocalPreview().");
  }
  const inlineData = `<script>window.__REFERENCE_DATA__ = { en: ${enDataJson}, ru: ${ruDataJson} };</script>`;
  // Stays type="module" — src/app.js imports its domain modules, so a classic
  // script would fail. That means this file has to be *served* (npm run dev,
  // or any static server pointed at dist/), not opened straight off disk.
  return html.replace(scriptPattern, `${inlineData}\n    <script type="module" src="${match[1]}"></script>`);
}

await fs.mkdir(distDir, { recursive: true });

const version = await assetVersion();

await copyDir(path.join(rootDir, "src"), path.join(distDir, "src"));
await stampImports(path.join(distDir, "src"), version);
await copyDir(path.join(rootDir, "public"), path.join(distDir, "public"));
const playPath = path.join(distDir, "public", "play.html");
const playHtml = (await fs.readFile(playPath, "utf8")).replace(
  /((?:src|href)="\/src\/play\/[^"]+\.(?:mjs|js|css))"/g, `$1?v=${version}"`,
);
await writeBuilt(playPath, playHtml);
await copyDir(path.join(rootDir, "assets"), path.join(distDir, "assets"));
const stylesPath = path.join(distDir, "src", "styles.css");
await writeBuilt(stylesPath, minifyCss(await inlineCssImports(stylesPath)));

const indexHtml = await buildLeaguePage();
await writeBuilt(path.join(distDir, "index.html"), indexHtml);

const enDataJson = (await fs.readFile(path.join(rootDir, "public", "data.en.json"), "utf8"))
  .replace(/</g, "\\u003c");
const ruDataJson = (await fs.readFile(path.join(rootDir, "public", "data.ru.json"), "utf8"))
  .replace(/</g, "\\u003c");
await writeBuilt(
  path.join(distDir, "local-preview.html"),
  buildLocalPreview(indexHtml, enDataJson, ruDataJson),
);

// Last, once every file of this build is in place: what an earlier build left and this one did not write goes.
const stale = await pruneStale(distDir, written);

console.log(`Built static site into dist (asset version ${version})${stale.length ? `; removed ${stale.length} stale file(s)` : ""}`);
