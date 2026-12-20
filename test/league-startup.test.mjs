import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { bundleLeague } from "../scripts/lib/bundle-league.mjs";

test("the entry loads only the shared shell before routing and defers match, admin and roster screens", async () => {
  const chunks = await bundleLeague(fileURLToPath(new URL("../", import.meta.url)));
  const entry = chunks.find(chunk => chunk.isEntry);
  const shared = chunks.find(chunk => chunk.fileName.startsWith("shared-"));
  assert.deepEqual(entry.imports, [shared.fileName]);
  assert.deepEqual(shared.imports, []);
  assert.ok(Buffer.byteLength(entry.code + shared.code) < 180_000, "check for a heavy eager import");
  for (const screen of ["matches/post.mjs", "admin/season.mjs", "team/roster/index.mjs"]) {
    const chunk = chunks.find(item => item.moduleIds.some(id => id.replaceAll("\\", "/").endsWith("/screens/" + screen)));
    assert.ok(chunk && entry.dynamicImports.includes(chunk.fileName), screen);
  }
  for (const chunk of chunks) {
    assert.match(chunk.fileName, /^[\w-]+-[\w-]{8}\.js$/);
    for (const file of [...chunk.imports, ...chunk.dynamicImports]) {
      assert.ok(chunks.some(item => item.fileName === file), file);
    }
  }
});
