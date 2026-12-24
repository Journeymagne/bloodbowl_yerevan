import assert from "node:assert/strict";
import test from "node:test";

import { clientAddress, parseTrustedProxies, sayingOnce } from "../server/http/client-address.mjs";

const request = (remoteAddress, forwarded) => ({
  headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
  socket: remoteAddress === undefined ? undefined : { remoteAddress },
});

const quiet = () => {};
const docker = parseTrustedProxies("172.18.0.0/16, ::1", quiet);

test("with no proxy named, a visitor is the address the connection came from", () => {
  const none = parseTrustedProxies(undefined, quiet);
  assert.deepEqual(clientAddress(request("203.0.113.7"), none), { address: "203.0.113.7", shared: false });
  assert.deepEqual(clientAddress(request("::ffff:203.0.113.7"), none), { address: "203.0.113.7", shared: false }, "IPv4 written as IPv6");
  assert.deepEqual(clientAddress(request("2001:db8::1"), none), { address: "2001:db8:0:0::/64", shared: false });
});

test("an IPv6 visitor is counted by the network the address is in: one subscriber, however many addresses", () => {
  const none = parseTrustedProxies(undefined, quiet);
  const countedAs = (address) => clientAddress(request(address), none).address;
  assert.equal(countedAs("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(countedAs("2001:DB8:1:2::1"), "2001:db8:1:2::/64", "another address of the same network, however it is written");
  assert.notEqual(countedAs("2001:db8:1:3::1"), countedAs("2001:db8:1:2::1"), "the next network is another visitor");
  assert.equal(countedAs("::1"), "0:0:0:0::/64");
  assert.equal(countedAs("fe80::1%eth0"), "fe80:0:0:0::/64", "a zone is not part of the network");
  assert.equal(countedAs("2001:db8:1:2::203.0.113.7"), "2001:db8:1:2::/64", "an IPv4 address written at the end of an IPv6 one");
  assert.equal(clientAddress(request("172.18.0.2", "2001:db8:1:2::9"), docker).address, "2001:db8:1:2::/64", "through a proxy as well");
  assert.equal(countedAs("203.0.113.7"), "203.0.113.7", "an IPv4 address is itself");
});

test("a named proxy's last forwarded address is the visitor", () => {
  assert.deepEqual(clientAddress(request("172.18.0.2", "203.0.113.7"), docker), { address: "203.0.113.7", shared: false });
  assert.deepEqual(clientAddress(request("::ffff:172.18.0.2", "198.51.100.1, 203.0.113.7"), docker), { address: "203.0.113.7", shared: false },
    "what the visitor wrote in the header comes first and is not read");
  assert.deepEqual(clientAddress(request("::1", " 2001:db8::9 "), docker), { address: "2001:db8:0:0::/64", shared: false });
  assert.deepEqual(clientAddress(request("172.18.0.2", "::ffff:203.0.113.7"), docker), { address: "203.0.113.7", shared: false });
});

test("proxies in a row are stepped over, each only when it is named", () => {
  assert.deepEqual(clientAddress(request("172.18.0.2", "203.0.113.7, 172.18.0.9"), docker), { address: "203.0.113.7", shared: false });
  assert.deepEqual(clientAddress(request("172.18.0.2", "172.18.0.9"), docker), { address: "172.18.0.9", shared: false },
    "a request made from the proxies' own network");
});

test("a header from an address that was not named is not read", () => {
  assert.deepEqual(clientAddress(request("203.0.113.7", "127.0.0.1"), docker, quiet), { address: "203.0.113.7", shared: true });
  assert.deepEqual(clientAddress(request("10.0.0.5", "198.51.100.1"), parseTrustedProxies("", quiet), quiet), { address: "10.0.0.5", shared: true });
});

test("and the log is told which address sent it, so that a proxy left out of the setting can be named", () => {
  const lines = [], say = (line) => lines.push(line);
  clientAddress(request("192.0.2.1", "203.0.113.7"), docker, say);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[config\] .*\b192\.0\.2\.1\b.*TRUSTED_PROXIES/);
  assert.doesNotMatch(lines[0], /203\.0\.113\.7/, "what the header said is not repeated");
  clientAddress(request("172.18.0.2", "203.0.113.7"), docker, say);
  clientAddress(request("172.18.0.2"), docker, say);
  clientAddress(request("192.0.2.1"), docker, say);
  assert.equal(lines.length, 1, "a named proxy and a visitor who sent no header are nothing to tell of");
});

test("a line is said once, and no more than a few lines in all", () => {
  const lines = [], say = sayingOnce((line) => lines.push(line), 2);
  for (const line of ["a", "a", "b", "a", "c", "b"]) say(line);
  assert.deepEqual(lines, ["a", "b"]);
});

test("a named proxy that says nothing usable stands for all its visitors", () => {
  assert.deepEqual(clientAddress(request("172.18.0.2"), docker), { address: "172.18.0.2", shared: true });
  assert.deepEqual(clientAddress(request("172.18.0.2", ""), docker), { address: "172.18.0.2", shared: true });
  assert.deepEqual(clientAddress(request("172.18.0.2", "203.0.113.7, unknown"), docker), { address: "172.18.0.2", shared: true });
  assert.deepEqual(clientAddress(request("172.18.0.2", "203.0.113.7:4711"), docker), { address: "172.18.0.2", shared: true });
});

test("a request with no connection to speak of is counted with the others like it", () => {
  assert.deepEqual(clientAddress(request(undefined), docker), { address: "unknown", shared: true });
  assert.deepEqual(clientAddress({ headers: {}, socket: {} }, docker), { address: "unknown", shared: true });
});

test("the list takes addresses and subnets of either family, by comma or space", () => {
  const list = parseTrustedProxies("127.0.0.1 10.1.0.0/16,fd00::/8 ,::1", quiet);
  assert.equal(list.check("127.0.0.1", "ipv4"), true);
  assert.equal(list.check("127.0.0.2", "ipv4"), false);
  assert.equal(list.check("10.1.200.3", "ipv4"), true);
  assert.equal(list.check("10.2.0.1", "ipv4"), false);
  assert.equal(list.check("fd12::1", "ipv6"), true);
  assert.equal(list.check("::1", "ipv6"), true);
  assert.equal(list.check("2001:db8::1", "ipv6"), false);
});

test("an entry that is no address or subnet is named in the log and left out", () => {
  const said = [];
  const list = parseTrustedProxies("172.18.0.0/16, caddy, 10.0.0.0/33, 300.1.1.1, ::1/129, 10.0.0.1/x", (line) => said.push(line));
  assert.equal(list.check("172.18.0.2", "ipv4"), true, "the entries that are right still count");
  assert.equal(list.check("10.0.0.1", "ipv4"), false);
  assert.deepEqual(said.map((line) => line.match(/"([^"]*)"/)?.[1]), ["caddy", "10.0.0.0/33", "300.1.1.1", "::1/129", "10.0.0.1/x"]);
  assert.ok(said.every((line) => line.startsWith("[config] TRUSTED_PROXIES")), said.join("\n"));
});
