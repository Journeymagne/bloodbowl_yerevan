import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";

import { createRequestListener } from "../server/http/listener.mjs";
import { loggingErrors } from "./helpers/api-db.mjs";

/** The three things a request is handed to, each answering with its own word unless the test says otherwise. */
function handlers(overrides = {}) {
  const calls = [];
  const answer = (name) => async (request, response, url) => {
    calls.push({ name, pathname: url.pathname, query: url.searchParams.get("y") });
    response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": name.length });
    response.end(name);
  };
  return { calls, answerMaintenance: async () => false, handleApi: answer("api"), handleStatic: answer("static"), ...overrides };
}

/** `run(port)` against a real server whose listener is the one server.mjs makes, closed afterwards. */
async function withServer(wiring, run) {
  const server = http.createServer(createRequestListener({ port: 3002, ...wiring }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

/**
 * One request as the bytes say it, so the address reaches the server unchanged, and everything the server sent
 * until it closed the connection. A server that neither answers nor closes within two seconds is an error.
 */
function send(port, target) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let received = "";
    socket.setTimeout(2000, () => {
      socket.destroy();
      reject(new Error(`GET ${target} was neither answered nor closed`));
    });
    socket.on("connect", () => socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
    socket.on("data", (chunk) => { received += chunk; });
    socket.on("error", () => {}); // a connection the server destroys ends in `close`, which is what answers here
    socket.on("close", () => {
      const [head = "", body = ""] = received.split("\r\n\r\n");
      resolve({ status: Number(head.split(" ")[1] ?? 0), body, received });
    });
  });
}

test("an address that cannot be read as a URL is answered 400, and the next request is still served", async () => {
  await withServer(handlers(), async (port) => {
    for (const target of ["//", "/\\", "http://["]) {
      const refused = await send(port, target);
      assert.equal(refused.status, 400, target);
      assert.deepEqual(JSON.parse(refused.body).error, {
        code: "FIELD_INVALID", params: { field: "url" }, message: "The field url is missing or has a value the site does not accept.",
      }, target);
    }
    assert.deepEqual([(await send(port, "/")).status, (await send(port, "/")).body], [200, "static"]);
  });
});

test("an address under /api/ goes to the API with its path and query, anything else to the files, and maintenance answers first", async () => {
  const open = handlers();
  await withServer(open, async (port) => {
    assert.equal((await send(port, "/api/teams?y=1")).body, "api");
    assert.equal((await send(port, "/src/app.js")).body, "static");
    assert.equal((await send(port, "/apiary")).body, "static", "only the /api/ folder is the API's");
  });
  assert.deepEqual(open.calls, [
    { name: "api", pathname: "/api/teams", query: "1" },
    { name: "static", pathname: "/src/app.js", query: null },
    { name: "static", pathname: "/apiary", query: null },
  ]);

  const closed = handlers({
    answerMaintenance: async (request, response) => {
      response.writeHead(503, { "Content-Length": "maintenance".length });
      response.end("maintenance");
      return true;
    },
  });
  await withServer(closed, async (port) => {
    assert.deepEqual([(await send(port, "/api/teams")).status, (await send(port, "/")).body], [503, "maintenance"]);
  });
  assert.deepEqual(closed.calls, []);
});

test("a handler that throws is answered 500 and logged, and the next request is still served", async () => {
  const broken = new Error("the disk is gone");
  let fail = true;
  const wiring = handlers();
  const { handleStatic } = wiring;
  wiring.handleStatic = async (...args) => {
    if (fail) throw broken;
    return handleStatic(...args);
  };
  await withServer(wiring, async (port) => {
    const { result: failed, logged } = await loggingErrors(() => send(port, "/index.html"));
    assert.equal(failed.status, 500);
    assert.equal(JSON.parse(failed.body).error.code, "SERVER_ERROR");
    assert.doesNotMatch(failed.received, /the disk is gone/, "what went wrong stays in the log");
    assert.deepEqual(logged, [[broken]]);
    fail = false;
    assert.equal((await send(port, "/index.html")).body, "static");
  });
});

test("a handler that throws after its answer began has the connection closed, not left open", async () => {
  const wiring = handlers({
    handleApi: async (request, response) => {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.write("half an ans");
      await new Promise((resolve) => setTimeout(resolve, 20)); // the first bytes are on the wire before it fails
      throw new Error("failed half way");
    },
  });
  await withServer(wiring, async (port) => {
    const { result: cut, logged } = await loggingErrors(() => send(port, "/api/slow"));
    assert.equal(cut.status, 200);
    assert.match(cut.body, /half an ans/);
    assert.equal(logged.length, 1);
    assert.equal((await send(port, "/")).body, "static");
  });
});

test("a handler that throws after its answer was complete has the whole answer delivered", async () => {
  const whole = "all of it. ".repeat(800_000); // more than a socket takes in one go: the tail is still to be written
  const wiring = handlers({
    handleApi: async (request, response) => {
      response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": whole.length });
      response.end(whole);
      throw new Error("failed after the answer");
    },
  });
  await withServer(wiring, async (port) => {
    const { result: answered, logged } = await loggingErrors(() => send(port, "/api/export"));
    assert.equal(answered.status, 200);
    assert.equal(answered.body.length, whole.length, "not a byte of a finished answer is cut");
    assert.equal(logged.length, 1, "what was thrown is still in the log");
  });
});
