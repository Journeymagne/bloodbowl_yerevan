/**
 * The one connection pool, and how its URL is worked out.
 *
 * Moved out of server.mjs by step 4.9: a route module in its own file needs a
 * pool to query, and importing one from server.mjs would mean importing the
 * whole server — including the `await`s at its bottom that start listening.
 *
 * The docker-hostname rewrite is not cleverness for its own sake. The env file
 * is shared with docker compose, which addresses the database as `postgres`;
 * a process running on the host has to reach the same database through the
 * published port on localhost.
 */
import { Pool } from "pg";
// Importing this is what guarantees the env file is loaded first; see its note.
import "../config/env.mjs";

function resolveDatabaseUrl() {
  const value = process.env.DATABASE_URL || "postgres://gata_admin:change-me-admin-password@localhost:5432/gata_league";
  if (process.env.RUNNING_IN_DOCKER === "true") {
    return value;
  }

  try {
    const url = new URL(value);
    if (url.hostname === "postgres") {
      url.hostname = "localhost";
      url.port = process.env.POSTGRES_PORT || "5432";
      return url.toString();
    }
  } catch {
    return value;
  }

  return value;
}

export const databaseUrl = resolveDatabaseUrl();
export const pool = new Pool({ connectionString: databaseUrl });

// A connection that sits idle in the pool and loses its database — a restart, a failover, a backend ended by
// hand — is reported here, as an `error` event of the pool, since no query is waiting to be told. An emitter
// throws an error event nobody listens to, and that throw has no caller: it ended the process. The pool has
// already dropped the connection by the time it says so, and the next query opens a new one, so the log line
// is all there is to do.
pool.on("error", (error) => {
  console.error(`[db] an idle database connection failed (${error?.code ?? "no code"}): ${error?.message ?? error}`);
});

// A connection that is lent out — a transaction holds one from BEGIN to COMMIT — is not the pool's to listen
// to: the pool takes its own listener off for as long as the loan lasts. Losing the database then is an
// `error` event of that connection, and the same rule holds: unheard, it ends the process. So every connection
// gets a listener of its own the moment it is made. The query in flight, or the next one, fails with the loss
// and is answered as any failed query is, and the pool drops such a connection when it is given back; the
// line in the log is what says why. A loss is told twice (the database's last word, then the closed socket)
// and is logged once; an idle connection's loss is left to the listener above.
const lent = new WeakSet();
pool.on("acquire", (client) => lent.add(client));
pool.on("release", (_error, client) => lent.delete(client));
pool.on("connect", (client) => {
  client.on("error", (error) => {
    if (!lent.delete(client)) return;
    console.error(`[db] a database connection in use failed (${error?.code ?? "no code"}): ${error?.message ?? error}`);
  });
});

/** Host and database only — a connection string carries a password. */
export function safeDatabaseLabel(value = "") {
  try {
    const url = new URL(value);
    return `${url.hostname}:${url.port || 5432}/${url.pathname.replace(/^\//, "")}`;
  } catch {
    return "configured database";
  }
}
