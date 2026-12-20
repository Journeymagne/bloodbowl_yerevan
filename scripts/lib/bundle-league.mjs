import path from "node:path";
import { rollup } from "rollup";
import { transform } from "esbuild";

// Everything statically reachable at startup shares a cache entry. Keep the router
// with the entry point because its import URLs change when a lazy screen changes.
function startupModules(entry) {
  const eager = new Set();
  return (id, { getModuleInfo }) => {
    function visit(file) {
      if (eager.has(file)) return;
      eager.add(file);
      for (const child of getModuleInfo(file).importedIds) visit(child);
    }
    if (!eager.size) visit(entry);
    if (eager.has(id) && id !== entry && !id.endsWith(path.join("core", "router.mjs"))) return "shared";
    return undefined;
  };
}

export async function bundleLeague(root) {
  const input = path.join(root, "src/app.js");
  const bundle = await rollup({ input });
  try {
    const { output } = await bundle.generate({
      format: "es",
      entryFileNames: "league-[hash].js",
      chunkFileNames: "[name]-[hash].js",
      manualChunks: startupModules(input),
      onlyExplicitManualChunks: true,
      plugins: [{
        name: "minify",
        async renderChunk(code) {
          const result = await transform(code, { minify: true, target: "es2022", format: "esm" });
          return { code: result.code, map: null };
        },
      }],
    });
    return output;
  } finally {
    await bundle.close();
  }
}
