import { httpError } from "../http/errors.mjs";
import { assertNoPairingHistory } from "../season/history.mjs";
import { previousOpponentMap } from "../season/scoring.mjs";
import { auditTeam } from "./attendance.mjs";

const invalid = () => httpError(400, "FINALS_INVALID");
const solo = (mode) => mode === "bye" || mode === "proxy";

async function protectTable(client, p) {
  await assertNoPairingHistory(p, client);
  if (p.home_points != null || p.away_points != null || p.shootout)
    throw httpError(409, "MATCH_HISTORY_PROTECTED");
}

// The draw is locked by changeFinals. Keep unrelated tables and all real
// participants in place, even when an existing match is split into two.
export async function setOpponent(client, { entries, rounds, matches }, body) {
  const { entryId, pairingId, mode, otherPairingId, otherMode = "bye" } = body;
  const draft = rounds.at(-1);
  if (draft?.status !== "draft") throw httpError(409, "FINALS_LOCKED");
  const tables = matches.filter(p => p.finals_round_id === draft.id);
  const find = id => tables.find(p => p.id === id && !p.finals_slot);
  const first = find(pairingId);
  if (!first || !entryId || ![first.home_entry_id, first.away_entry_id].includes(entryId)) throw invalid();
  const split = Boolean(first.away_entry_id);
  const merge = mode === "pair";
  const second = merge && find(otherPairingId);
  if (merge) {
    if (split || !second || second === first || second.away_entry_id || body.otherMode != null) throw invalid();
  } else {
    if (!solo(mode) || !solo(otherMode) || otherPairingId != null) throw invalid();
    if (!split && (body.otherMode != null || first.finals_proxy === (mode === "proxy"))) throw invalid();
  }
  const otherId = merge ? second.home_entry_id :
    first.home_entry_id === entryId ? first.away_entry_id : first.home_entry_id;
  const name = id => {
    const entry = entries.find(e => e.id === id && !e.withdrawn_at);
    if (!entry) throw invalid();
    return auditTeam(entry, entries);
  };
  const details = { team: name(entryId), table: first.table_number, mode };
  if (otherId) details.otherTeam = name(otherId);
  await protectTable(client, first);
  if (merge) {
    await protectTable(client, second);
    await client.query("DELETE FROM season_pairings WHERE id=$1", [second.id]);
    details.otherTable = second.table_number;
  }
  await client.query(
    `UPDATE season_pairings SET home_entry_id=$2,away_entry_id=$3,finals_proxy=$4,updated_at=now() WHERE id=$1`,
    [first.id, entryId, merge ? otherId : null, mode === "proxy"],
  );
  if (split) {
    const occupied = new Set(tables.map(p => p.table_number));
    let number = 1;
    while (occupied.has(number)) number++;
    await client.query(
      `INSERT INTO season_pairings(match_kind,finals_round_id,table_number,home_entry_id,finals_proxy)
       VALUES ('finals',$1,$2,$3,$4)`, [draft.id, number, otherId, otherMode === "proxy"],
    );
    Object.assign(details, { otherTable: number, otherMode });
  }
  const { opponents } = previousOpponentMap(entries, matches);
  const repeated = (a,b) => Number(opponents.get(a)?.has(b) ?? false);
  const delta = merge ? repeated(entryId, otherId) : -repeated(entryId, otherId);
  if (delta) await client.query("UPDATE finals_rounds SET rematches=rematches+$2 WHERE id=$1", [draft.id, delta]);
  return details;
}
