/** All scoring takes place before filtering out the finalists. A missing
 * opponent in computeSeasonStandings would otherwise look like a bye. */
import { computeSeasonStandings, previousOpponentMap } from "../season/scoring.mjs";
import { pairRound } from "../season/pairing.mjs";
import { publicSeasonPairing, storedGameResultComplete } from "../api/serializers.mjs";
import { seasonTable } from "../../src/data/season-table.mjs";
import { standingsOrder } from "../../src/domain/league-rules.mjs";

const quarterFinals = [
  [1, 8],
  [4, 5],
  [2, 7],
  [3, 6],
];
const sameRecord = (a, b) => standingsOrder.every((key) => a[key] === b[key]);
const ranked = (rows, start = 1) => rows.map((row, i) => ({ ...row, rank: start + i }));

export function bracketResults(matches) {
  const winners = new Map();
  const drops = new Map();
  for (const p of matches) {
    if (!p.finals_slot || !storedGameResultComplete(p)) continue;
    const homeWins = p.home_touchdowns > p.away_touchdowns;
    const winner = homeWins ? p.home_entry_id : p.away_entry_id;
    const loser = homeWins ? p.away_entry_id : p.home_entry_id;
    winners.set(p.finals_slot, winner);
    if (p.finals_slot === "F") winners.set("silver", loser);
    else drops.set(loser, p.finals_slot.startsWith("Q") ? "QF" : "SF");
  }
  return { winners, drops };
}

function playoff(number, entries, winners) {
  if (number === 1)
    return quarterFinals.map(([a, b], i) => ({
      slot: "Q" + (i + 1),
      home: entries[a - 1].id,
      away: entries[b - 1].id,
    }));
  if (number === 2)
    return [
      { slot: "S1", home: winners.get("Q1"), away: winners.get("Q2") },
      { slot: "S2", home: winners.get("Q3"), away: winners.get("Q4") },
    ];
  return number === 3 ? [{ slot: "F", home: winners.get("S1"), away: winners.get("S2") }] : [];
}

export function standings(entries, matches, bronzeId) {
  const { winners, drops } = bracketResults(matches);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const table = computeSeasonStandings(entries, matches, { includeContacts: false });
  // Preserve the league's numeric criteria, never use the coach's login or seed as a tiebreak.
  const compare = (a, b) => {
    for (const key of standingsOrder) if (a[key] !== b[key]) return b[key] - a[key];
    return byId.get(a.entryId).lot - byId.get(b.entryId).lot;
  };
  const records = seasonTable({
    standings: ranked(table.sort(compare)),
    rounds: [{ status: "started", pairings: matches.map(publicSeasonPairing) }],
  }).map((row) => ({
    ...row,
    seed: byId.get(row.entryId).seed,
    droppedFrom: drops.get(row.entryId) ?? null,
    byes: table[row.rank - 1].byes,
  }));
  const qualified = records.filter((row) => !row.withdrawn && (row.seed > 8 || drops.has(row.entryId)));
  const ties = qualified.filter((row) => sameRecord(row, qualified[0])).map((row) => row.entryId);
  if (bronzeId && ties.includes(bronzeId)) qualified.unshift(...qualified.splice(ties.indexOf(bronzeId), 1));
  const podium = winners.has("F")
    ? ["F", "silver"].map((slot) => records.find((row) => row.entryId === winners.get(slot)))
    : [];
  const swiss = ranked(qualified);
  return {
    swiss,
    winners,
    ranking: ranked(bronzeId ? [...podium, ...swiss] : podium),
    bronzeTies: ties.length > 1 && !bronzeId ? ties : [],
  };
}

// Rotate byes even after everyone has had one. Prefer the lowest placed eligible
// team, unless another choice at the same bye count avoids a repeat.
function swissPairs(swiss, opponents) {
  const queue = swiss.map(({ entryId, byes }) => ({ id: entryId, byes }));
  if (queue.length % 2 === 0) return pairRound(queue, opponents);
  const minimum = Math.min(...queue.map(entry => entry.byes));
  const candidates = queue.filter(entry => entry.byes === minimum).reverse();
  let best;
  for (const bye of candidates) {
    // Keep a full search for the usual draw and bound the combined fallback work.
    const options = best ? { budget: Math.ceil(50_000 / candidates.length) } : {};
    const draw = pairRound(queue.filter(entry => entry !== bye), opponents, options);
    if (!best || draw.rematches < best.rematches) best = { ...draw, bye };
    if (!best.rematches) break;
  }
  return best;
}

export function drawRound(number, entries, matches) {
  const { swiss, winners } = standings(entries, matches);
  const upper = playoff(number, entries, winners);
  const { opponents } = previousOpponentMap(entries, matches);
  const { pairs, rematches, bye } = swissPairs(swiss, opponents);
  const fixtures = [...upper, ...pairs.map(([a, b]) => ({ home: a.id, away: b.id }))];
  if (bye) fixtures.push({ home: bye.id, away: null });
  return { fixtures, rematches };
}
