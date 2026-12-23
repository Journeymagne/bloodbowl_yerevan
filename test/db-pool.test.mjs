import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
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

/** A connection as the pool hands one to its listeners: made, then lent out. */
function lentConnection() {
  const connection = new EventEmitter();
  pool.emit("connect", connection);
  pool.emit("acquire", connection);
  return connection;
}

test("a connection that fails while it is lent out is logged once and thrown at nobody", async () => {
  const connection = lentConnection();
  const lost = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
  const { result: heard, logged } = await loggingErrors(() => [
    connection.emit("error", lost),
    connection.emit("error", new Error("Connection terminated unexpectedly")),
  ]);
  assert.deepEqual(heard, [true, true], "somebody listens, to the second word about the same loss too");
  assert.deepEqual(logged, [["[db] a database connection in use failed (57P01): terminating connection due to administrator command"]]);
});

test("a connection that is back in the pool is the pool's to report: its failure is not said twice", async () => {
  const connection = lentConnection();
  pool.emit("release", undefined, connection);
  const { result: heard, logged } = await loggingErrors(() => connection.emit("error", new Error("gone")));
  assert.equal(heard, true, "somebody still listens");
  assert.deepEqual(logged, []);
});

/**
 * A process that holds the server's own pool, the way the server does. It answers each line on its input with
 * the id of the database backend that served a query. The line `transaction` opens one of the server's
 * transactions instead: it says which backend holds it, waits for the next line, runs a second query inside
 * and answers `committed` or `refused`. The process leaves when its input closes.
 */
const HOLDER = `
  import { createInterface } from "node:readline";
  import { pool } from "./server/db/pool.mjs";
  import { withTransaction } from "./server/db/transaction.mjs";
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const backend = async (db) => (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  for (let line = await lines.next(); !line.done; line = await lines.next()) {
    if (line.value !== "transaction") { console.log(await backend(pool)); continue; }
    console.log(await withTransaction(async (client) => {
      console.log(await backend(client));
      await lines.next();
      await client.query("SELECT 1");
      return "committed";
    }).catch(() => "refused"));
  }
  await pool.end();
`;

/**
 * Runs `run` beside a holder of the pool on `url`: `ask(line)` sends it a line and gives its next answer,
 * `said()` gives the next line of its log. The holder must still be up at the end, and leave with code 0.
 */
async function withHolder(url, run) {
  const holder = spawn(process.execPath, ["--input-type=module", "-e", HOLDER], {
    cwd: rootDir, env: { ...process.env, DATABASE_URL: url }, stdio: ["pipe", "pipe", "pipe"],
  });
  holder.stdin.on("error", () => {}); // a line written to a holder that died: its exit is what the test reports
  const answers = createInterface({ input: holder.stdout })[Symbol.asyncIterator]();
  const logs = createInterface({ input: holder.stderr })[Symbol.asyncIterator]();
  const exited = once(holder, "exit").then(([code]) => { throw new Error(`the process holding the pool exited with code ${code}`); });
  exited.catch(() => {}); // only a race it loses is an error; at the end it is how the process is meant to leave
  const next = async (lines) => (await Promise.race([lines.next(), exited])).value;
  try {
    await run({
      ask: (line) => { holder.stdin.write(`${line}\n`); return next(answers); },
      said: () => next(logs),
    });
  } finally {
    holder.stdin.end();
    if (holder.exitCode === null) await once(holder, "exit");
  }
  assert.equal(holder.exitCode, 0);
}

test("a process whose idle database connection is cut stays up and serves the next query on a new one", { skip: scratchSkip }, async () => {
  await withScratchDatabase(async ({ client, url }) => {
    await withHolder(url, async ({ ask, said }) => {
      const first = Number(await ask("first"));
      assert.ok(first > 0, "the first query was served");

      await client.query("SELECT pg_terminate_backend($1)", [first]);
      assert.match(await said(), /^\[db\] an idle database connection failed \(57P01\)/);

      const second = Number(await ask("second"));
      assert.ok(second > 0 && second !== first, `served by a new backend (${first} -> ${second})`);
    });
  });
});

test("a process whose connection is cut in the middle of a transaction stays up: the transaction is refused, the next query served", { skip: scratchSkip }, async () => {
  await withScratchDatabase(async ({ client, url }) => {
    await withHolder(url, async ({ ask, said }) => {
      const held = Number(await ask("transaction"));
      assert.ok(held > 0, "the transaction has its connection");

      await client.query("SELECT pg_terminate_backend($1)", [held]);
      assert.match(await said(), /^\[db\] a database connection in use failed \(57P01\)/);

      assert.equal(await ask("go on"), "refused", "its next query finds the connection gone");
      const after = Number(await ask("again"));
      assert.ok(after > 0 && after !== held, `served by a new backend (${held} -> ${after})`);
    });
  });
});
