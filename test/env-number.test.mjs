import assert from "node:assert/strict";
import test from "node:test";

import { positiveIntegerFromEnv } from "../server/config/env-number.mjs";
import { loggingErrors } from "./helpers/api-db.mjs";

test("a limit that is not set, or set to nothing, is its fallback and says nothing", async () => {
  const { result, logged } = await loggingErrors(() => [
    positiveIntegerFromEnv("LIMIT", 12, {}),
    positiveIntegerFromEnv("LIMIT", 12, { LIMIT: "" }),
  ]);
  assert.deepEqual(result, [12, 12]);
  assert.deepEqual(logged, []);
});

test("a limit set to a whole number of at least one is that number", async () => {
  const { result, logged } = await loggingErrors(() => ["1", "25", " 40 "].map((LIMIT) => positiveIntegerFromEnv("LIMIT", 12, { LIMIT })));
  assert.deepEqual(result, [1, 25, 40]);
  assert.deepEqual(logged, []);
});

test("a limit set to anything else is its fallback, and the log names the variable without repeating its value", async () => {
  for (const LIMIT of ["abc", "0", "-3", "2.5", "12 teams", "Infinity"]) {
    const { result, logged } = await loggingErrors(() => positiveIntegerFromEnv("LIMIT", 12, { LIMIT }));
    assert.equal(result, 12, LIMIT);
    assert.deepEqual(logged, [["[config] LIMIT is not a whole number of at least 1; using 12"]], LIMIT);
  }
});
