/**
 * Whether the site takes new coach accounts, as the server says it (`GET /api/auth/registration`).
 *
 * An administrator closes and opens registration («Administration → Coaches»). The sign-in screen asks before it
 * draws the registration form, so a visitor is told the door is closed instead of filling in a form the server
 * will refuse. The server is what refuses (`POST /api/auth/register`, 403 REGISTRATION_CLOSED): this read is a
 * courtesy, and when it fails the page goes on as if the site were open.
 */
import { apiRequest } from "../core/api-client.mjs";

/**
 * @returns {Promise<boolean|null>} true: open; false: closed; null: the site did not say (no connection, a server
 *   that failed, an answer without the word)
 */
export async function readRegistrationOpen() {
  try {
    const answer = await apiRequest("/api/auth/registration");
    return typeof answer?.open === "boolean" ? answer.open : null;
  } catch {
    return null;
  }
}
