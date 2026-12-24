/**
 * The script the deploy job runs on the server (.github/workflows/deploy.yml), run for real: in a temporary
 * folder that stands for the server, on a checkout one commit behind its origin, with stand-ins for npm, pm2,
 * curl and sleep that write down what they were asked and fail where a test says. git and the shell are the
 * machine's own.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const posix = { skip: process.platform === "win32" ? "the deploy script is the server's: it needs a POSIX shell" : false };

/** The `script: |` block of the deploy job, as the server receives it. */
function deployScript() {
  const lines = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8").split("\n");
  const start = lines.findIndex((line) => /^\s*script: \|\s*$/.test(line));
  assert.ok(start >= 0, "deploy.yml has a `script: |` block");
  const depth = (line) => line.match(/^ */)[0].length;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && depth(line) <= depth(lines[start])) break;
    body.push(line);
  }
  const margin = Math.min(...body.filter((line) => line.trim() !== "").map(depth));
  return body.map((line) => line.slice(margin)).join("\n");
}

const STAND_INS = {
  // A step named in DEPLOY_FAIL fails on the new commit only: the way back has to work.
  npm: `commit=$(git rev-parse HEAD)
echo "npm $* @$commit" >> "$DEPLOY_LOG"
if [ "$commit" = "$DEPLOY_NEW" ]; then
  case ",$DEPLOY_FAIL," in *",$*,"*) exit 1 ;; esac
fi
exit 0`,
  pm2: 'echo "pm2 $* @$(git rev-parse HEAD)" >> "$DEPLOY_LOG"',
  // The health check: the first DEPLOY_UNHEALTHY asks get no answer.
  curl: `asked=$(($(cat "$DEPLOY_ROOT/asked" 2>/dev/null || echo 0) + 1))
echo "$asked" > "$DEPLOY_ROOT/asked"
echo "curl @$(git rev-parse HEAD)" >> "$DEPLOY_LOG"
[ "$asked" -gt "$DEPLOY_UNHEALTHY" ]`,
  sleep: "exit 0",
};

/**
 * Runs the deploy on a server made for it.
 *
 * @param {{fail?: string[], unhealthy?: number, tested?: string, pushedSince?: boolean}} [options] `fail`: the npm
 *   steps that fail on the new commit, as npm is asked for them (`install`, `run build`, `run deploy:migrate`);
 *   `unhealthy`: how many health checks in a row get no answer; `tested`: the commit the job says it tested,
 *   the new one unless given; `pushedSince`: main got one more commit after the one the job tested
 * @returns {{status: number, output: string, log: string[], head: "old"|"new"|string}} how the script ended, what
 *   it printed, what it asked of npm, pm2 and curl in order (each line ends with the commit it was asked on,
 *   as `old` or `new`), and where the site's checkout was left
 */
function deploy({ fail = [], unhealthy = 0, tested, pushedSince = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "gata-deploy-"));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "deploy test",
      GIT_AUTHOR_EMAIL: "deploy@example.invalid", GIT_COMMITTER_NAME: "deploy test", GIT_COMMITTER_EMAIL: "deploy@example.invalid" };
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const [origin, work, site, bin] = ["origin.git", "work", "site", "bin"].map((name) => path.join(root, name));
    git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
    git(root, "clone", "--quiet", origin, work);
    const commit = (text) => {
      writeFileSync(path.join(work, "version"), text);
      git(work, "add", "version");
      git(work, "commit", "--quiet", "--no-gpg-sign", "-m", text);
      git(work, "push", "--quiet", "origin", "HEAD:main");
      return git(work, "rev-parse", "HEAD");
    };
    const old = commit("old");
    git(root, "clone", "--quiet", origin, site); // the server: what is deployed now
    const next = commit("new"); // what the deploy is to bring
    if (pushedSince) commit("newer");

    mkdirSync(bin);
    for (const [name, body] of Object.entries(STAND_INS)) {
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    }
    const log = path.join(root, "log");
    const ran = spawnSync("bash", ["-c", deployScript().replaceAll("/opt/bloodbowl-league", site)], {
      encoding: "utf8",
      env: { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, DEPLOY_ROOT: root, DEPLOY_LOG: log, DEPLOY_NEW: next,
        DEPLOY_FAIL: fail.join(","), DEPLOY_UNHEALTHY: String(unhealthy), TESTED: tested ?? next },
    });
    const named = (text) => text.replaceAll(old, "old").replaceAll(next, "new");
    let asked = "";
    try { asked = readFileSync(log, "utf8"); } catch { /* nothing was asked */ }
    return { status: ran.status, output: `${ran.stdout}${ran.stderr}`, log: named(asked).split("\n").filter(Boolean), head: named(git(site, "rev-parse", "HEAD")) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const BROUGHT = ["npm install @new", "npm run build @new"];
const PUT_BACK = ["npm install @old", "npm run build @old"];

test("a deploy brings the new commit: installs, builds, migrates, restarts, and asks the site whether it answers", posix, () => {
  const { status, log, head, output } = deploy();
  assert.equal(status, 0, output);
  assert.deepEqual(log, [...BROUGHT, "npm run deploy:migrate @new", "pm2 restart bloodbowl-league @new", "curl @new"]);
  assert.equal(head, "new");
});

test("a deploy whose commit is no longer the head of main leaves the site alone: the newer commit has a run of its own", posix, () => {
  const { status, log, head, output } = deploy({ pushedSince: true });
  assert.equal(status, 0, output);
  assert.deepEqual(log, [], "nothing is installed, built, migrated or restarted");
  assert.equal(head, "old");
  assert.match(output, /leaving the deploy to that commit's own run/);
});

test("a deploy that is not told which commit was tested fails before it touches anything", posix, () => {
  const { status, log, head, output } = deploy({ tested: "" });
  assert.notEqual(status, 0, output);
  assert.deepEqual(log, []);
  assert.equal(head, "old");
});

test("a build that fails leaves the previous code on disk, built again, and restarts nothing", posix, () => {
  const { status, log, head, output } = deploy({ fail: ["run build"] });
  assert.notEqual(status, 0, output);
  assert.deepEqual(log, [...BROUGHT, ...PUT_BACK]);
  assert.equal(head, "old");
});

test("an install that fails does the same, before anything is built", posix, () => {
  const { status, log, head, output } = deploy({ fail: ["install"] });
  assert.notEqual(status, 0, output);
  assert.deepEqual(log, ["npm install @new", ...PUT_BACK]);
  assert.equal(head, "old");
});

test("a schema step that fails puts the previous code back and restarts nothing", posix, () => {
  const { status, log, head, output } = deploy({ fail: ["run deploy:migrate"] });
  assert.notEqual(status, 0, output);
  assert.deepEqual(log, [...BROUGHT, "npm run deploy:migrate @new", ...PUT_BACK]);
  assert.equal(head, "old");
});

test("a site that does not answer after the restart is rolled back to the previous code, restarted, and the job fails", posix, () => {
  const { status, log, head, output } = deploy({ unhealthy: 15 });
  assert.notEqual(status, 0, output);
  assert.deepEqual(log, [...BROUGHT, "npm run deploy:migrate @new", "pm2 restart bloodbowl-league @new", ...Array(15).fill("curl @new"),
    ...PUT_BACK, "pm2 restart bloodbowl-league @old", "curl @old"]);
  assert.equal(head, "old");
  assert.match(output, /rolled back, and the site is answering again/);
});

test("a site that is slow to come up is waited for: the fifteenth ask is still in time", posix, () => {
  const { status, log, head, output } = deploy({ unhealthy: 14 });
  assert.equal(status, 0, output);
  assert.equal(log.filter((line) => line === "curl @new").length, 15);
  assert.equal(head, "new");
});

test("a site that does not answer even after the rollback says so, and the job fails", posix, () => {
  const { status, head, output } = deploy({ unhealthy: 99 });
  assert.notEqual(status, 0, output);
  assert.equal(head, "old");
  assert.match(output, /rolled back, but the site is still not answering/);
});
