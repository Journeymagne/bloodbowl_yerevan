import "./helpers/behind-proxy.mjs";

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import { createPlayServer } from "../scripts/serve-play.mjs";
import { createRoomHandler } from "../server/play/rooms.mjs";
import { applyCommand } from "../src/play/engine.mjs";
import { record } from "../src/play/model.mjs";
import { createMatch } from "./helpers/play-state.mjs";

/** Two servers: one whose visitors may have three rooms each, one with the limit the setting gives. */
const servers = [createPlayServer({ roomsPerAddress: 3 }), createPlayServer()];
const bases = [];
before(async () => {
  for (const server of servers) {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    bases.push(`http://127.0.0.1:${server.address().port}`);
  }
});
after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  }
});

/** A request as the proxy passes it on: `visitor` is whose it is; none, and the proxy says nothing. */
async function post(path, visitor, base = bases[0]) {
  const response = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(visitor ? { "X-Forwarded-For": visitor } : {}) },
    body: "{}",
  });
  return { status: response.status, body: await response.json() };
}
const open = async (visitor, base) => {
  const made = await post("/api/play/rooms", visitor, base);
  assert.equal(made.status, 201, made.body.error);
  return made.body;
};
/** Whether the room is still there. It asks for the second seat, so it is the last thing a test does with a room. */
const stands = async ({ code }, base) => (await post(`/api/play/rooms/${code}/join`, undefined, base)).status !== 404;
/** Rooms are told apart by when they were last touched, to the millisecond. */
const pause = () => new Promise((resolve) => { setTimeout(resolve, 5); });

/** Somebody at the table: the room's event stream, open until `leave()`. */
async function sit(room) {
  const abort = new AbortController();
  const response = await fetch(`${bases[0]}/api/play/rooms/${room.code}/events?token=${room.token}`, { signal: abort.signal });
  const reader = response.body.getReader();
  await reader.read();
  return { leave: async () => { abort.abort(); await reader.cancel().catch(() => {}); } };
}

test("a visitor's room over the limit closes the one of theirs that has been quiet longest", async () => {
  const anna = "203.0.113.7";
  const first = await open(anna);
  await pause();
  const second = await open(anna);
  await pause();
  const third = await open(anna);
  await pause();
  assert.equal((await post(`/api/play/rooms/${first.code}/join`, "198.51.100.20")).status, 200, "somebody came to the first: it is not the quietest now");
  await pause();
  const fourth = await open(anna);
  assert.deepEqual(await Promise.all([first, second, third, fourth].map((room) => stands(room))), [true, false, true, true]);
});

test("a room somebody is in is not closed for a new one: with every one of them in use the visitor is told so", async () => {
  const boris = "203.0.113.50";
  const rooms = [await open(boris), await open(boris), await open(boris)];
  const seats = [];
  for (const room of rooms) seats.push(await sit(room));
  try {
    const refused = await post("/api/play/rooms", boris);
    assert.equal(refused.status, 429);
    assert.match(refused.body.error, /rooms/i);
    await seats[1].leave();
    let made;
    for (let attempt = 0; attempt < 100 && made?.status !== 201; attempt += 1) {
      await pause();
      made = await post("/api/play/rooms", boris);
    }
    assert.equal(made.status, 201, "the room that was left makes way");
    assert.deepEqual(await Promise.all(rooms.map((room) => stands(room))), [true, false, true]);
  } finally {
    for (const seat of seats) await seat.leave();
  }
});

test("another visitor's rooms are neither counted nor closed", async () => {
  const [vera, gleb] = ["203.0.113.80", "203.0.113.81"];
  const rooms = [await open(vera), await open(vera), await open(vera)];
  const other = await open(gleb);
  assert.deepEqual(await Promise.all([...rooms, other].map((room) => stands(room))), [true, true, true, true]);
});

test("where the server cannot tell visitors apart, nobody is limited by the address", async () => {
  const rooms = [];
  for (let n = 0; n < 5; n += 1) rooms.push(await open(undefined));
  assert.deepEqual(await Promise.all(rooms.map((room) => stands(room))), Array(5).fill(true));
});

test("a visitor has eight rooms unless the setting says otherwise", async () => {
  const dana = "203.0.113.90";
  const rooms = [];
  for (let n = 0; n < 9; n += 1) {
    rooms.push(await open(dana, bases[1]));
    await pause();
  }
  assert.deepEqual(await Promise.all(rooms.map((room) => stands(room, bases[1]))), [false, ...Array(8).fill(true)]);
});

/** The rooms' handler asked as a listener asks it, over a connection of the test's making. */
async function ask(handle, socket) {
  const request = Object.assign(Readable.from([Buffer.from("{}")]), { method: "POST", headers: { host: "play.test" }, socket });
  const answer = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  await handle(request, answer, new URL("http://play.test/api/play/rooms"));
  return answer;
}

test("a request with no address to be counted by opens no room", async () => {
  const handle = createRoomHandler({ roomsPerAddress: 2 });
  // A connection that closed before anything had read where it came from has no address left to read.
  for (let n = 0; n < 120; n += 1) assert.equal((await ask(handle, {})).status, 400, `request ${n + 1}`);
  const made = await ask(handle, { remoteAddress: "198.51.100.77" });
  assert.equal(made.status, 201, "none of them left a room standing: the server, which holds a hundred, is not full");
});

test("the server holds a hundred rooms and no more, however many are asked for at once", async () => {
  const handle = createRoomHandler();
  const answers = await Promise.all(Array.from({ length: 130 }, (unused, n) => ask(handle, { remoteAddress: `198.51.100.${n}` })));
  const count = (status) => answers.filter((answer) => answer.status === status).length;
  assert.deepEqual([count(201), count(409)], [100, 30]);
  assert.equal((await ask(handle, { remoteAddress: "198.51.100.200" })).body.error, "The demo server is full.");
});

test("chat written while a roll waits is kept to its last hundred messages", () => {
  const s = applyCommand(createMatch(), { type: "block", id: "0-0", target: "1-0" });
  assert.equal(s.pending.type, "roll");
  for (let n = 1; n <= 150; n += 1) record(s, `Home: message ${n}`, "chat");
  const kept = s.pending.transaction.chat.map(({ text }) => text);
  assert.deepEqual([kept.length, kept[0], kept.at(-1)], [100, "Home: message 51", "Home: message 150"]);
  assert.equal(s.log.at(-1).text, "Home: message 150");
});
