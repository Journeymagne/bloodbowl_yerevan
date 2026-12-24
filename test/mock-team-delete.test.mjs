import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { fileURLToPath } from "node:url";

/*
 * The mock API's delete of a team (scripts/mock-api.mjs) answers a team it does not have as the server does
 * (test/team-routes.test.mjs): 404 TEAM_NOT_FOUND, which the teams' list reads as the team being gone
 * (test/teams-data.test.mjs). The mock is a program, not a module, so it is started here, on a port the system
 * picks (MOCK_PORT=0), which the line it prints as it starts names. It reads the built data: run `npm run build` first.
 */

const MOCK = fileURLToPath(new URL("../scripts/mock-api.mjs", import.meta.url));

/** The mock, started; `ask(method, path, body)` gives `[status, payload]`. It is stopped when the test ends. */
async function startedMock(t) {
  const mock = spawn(process.execPath, [MOCK], { env: { ...process.env, MOCK_PORT: "0" }, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => mock.kill());
  const [line] = await Promise.race([once(mock.stdout, "data"), once(mock, "exit").then(([code]) => { throw new Error(`the mock stopped as it started (${code})`); })]);
  const base = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base && !base.endsWith(":0"), `the line the mock prints names the port it took: ${line}`);
  return async (method, path, body) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
    return [response.status, await response.json()];
  };
}

test("the mock's delete of a team it does not have is 404 TEAM_NOT_FOUND, and no other team goes", async (t) => {
  const ask = await startedMock(t);
  const [, { team }] = await ask("POST", "/api/teams", { name: "Mock Wolves", baseTeamSlug: "teams/human" });
  const ids = async () => (await ask("GET", "/api/teams"))[1].teams.map(({ id }) => id);
  const before = await ids();
  assert.ok(before.includes(team.id) && before.length > 1, `${before}`);

  assert.deepEqual(await ask("DELETE", `/api/teams/${team.id}`), [200, { ok: true }]);
  const left = before.filter((id) => id !== team.id);
  assert.deepEqual(await ids(), left);

  const [status, payload] = await ask("DELETE", `/api/teams/${team.id}`);
  assert.deepEqual([status, payload.error?.code], [404, "TEAM_NOT_FOUND"], "the team is gone already");
  assert.deepEqual((await ask("DELETE", "/api/teams/nobody-has-this"))[1].error?.code, "TEAM_NOT_FOUND");
  assert.deepEqual(await ids(), left, "and the list is as it was");
});
