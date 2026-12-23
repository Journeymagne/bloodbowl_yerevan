/**
 * One request, from its address to its answer.
 *
 * This was the function server.mjs handed to `http.createServer`, and it lived there, where nothing could
 * call it: server.mjs waits for the database and starts listening the moment it is imported. It is here so
 * that a test can put a real request through it (test/request-listener.test.mjs).
 *
 * It is async, and nothing awaits what it returns, so an error it lets out is a rejection nobody handles.
 * Node ends the process on one; under pm2 the process stays and the request is never answered. The address
 * was such an error: `GET //` is no URL against the server's own origin, and `new URL` throws. So the address
 * is read first and refused as a 400, and whatever else is thrown on the way to an answer is logged and
 * answered as a 500. `handleApi` already answers what its routes throw; this is for what it does not see —
 * the maintenance gate and the files.
 */
import { errorPayload } from "./errors.mjs";
import { sendJson } from "./responses.mjs";

/** The request's address against the server's own origin, or null when it cannot be read as one. */
function requestUrl(request, port) {
  try {
    return new URL(request.url || "/", `http://localhost:${port}`);
  } catch {
    return null;
  }
}

/**
 * The listener of the site's one server. A request is offered to the maintenance gate, then to the API when
 * its path is under `/api/`, then to the files; the three are handed in so that server.mjs names them once
 * and a test can stand in for them.
 *
 * @param {object} wiring
 * @param {number} wiring.port the port the server listens on: the origin an address is read against
 * @param {(request, response, url: URL) => Promise<boolean>} wiring.answerMaintenance true when it answered
 * @param {(request, response, url: URL) => Promise<unknown>} wiring.handleApi
 * @param {(request, response, url: URL) => Promise<unknown>} wiring.handleStatic
 * @returns {(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => Promise<void>}
 *   never rejects: 400 FIELD_INVALID `{ field: "url" }` for an address that is no URL; 500 SERVER_ERROR,
 *   with the error in the log, for anything thrown; when the answer had already begun, the connection is
 *   closed, since half an answer cannot be taken back; and an answer that was already complete is left to
 *   finish, since closing would cut what is still on its way
 */
export function createRequestListener({ port, answerMaintenance, handleApi, handleStatic }) {
  return async function onRequest(request, response) {
    response.__request = request;
    const url = requestUrl(request, port);
    if (!url) {
      sendJson(response, 400, errorPayload("FIELD_INVALID", { field: "url" }));
      return;
    }
    try {
      if (await answerMaintenance(request, response, url)) return;
      if (url.pathname.startsWith("/api/")) {
        await handleApi(request, response, url);
        return;
      }
      await handleStatic(request, response, url);
    } catch (error) {
      console.error(error);
      if (response.writableEnded) return;
      if (response.headersSent) response.destroy();
      else sendJson(response, 500, errorPayload("SERVER_ERROR"));
    }
  };
}
