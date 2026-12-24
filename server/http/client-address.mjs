/**
 * Whose request this is, as an address: what the things that are counted per visitor count by (a sign-in's
 * guesses, registrations, the rooms of /play).
 *
 * A connection has an address of its own, and for a server that visitors reach directly that is the
 * visitor's. Behind a reverse proxy every connection comes from the proxy, which says who asked in
 * `X-Forwarded-For`. That header is a line of text anybody can send, so it is read only from the proxies
 * the deployment names in `TRUSTED_PROXIES`, and from the right: each proxy adds the address it heard from
 * to the end, so what a visitor wrote in the header himself comes first and is never reached.
 *
 * `TRUSTED_PROXIES` is a list of addresses and subnets, by comma or space: `172.18.0.0/16`, `127.0.0.1`,
 * `::1`. Empty, the default, means no header is ever read and every visitor behind a proxy has the proxy's
 * address — how the server behaved before this module. Name here only what really is the proxy: an
 * address named by mistake can write itself any address it likes.
 *
 * An IPv6 visitor is counted by the /64 network the address is in, not by the address: a subscriber is
 * given a whole network, and the addresses in it are one visitor's to choose from.
 *
 * Counting and nothing else. What decides who may do something does not ask here: the maintenance
 * bypass looks at the connection's own address (maintenance-flag.mjs), on purpose.
 */
import net from "node:net";

import "../config/env.mjs";

const FAMILY = { 4: "ipv4", 6: "ipv6" };
const MAPPED_IPV4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** An address as it is compared and counted: IPv4 written inside IPv6 (`::ffff:1.2.3.4`) is the IPv4 one. */
function plainAddress(text) {
  const address = String(text ?? "").trim();
  const mapped = address.match(MAPPED_IPV4);
  return mapped && net.isIP(mapped[1]) === 4 ? mapped[1] : address;
}

/** The eight groups of an IPv6 address, written out. */
function ipv6Groups(address) {
  // The URL parser writes every spelling of an address one way: lower case, an IPv4 ending as two groups,
  // the longest run of zeros as "::". A zone (`%eth0`) names an interface of the machine, not the network.
  const [head, tail] = new URL(`http://[${address.split("%")[0]}]`).hostname.slice(1, -1).split("::");
  const [left, right] = [head ? head.split(":") : [], tail ? tail.split(":") : []];
  return tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
}

/** What a visitor is counted by: an IPv4 address itself, and the /64 network an IPv6 address is in. */
function countedBy(address) {
  return net.isIP(address) === 6 ? `${ipv6Groups(address).slice(0, 4).join(":")}::/64` : address;
}

/** Adds one entry of the list, an address or `address/bits`, and says whether it was one. */
function addEntry(list, entry) {
  const [text, bits, more] = entry.split("/");
  const address = plainAddress(text);
  const family = FAMILY[net.isIP(address)];
  if (!family || more !== undefined) return false;
  if (bits === undefined) {
    list.addAddress(address, family);
    return true;
  }
  const prefix = /^\d{1,3}$/.test(bits) ? Number(bits) : NaN;
  if (!(prefix <= (family === "ipv4" ? 32 : 128))) return false;
  list.addSubnet(address, prefix, family);
  return true;
}

/**
 * The proxies whose `X-Forwarded-For` is read, from the setting's text.
 *
 * @param {string} [text] `TRUSTED_PROXIES`: addresses and subnets, by comma or space
 * @param {(line: string) => void} [log] told of each entry that is neither, which is then left out
 * @returns {net.BlockList}
 */
export function parseTrustedProxies(text, log = console.error) {
  const list = new net.BlockList();
  for (const entry of String(text ?? "").split(/[\s,]+/).filter(Boolean)) {
    if (!addEntry(list, entry)) log(`[config] TRUSTED_PROXIES: "${entry}" is not an address or a subnet; left out`);
  }
  return list;
}

const TRUSTED_PROXIES = parseTrustedProxies(process.env.TRUSTED_PROXIES);

/**
 * A log that says a line once, and no more than a few lines in all: for what is worth knowing and would
 * otherwise be said on every request, however many addresses it could be said about.
 *
 * @param {(line: string) => void} [log] @param {number} [most] how many different lines are said
 * @returns {(line: string) => void}
 */
export function sayingOnce(log = console.error, most = 3) {
  const said = new Set();
  return (line) => {
    if (said.has(line) || said.size >= most) return;
    said.add(line);
    log(line);
  };
}

const sayOnce = sayingOnce((line) => console.error(line));

function trusts(list, address) {
  const family = FAMILY[net.isIP(address)];
  return Boolean(family) && list.check(address, family);
}

/**
 * The visitor a trusted proxy's header names: the entries from the right, past every one that is itself a
 * named proxy, to the first that is not. Null when an entry on the way is no address — the header is then
 * not something to count by. A header of named proxies only is a request made from among them, and its
 * first entry is who made it.
 */
function forwardedVisitor(header, trusted) {
  const entries = String(header ?? "").split(",").map(plainAddress);
  let visitor = null;
  for (const entry of entries.reverse()) {
    if (!net.isIP(entry)) return null;
    visitor = entry;
    if (!trusts(trusted, entry)) break;
  }
  return visitor;
}

/**
 * The address a request is counted under (for IPv6, the network: `countedBy`), and whether it is one
 * visitor's.
 *
 * `shared` is true when the address stands for more visitors than one, or may: a named proxy that sent no
 * usable header, an address that was not named and sent the header anyway (a proxy the server was not told
 * of, most likely), and a request with no connection to read. A rule that would punish every visitor behind
 * such an address for what one of them did asks about it first.
 *
 * The second of those is told to the log, once for an address: if the deployment's proxy was left out of
 * the setting, or the setting names another network, that line is where it shows, with the address to name.
 *
 * @param {{headers?: object, socket?: {remoteAddress?: string}}} request
 * @param {net.BlockList} [trusted] the proxies whose header is read; `TRUSTED_PROXIES` unless a test says otherwise
 * @param {(line: string) => void} [say] told of a header from an address that is not named
 * @returns {{address: string, shared: boolean}}
 */
export function clientAddress(request, trusted = TRUSTED_PROXIES, say = sayOnce) {
  const peer = plainAddress(request?.socket?.remoteAddress);
  if (!peer) return { address: "unknown", shared: true };
  const header = request.headers?.["x-forwarded-for"];
  if (!trusts(trusted, peer)) {
    if (header !== undefined) {
      say(`[config] a request from ${peer} came with X-Forwarded-For, and TRUSTED_PROXIES does not name that address, `
        + "so everyone behind it is counted as one visitor. If it is this site's reverse proxy, name it there (DEPLOYMENT.md).");
    }
    return { address: countedBy(peer), shared: header !== undefined };
  }
  const visitor = forwardedVisitor(header, trusted);
  return visitor ? { address: countedBy(visitor), shared: false } : { address: countedBy(peer), shared: true };
}
