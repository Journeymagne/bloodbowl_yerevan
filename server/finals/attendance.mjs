import { randomInt } from "node:crypto";
import { publicSeasonEntry } from "../api/serializers.mjs";
import { httpError } from "../http/errors.mjs";
import { assertNoPairingHistory } from "../season/history.mjs";
import { previousOpponentMap } from "../season/scoring.mjs";
import { loadSeasonEntryRows } from "../season/store.mjs";

export function auditTeam(entry, entries) {
  return entries.some(e => e.id !== entry.id && e.team_name === entry.team_name)
    ? `${entry.team_name} · ${entry.user_login}` : entry.team_name;
}

export async function insertEntrant(client, f, e) {
  const snapshot = {
    user_id: e.user_id,
    user_login: e.user_login,
    saved_team_id: e.saved_team_id,
    team_name: e.team_name,
    base_team_slug: e.base_team_slug,
    team_has_logo: e.team_has_logo,
    team_updated_at: e.team_updated_at,
    season_id: f.season_id,
  };
  await client.query(
    `INSERT INTO finals_entries(finals_id,entry_id,seed,lot,snapshot)
     VALUES ($1,$2,$3,$4,$5)`,
    [f.id, e.id, e.seed, e.lot, snapshot],
  );
}

async function available(client, f, entries) {
  const registered = new Set(entries.map((e) => e.id));
  const season = await loadSeasonEntryRows(f.season_id, client);
  return season.filter((e) => !e.withdrawn_at && !registered.has(e.id));
}

export async function lateCandidates(client, f, entries) {
  const candidates = await available(client, f, entries);
  return candidates.map((e) => publicSeasonEntry(e, { includeContacts: false }));
}

export async function late(client, f, { entries }, { entryId }) {
  const entry = (await available(client, f, entries)).find((e) => e.id === entryId);
  if (!entry) throw httpError(400, "FINALS_INVALID");
  const seed = Math.max(...entries.map((e) => e.seed)) + 1;

  // Insert at a random position without reordering prior ties. As in rollback,
  // stage the affected lots as negatives to avoid transient unique conflicts.
  const lot = randomInt(1, entries.length + 2);
  await client.query("UPDATE finals_entries SET lot=-lot WHERE finals_id=$1 AND lot>=$2", [f.id, lot]);
  await client.query("UPDATE finals_entries SET lot=1-lot WHERE finals_id=$1 AND lot<0", [f.id]);
  await insertEntrant(client, f, { ...entry, seed, lot });
  return { team: auditTeam(entry, entries) };
}

export async function restore(client, f, { entries }, { entryId }) {
  const entry = entries.find((e) => e.id === entryId && e.withdrawn_at);
  if (!entry) throw httpError(400, "FINALS_INVALID");
  // The draw derives semifinal berths and Swiss eligibility from recorded results.
  await client.query("UPDATE finals_entries SET withdrawn_at=NULL WHERE finals_id=$1 AND entry_id=$2", [f.id, entryId]);
  return { team: auditTeam(entry, entries) };
}

export async function swap(client, f, { entries, rounds, matches }, { entryId, otherEntryId }) {
  const draft = rounds.at(-1);
  if (draft?.status !== "draft" || draft.round_number !== f.current_round + 1) throw httpError(409, "FINALS_LOCKED");
  const pairs = matches.filter((p) => p.finals_round_id === draft.id);
  const table = (id) => pairs.find((p) => p.home_entry_id === id || p.away_entry_id === id);
  const first = table(entryId);
  const second = table(otherEntryId);
  const team = entries.find((e) => e.id === entryId && !e.withdrawn_at);
  const other = entries.find((e) => e.id === otherEntryId && !e.withdrawn_at);
  if (!team || !other || !first || !second || first === second) throw httpError(400, "FINALS_SWAP");
  const swiss = !first.finals_slot && !second.finals_slot;
  const quarters = draft.round_number === 1 && [first, second].every((p) => /^Q[1-4]$/.test(p.finals_slot));
  if (!swiss && !quarters) throw httpError(400, "FINALS_SWAP");

  for (const p of [first, second]) {
    await assertNoPairingHistory(p, client);
    if (p.home_points != null || p.away_points != null || p.shootout) throw httpError(409, "MATCH_HISTORY_PROTECTED");
  }
  const swapped = (id) => (id === entryId ? otherEntryId : id === otherEntryId ? entryId : id);
  for (const p of [first, second]) {
    await client.query(
      "UPDATE season_pairings SET home_entry_id=$2,away_entry_id=$3,updated_at=now() WHERE id=$1",
      [p.id, swapped(p.home_entry_id), swapped(p.away_entry_id)],
    );
  }
  const { opponents } = previousOpponentMap(entries, matches);
  const rematches = pairs.filter(
    (p) => !p.finals_slot && opponents.get(swapped(p.home_entry_id))?.has(swapped(p.away_entry_id)),
  ).length;
  await client.query("UPDATE finals_rounds SET rematches=$2 WHERE id=$1", [draft.id, rematches]);
  return { team: auditTeam(team, entries), otherTeam: auditTeam(other, entries),
    table: first.table_number, otherTable: second.table_number };
}
