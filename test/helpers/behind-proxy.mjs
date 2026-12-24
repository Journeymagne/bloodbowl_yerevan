/**
 * Import this before anything of the server's, and the process under test is one that was told of its
 * reverse proxy: `TRUSTED_PROXIES` is read once, when server/http/client-address.mjs is first loaded, and an
 * import is evaluated before the body of the file that asks for it.
 *
 * Two proxies are named. `PROXY` is an address inside the named subnet, to send made-up requests from as
 * the proxy would. `127.0.0.1` is where a test's real requests to a server it started come from: they are
 * then the proxy's, and their `X-Forwarded-For` says which visitor each one is.
 */
process.env.TRUSTED_PROXIES = "172.18.0.0/16, 127.0.0.1";

export const PROXY = "172.18.0.2";
