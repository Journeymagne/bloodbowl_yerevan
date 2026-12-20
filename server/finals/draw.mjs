/** All scoring takes place before filtering out the finalists. A missing
 * opponent in computeSeasonStandings would otherwise look like a bye. */
import { computeSeasonStandings, previousOpponentMap } from "../season/scoring.mjs";
import { pairRound } from "../season/pairing.mjs";
import { publicSeasonPairing, storedGameResultComplete } from "../api/serializers.mjs";
import { seasonTable } from "../../src/data/season-table.mjs";
import { standingsOrder } from "../../src/domain/league-rules.mjs";

import { bracketStages } from "../../src/domain/finals-format.mjs";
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
    else drops.set(loser, p.finals_slot[0] + "F");
  }
  return { winners, drops };
}

function playoff(number, entries, winners, size) {
  const stage = bracketStages(size)[number - 1];
  const team = from => typeof from === "number" ? entries[from - 1].id : winners.get(from);
  return stage ? stage.slots.map(slot => {
    const [home, away] = stage.sources[slot].map(team);
    return { slot, home, away };
  }) : [];
}

export function standings(entries, matches, bronzeId, size = 8) {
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
  const qualified = records.filter((row) => !row.withdrawn && (row.seed > size || drops.has(row.entryId)));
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

export function drawRound(number, entries, matches, size = 8) {
  const { swiss, winners } = standings(entries, matches, null, size);
  const upper = playoff(number, entries, winners, size);
  const { opponents } = previousOpponentMap(entries, matches);
  const { pairs, rematches, bye } = swissPairs(swiss, opponents);
  const fixtures = [...upper, ...pairs.map(([a, b]) => ({ home: a.id, away: b.id }))];
  if (bye) fixtures.push({ home: bye.id, away: null });
  return { fixtures, rematches };
}
