import { isDeepStrictEqual } from 'node:util';
import { writeLedgerEntries } from '../api/team-ledger.mjs';
import { httpError } from '../http/errors.mjs';
import { loadWaitingOutsideEdits, settleOutsideEdits } from '../season/match-events-store.mjs';
import { teamHasLiveMatch } from '../season/live-match.mjs';
import { sumMoney } from '../../src/domain/money.mjs';
import { applyOutsideEdits } from '../../src/domain/post-match/events.mjs';
import { siteRollReferences } from '../../src/domain/roster/dice.mjs';
import { ensureDraftPlayers } from '../../src/domain/roster/players.mjs';
import { normalizeDraft } from '../../src/domain/roster/schema.mjs';
import { sealPlayerPurchases } from '../../src/domain/roster/transfers.mjs';

const unsafe = () => httpError(409, 'FINALS_ROLLBACK_UNSAFE');
const changed = () => httpError(409, 'FINALS_TEAM_CHANGED');

// The start has just applied the spend and sealed purchases. Keep the raw team
// from before it, including fields the checklist's normalised roster omits.
export async function checkpointKickoff(client, pairingId, team) {
  await client.query(`INSERT INTO finals_roster_checkpoints
    (pairing_id,saved_team_id,before_roster,before_revision,after_roster,after_revision,extra)
    SELECT $1,t.id,$3,$4,t.roster,t.revision,jsonb_build_object('usedAt',
      (SELECT jsonb_object_agg(id,used_at) FROM dice_rolls WHERE saved_team_id=t.id AND used_at IS NOT NULL))
    FROM saved_teams t WHERE t.id=$2`, [pairingId, team.id, team.roster, team.revision]);
}

// Also used on a forced result, where the only roster write was the spend.
// Keep unrelated edits separately, even those on a player who died this game.
export async function settleFinalsEdits(client, pairingId, teamId, rolls = null, before = null) {
  const forced = !before;
  if (forced && await teamHasLiveMatch(client, teamId, pairingId)) throw httpError(409, 'TEAM_IN_MATCH');
  before ??= (await client.query('SELECT roster,revision FROM saved_teams WHERE id=$1', [teamId])).rows[0];
  const outside = await loadWaitingOutsideEdits(client, teamId);
  const applied = await settleOutsideEdits(client, teamId);
  // A normal finish advances the revision in applyPostMatchRoster. A forced
  // finish only writes to the roster when independent edits were waiting.
  if (forced && applied) await client.query('UPDATE saved_teams SET revision=revision+1 WHERE id=$1', [teamId]);
  await client.query(`UPDATE finals_roster_checkpoints c SET after_roster=t.roster,after_revision=t.revision,
      extra=c.extra || $3::jsonb || jsonb_build_object('changed', c.after_revision<>$4 OR c.after_roster<>$5::jsonb)
    FROM saved_teams t WHERE c.pairing_id=$1 AND c.saved_team_id=$2 AND t.id=c.saved_team_id`,
  [pairingId, teamId, { outside, rolls }, before.revision, before.roster]);
}

// For matches started before migration 021, reconstruct the two actual writes
// only when the immutable receipts and the checklist agree on the starting team.
function legacyCheckpoint(row) {
  const { team, budget, amount, applied, base_revision, base, reference, outside } = row;
  if (!team?.roster || !Number.isInteger(team.revision) || team.id !== row.saved_team_id) throw unsafe();
  let roster = team.roster, revision = team.revision;
  if (amount !== null) {
    if (budget?.treasuryUsed !== amount || sumMoney(roster.treasury ?? 0, -amount) !== budget.treasuryAfter) throw unsafe();
    roster = { ...roster, treasury: budget.treasuryAfter, players: sealPlayerPurchases(roster.players ?? []) };
    revision++;
  } else if (budget) throw unsafe();
  const extra = { outside };
  if (applied) {
    if (base_revision !== revision || !reference?.team) throw unsafe();
    const normal = normalizeDraft(roster);
    ensureDraftPlayers(reference, normal);
    if (!isDeepStrictEqual(base, normal)) throw unsafe();
    const held = new Set(siteRollReferences(roster).map(r => r.id));
    const kept = new Set(siteRollReferences(applied).map(r => r.id));
    // An old sale erased the roll's usage timestamp. Never invent it.
    if ([...held].some(id => !kept.has(id))) throw unsafe();
    extra.rolls = { used: [...kept].filter(id => !held.has(id)) };
    roster = applyOutsideEdits(applied, outside);
    revision++;
  }
  return { ...row, before_roster: team.roster, before_revision: team.revision,
    after_roster: roster, after_revision: revision, extra };
}

async function roundCheckpoints(client, pairingIds) {
  const { rows } = await client.query(`WITH affected AS (
      SELECT pairing_id,saved_team_id FROM finals_roster_checkpoints WHERE pairing_id=ANY($1::uuid[])
      UNION SELECT pairing_id,saved_team_id FROM match_treasury_spends WHERE pairing_id=ANY($1::uuid[])
      UNION SELECT pairing_id,saved_team_id FROM match_post_applications WHERE pairing_id=ANY($1::uuid[])
    )
    SELECT x.*,t.roster,t.revision,c.before_roster,c.before_revision,c.after_roster,c.after_revision,c.extra,
      s.snapshot->'team' AS team,s.snapshot->'budget' AS budget,m.amount,a.before_roster AS base,a.after_roster AS applied,
      g.state->a.side->'baseRevision' AS base_revision,g.state->a.side->'reference' AS reference,
      ARRAY(SELECT jsonb_build_object('playerId',player_id,'counter',counter,'delta',delta)
        FROM match_events WHERE saved_team_id=t.id AND pairing_id IS NULL AND settled_at=a.created_at) AS outside
    FROM affected x JOIN saved_teams t ON t.id=x.saved_team_id
    LEFT JOIN finals_roster_checkpoints c USING(pairing_id,saved_team_id)
    LEFT JOIN match_roster_snapshots s ON c.pairing_id IS NULL AND s.pairing_id=x.pairing_id AND s.saved_team_id=t.id
    LEFT JOIN match_treasury_spends m ON m.pairing_id=s.pairing_id AND m.side=s.side AND m.saved_team_id=t.id
    LEFT JOIN match_post_applications a ON a.pairing_id=s.pairing_id AND a.side=s.side AND a.saved_team_id=t.id
    LEFT JOIN match_post_games g ON g.pairing_id=a.pairing_id
    ORDER BY t.id FOR UPDATE OF t`, [pairingIds]);
  return rows.map(row => row.extra ? row : legacyCheckpoint(row));
}

// Used rolls go back to waiting, sold players get their original timestamps.
// No dice are rerolled or erased. Timestamps use PostgreSQL's full precision.
async function restoreDice(client, { pairing_id, saved_team_id, extra }) {
  const { used = [], freed = [] } = extra.rolls ?? {};
  if (used.length) {
    const reset = await client.query(`UPDATE dice_rolls d SET used_at=NULL FROM match_post_applications a
      WHERE a.pairing_id=$1 AND a.saved_team_id=$2 AND d.saved_team_id=a.saved_team_id
        AND d.id=ANY($3::uuid[]) AND d.used_at=a.created_at`, [pairing_id, saved_team_id, used]);
    if (reset.rowCount !== used.length) throw unsafe();
  }
  for (const id of freed) {
    if (!extra.usedAt?.[id]) throw unsafe();
    const reset = await client.query(`UPDATE dice_rolls SET used_at=$3
      WHERE saved_team_id=$1 AND id=$2 AND used_at IS NULL`, [saved_team_id, id, extra.usedAt[id]]);
    if (!reset.rowCount) throw unsafe();
  }
}

async function restoreTeam(client, checkpoint, actorId) {
  const { pairing_id: pairingId, saved_team_id: teamId, before_roster, after_roster, extra } = checkpoint;
  const roster = applyOutsideEdits(before_roster, extra.outside ?? []);
  await restoreDice(client, checkpoint);
  await client.query('DELETE FROM team_fallen_players WHERE pairing_id=$1 AND saved_team_id=$2 AND from_match', [pairingId, teamId]);
  await client.query('UPDATE saved_teams SET roster=$2,revision=revision+1,updated_at=now() WHERE id=$1', [teamId, roster]);
  await settleOutsideEdits(client, teamId);
  // A rollback itself bumps the revision. Recognise this exact prior state on
  // the next rollback, preserving both the original receipt and intervening edits.
  await client.query(`UPDATE finals_roster_checkpoints c SET extra=c.extra || jsonb_build_object('expectedRevision',t.revision)
    FROM saved_teams t, match_pairing_context p, match_pairing_context current_game
    WHERE t.id=$1 AND c.saved_team_id=t.id AND p.id=c.pairing_id AND current_game.id=$2
      AND p.finals_id=current_game.finals_id AND p.round_number<current_game.round_number
      AND COALESCE((c.extra->>'expectedRevision')::integer,c.after_revision)=$3 AND c.after_roster=t.roster`,
  [teamId, pairingId, checkpoint.before_revision]);
  const opening = Number(after_roster.treasury ?? 0);
  await writeLedgerEntries(client, { teamId, opening, pairingId, actorId,
    entries: [{ kind: 'admin', delta: sumMoney(before_roster.treasury ?? 0, -opening) }] });
}

// The caller holds the tournament and all round pairings in one transaction.
// Lock teams in the same order as a match, and validate every team before writing.
export async function restoreRoundRosters(client, matches, actorId) {
  const rows = await roundCheckpoints(client, matches.map(p => p.id));
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.saved_team_id)) throw unsafe();
    seen.add(row.saved_team_id);
    if (!row.extra.manual && await teamHasLiveMatch(client, row.saved_team_id, row.pairing_id))
      throw httpError(409, 'TEAM_IN_MATCH');
    const expected = row.extra.expectedRevision ?? row.after_revision;
    if (row.extra.changed || row.revision !== expected || !isDeepStrictEqual(row.roster, row.after_roster)) throw changed();
  }
  for (const row of rows) if (!row.extra.manual) await restoreTeam(client, row, actorId);
}
