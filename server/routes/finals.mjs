import { currentUser } from "../auth/session.mjs";
import { httpError, readJson, sendJson } from "../http/responses.mjs";
import { finalsBundle } from "../finals/store.mjs";
import { createFinals, changeFinals } from "../finals/competition.mjs";

const path =
  /^\/api\/finals(?:\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:\/(generate|start|discard|limit|result|withdraw|finish|swap|opponent|late|restore|rollback|force|reopen))?)?$/i;

export async function handleFinalsRoutes(request, response, url) {
  const match = path.exec(url.pathname);
  if (!match) return false;
  const [, id, action] = match;
  const user = await currentUser(request);
  if (request.method === "GET" && !action) {
    if (url.searchParams.get("admin") === "1") {
      if (!user) throw httpError(401, "NOT_AUTHORIZED");
      if (!user.is_admin) throw httpError(403, "ADMIN_REQUIRED");
    }
    sendJson(response, 200, await finalsBundle(id, Boolean(user?.is_admin)));
    return true;
  }
  if (request.method !== "POST" || (id && !action)) return false;
  if (!user) throw httpError(401, "NOT_AUTHORIZED");
  if (!user.is_admin) throw httpError(403, "ADMIN_REQUIRED");
  const body = await readJson(request);
  if (!body || typeof body !== "object") throw httpError(400, "FINALS_INVALID");
  const target = id ? await changeFinals(id, action, body, user) : await createFinals(body, user);
  sendJson(response, id ? 200 : 201, await finalsBundle(target, true));
  return true;
}
