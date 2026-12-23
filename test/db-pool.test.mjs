import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { pool } from "../server/db/pool.mjs";
import { loggingErrors } from "./helpers/api-db.mjs";
import { scratchSkip, withScratchDatabase } from "./helpers/scratch-db.mjs";

const rootDir = fileURLToPath(new URL("..", import.meta.url));

test("an error the pool reports on an idle connection is logged in one line and thrown at nobody", async () => {
  const lost = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
  const { result: heard, logged } = await loggingErrors(() => pool.emit("error", lost, {}));
  assert.equal(heard, true, "somebody listens: an emitter throws an error event nobody listens to");
  assert.deepEqual(logged, [["[db] an idle database connection failed (57P01): terminating connection due to administrator command"]]);
});

/**
 * A process that holds the server's own pool, the way the server does: it answers each line on its input with
 * the id of the database backend that served a query, and leaves when its input closes.
 */
const HOLDER = `
  import { createInterface } from "node:readline";
  import { pool } from "./server/db/pool.mjs";
  for await (const line of createInterface({ input: process.stdin })) {
    const { rows } = await pool.query("SELECT pg_backend_pid() AS pid");
    console.log(rows[0].pid);
  }
  await pool.end();
`;

test("a process whose idle database connection is cut stays up and serves the next query on a new one", { skip: scratchSkip }, async () => {
  await withScratchDatabase(async ({ client, url }) => {
    const holder = spawn(process.execPath, ["--input-type=module", "-e", HOLDER], {
      cwd: rootDir, env: { ...process.env, DATABASE_URL: url }, stdio: ["pipe", "pipe", "pipe"],
    });
    const answers = createInterface({ input: holder.stdout })[Symbol.asyncIterator]();
    const said = createInterface({ input: holder.stderr })[Symbol.asyncIterator]();
    const exited = once(holder, "exit").then(([code]) => { throw new Error(`the process holding the pool exited with code ${code}`); });
    exited.catch(() => {}); // only a race it loses is an error; at the end it is how the process is meant to leave
    const next = async (lines) => (await Promise.race([lines.next(), exited])).value;
    try {
      holder.stdin.write("first\n");
      const first = Number(await next(answers));
      assert.ok(first > 0, "the first query was served");

      await client.query("SELECT pg_terminate_backend($1)", [first]);
      assert.match(await next(said), /^\[db\] an idle database connection failed \(57P01\)/);

      holder.stdin.write("second\n");
      const second = Number(await next(answers));
      assert.ok(second > 0 && second !== first, `served by a new backend (${first} -> ${second})`);
    } finally {
      holder.stdin.end();
      if (holder.exitCode === null) await once(holder, "exit");
    }
    assert.equal(holder.exitCode, 0);
  });
});
