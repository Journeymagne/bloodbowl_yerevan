/**
 * Whose request this is, as an address: what the things that are counted per visitor count by (a sign-in's
 * guesses, registrations, the rooms of /play).
 *
 * A connection has an address of its own, and for a server that visitors reach directly that is the
 * visitor's. Behind a reverse proxy every connection comes from the proxy, which says who asked in
 * `X-Forwarded-For`. That header is a line of text anybody can send, so it is read only from the proxies
 * the deployment names in `TRUSTED_PROXIES`, and only its last entry: the address the proxy itself heard
 * from, which the proxy adds to the end. Whatever stands before it came with the request, written by
 * whoever sent it, and is never read.
 *
 * `TRUSTED_PROXIES` is a list of addresses and subnets, by comma or space: `172.18.0.0/16`, `127.0.0.1`,
 * `::1`. Empty, the default, means no header is ever read and every visitor behind a proxy has the proxy's
 * address — how the server behaved before this module. Name here only what really is the proxy: an
 * address named by mistake can write itself any address it likes.
 *
 * An address the proxy passes on that is itself named is nobody's own: it is the proxy's network speaking
 * (its gateway, when the network forwards a connection itself; another machine in it), and the visitors
 * behind it cannot be told apart. They are counted together under the proxy's address, as before the
 * setting existed, and the log says so once.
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

/** What a request is counted under when it has no connection to read an address from: one that was closed, most likely. */
export const NO_ADDRESS = "unknown";

/** The eight groups of an IPv6 address, written out. */
function ipv6Groups(address) {
  // The URL parser writes every spelling of an address one way: lower case, an IPv4 ending as two groups,
  // the longest run of zeros as "::". A zone (`%eth0`) names an interface of the machine, not the network.
  const [head, tail] = new URL(`http://[${address.split("%")[0]}]`).hostname.slice(1, -1).split("::");
  const [left, right] = [head ? head.split(":") : [], tail ? tail.split(":") : []];
  return tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
}

/**
 * An address as it is compared and counted: IPv4 written inside IPv6 is the IPv4 one, whichever way the
 * last four bytes are spelt (`::ffff:1.2.3.4`, `::ffff:102:304`).
 */
function plainAddress(text) {
  const address = String(text ?? "").trim();
  if (net.isIP(address) !== 6) return address;
  const groups = ipv6Groups(address);
  if (groups[5] !== "ffff" || groups.slice(0, 5).some((group) => group !== "0")) return address;
  const [high, low] = [parseInt(groups[6], 16), parseInt(groups[7], 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/** What a visitor is counted by: an IPv4 address itself, and the /64 network an IPv6 address is in. */
function countedBy(address) {
  return net.isIP(address) === 6 ? `${ipv6Groups(address).slice(0, 4).join(":")}::/64` : address;
}

const NOT_ONE = "is not an address or a subnet";
const EVERYONE = "names every address there is, and any of them could then say it was anyone";

/** Adds one entry of the list, an address or `address/bits`; says why not when it is left out. */
function addEntry(list, entry) {
  const [text, bits, more] = entry.split("/");
  const address = plainAddress(text);
  const family = FAMILY[net.isIP(address)];
  if (!family || more !== undefined) return NOT_ONE;
  if (bits === undefined) {
    list.addAddress(address, family);
    return null;
  }
  const prefix = /^\d{1,3}$/.test(bits) ? Number(bits) : NaN;
  if (!(prefix <= (family === "ipv4" ? 32 : 128))) return NOT_ONE;
  if (prefix === 0) return EVERYONE;
  list.addSubnet(address, prefix, family);
  return null;
}

/**
 * The proxies whose `X-Forwarded-For` is read, from the setting's text.
 *
 * @param {string} [text] `TRUSTED_PROXIES`: addresses and subnets, by comma or space
 * @param {(line: string) => void} [log] told of each entry that is left out, and why: one that is neither,
 *   and one that names every address there is (`0.0.0.0/0`, `::/0`)
 * @returns {net.BlockList}
 */
export function parseTrustedProxies(text, log = console.error) {
  const list = new net.BlockList();
  for (const entry of String(text ?? "").split(/[\s,]+/).filter(Boolean)) {
    const why = addEntry(list, entry);
    if (why) log(`[config] TRUSTED_PROXIES: "${entry}" ${why}; left out`);
  }
  return list;
}

const TRUSTED_PROXIES = parseTrustedProxies(process.env.TRUSTED_PROXIES);

/**
 * What the setting came to, in a line for the log the server writes as it starts: whose header is read,
 * or that nobody's is.
 *
 * @param {net.BlockList} [trusted] `TRUSTED_PROXIES` unless a test says otherwise
 * @returns {string}
 */
export function trustedProxiesNote(trusted = TRUSTED_PROXIES) {
  const named = trusted.rules.map((rule) => rule.replace(/^(?:Address|Subnet): IPv[46] /, ""));
  return named.length
    ? `X-Forwarded-For is read from the proxies TRUSTED_PROXIES names: ${named.join(", ")}`
    : "TRUSTED_PROXIES names no proxy: X-Forwarded-For is not read, and everyone behind a reverse proxy counts as one visitor";
}

/**
 * A log that says a line once, and no more than a few lines in all: for what is worth knowing and would
 * otherwise be said on every request, however many addresses it could be said about.
 *
 * @param {(line: string) => void} [log] @param {number} [most] how many different lines are said
 * @returns {(line: string) => void}
 */
export function sayingOnce(log = console.error, most = 5) {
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
 * What a named proxy's header says of who asked: its last entry, which the proxy added itself.
 *
 * @returns {{visitor: string}|{named: string}|null} the visitor's address; or the entry when it is itself
 *   a named address, which is no visitor's; or null for a header that ends in no address at all
 */
function forwarded(header, trusted) {
  const last = plainAddress(String(header ?? "").split(",").at(-1));
  if (!net.isIP(last)) return null;
  return trusts(trusted, last) ? { named: last } : { visitor: last };
}

/**
 * The address a request is counted under (for IPv6, the network: `countedBy`), and whether it is one
 * visitor's.
 *
 * `shared` is true when the address stands for more visitors than one, or may: a named proxy whose header
 * names no visitor (none, one that ends in no address, one that ends in a named address), an address that
 * was not named and sent the header anyway (a proxy the server was not told of, most likely), and a
 * request with no connection to read. A rule that would punish every visitor behind such an address for
 * what one of them did asks about it first.
 *
 * Two of those are told to the log, once each for an address: a header from an address that is not named
 * (the deployment's proxy was left out of the setting, or the setting names another network), and a named
 * address passed on as if it were a visitor. The line has the address to look at.
 *
 * @param {{headers?: object, socket?: {remoteAddress?: string}}} request
 * @param {net.BlockList} [trusted] the proxies whose header is read; `TRUSTED_PROXIES` unless a test says otherwise
 * @param {(line: string) => void} [say] told what the log should know
 * @returns {{address: string, shared: boolean}}
 */
export function clientAddress(request, trusted = TRUSTED_PROXIES, say = sayOnce) {
  const peer = plainAddress(request?.socket?.remoteAddress);
  if (!peer) return { address: NO_ADDRESS, shared: true };
  const header = request.headers?.["x-forwarded-for"];
  if (!trusts(trusted, peer)) {
    if (header !== undefined) {
      say(`[config] a request from ${peer} came with X-Forwarded-For, and TRUSTED_PROXIES does not name that address, `
        + "so everyone behind it is counted as one visitor. If it is this site's reverse proxy, name it there (DEPLOYMENT.md).");
    }
    return { address: countedBy(peer), shared: header !== undefined };
  }
  const said = forwarded(header, trusted);
  if (said?.visitor) return { address: countedBy(said.visitor), shared: false };
  if (said?.named) {
    say(`[config] the proxy at ${peer} passed on a request it heard from ${said.named}, which TRUSTED_PROXIES names too, `
      + "so it is no visitor's address: requests that come that way are counted as one visitor's (DEPLOYMENT.md).");
  }
  return { address: countedBy(peer), shared: true };
}
