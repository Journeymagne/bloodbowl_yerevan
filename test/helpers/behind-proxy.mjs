/**
 * Import this before anything of the server's, and the process under test is one that was told of its
 * reverse proxy: `TRUSTED_PROXIES` is read once, when server/http/client-address.mjs is first loaded, and an
 * import is evaluated before the body of the file that asks for it.
 *
 * `PROXY` is an address inside the named subnet, to send requests from as the proxy would.
 */
process.env.TRUSTED_PROXIES = "172.18.0.0/16";

export const PROXY = "172.18.0.2";
