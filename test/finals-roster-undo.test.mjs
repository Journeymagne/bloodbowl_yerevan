import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { changeFinals } from '../server/finals/competition.mjs';
import { loadTeamReference } from '../server/domain/roster.mjs';
import { accessPreparation } from '../server/season/preparation.mjs';
import { rollInPostMatch } from '../server/season/post-match.mjs';
import { G, SIDES, act, coaches, homeScores, id, startedFriendly, teams, toPlayersStep, toReady } from './helpers/match-db.mjs';
import { scratchSkip, withScratchDatabase, withServerPool } from './helpers/scratch-db.mjs';

const db = { skip: scratchSkip };
const rosters = async client => (await client.query('SELECT id,roster,revision FROM saved_teams ORDER BY id')).rows;
const editOutside = client => client.query(`INSERT INTO match_events(saved_team_id,player_id,counter,delta)
  VALUES ($1,'home-2','completions',1)`, [teams.home]);

async function addRound(client, n, game) {
  await client.query("UPDATE finals_rounds SET status='completed'");
  await client.query('UPDATE finals SET current_round=$1', [n]);
  const state = SIDES.map((_, i) => ({ id: id(51 + i), lot: i + 1 }));
  await client.query("INSERT INTO finals_rounds(id,finals_id,round_number,status,entry_state) VALUES ($1,$2,$3,'started',$4)",
    [id(60 + n), id(53), n, JSON.stringify(state)]);
  await client.query(`INSERT INTO season_pairings(id,match_kind,finals_round_id,table_number,home_entry_id,away_entry_id)
    VALUES ($1,'finals',$2,1,$3,$4)`, [game, id(60 + n), id(51), id(52)]);
}

async function withFinals(run) {
  return withScratchDatabase(async ({ client, url }) => withServerPool(url, async () => {
    await startedFriendly(client);
    await client.query('DELETE FROM season_pairings WHERE id=$1', [G]);
    await client.query(`UPDATE saved_teams SET roster=jsonb_set(jsonb_set(roster,'{players,0,purchaseRefund}','50'),
      '{players,1,spp}','{"bonus":30}') || '{"startingRerolls":1}' WHERE id=$1`, [teams.home]);
    await client.query('INSERT INTO seasons(id) VALUES ($1)', [id(50)]);
    for (const [i, name] of SIDES.entries()) {
      await client.query('INSERT INTO season_entries(id,season_id,user_id,saved_team_id) VALUES ($1,$2,$3,$4)',
        [id(51 + i), id(50), coaches[name].id, teams[name]]);
    }
    await client.query("INSERT INTO finals(id,season_id,name,status,swiss_rounds) VALUES ($1,$2,'Finals','running',3)",
      [id(53), id(50)]);
    for (const [i, name] of SIDES.entries()) {
      await client.query('INSERT INTO finals_entries(finals_id,entry_id,seed,lot,snapshot) VALUES ($1,$2,$3,$3,$4)',
        [id(53), id(51 + i), i + 1, { team_name: name, saved_team_id: teams[name] }]);
    }
    await addRound(client, 1, G);
    await run(client, await rosters(client));
  }));
}

async function kickoff(game = G, spend = true) {
  let state = (await accessPreparation(game, coaches.home)).preparation;
  for (const side of SIDES) {
    const basket = side === 'home' && spend ? [{ type: 'basket', id: 'bribe', quantity: 1 }] : [];
    for (const action of [{ type: 'fans', value: 2 }, { type: 'weather', season: 'Autumn', home: 3, away: 4 },
      { type: 'lock-roster' }, ...basket, { type: 'lock-basket' }, { type: 'confirm' }]) {
      state = (await accessPreparation(game, coaches[side], { side, revision: state.revision, action })).preparation;
    }
  }
  await accessPreparation(game, coaches.home, { revision: state.revision }, true);
}

const change = (action, revision, body = {}) =>
  changeFinals(id(53), action, { revision, reason: "Replay", ...body }, coaches.home);
const restore = (revision = 1) => change('rollback', revision);
const force = () => change('force', 1, { pairingId: G, mode: 'technical', winner: 'away', technicalReason: 'other' });

test('undoing kickoff refunds the spend, unseals purchases, preserves outside edits and keeps the receipts', db, () =>
  withFinals(async (client, before) => {
    await kickoff();
    const [home] = await rosters(client);
    assert.equal(home.roster.treasury, 50);
    assert.equal(home.roster.players[0].purchaseRefund, undefined);
    await editOutside(client);
    await restore();
    before[0].roster.players[2].spp = { completions: 1 };
    assert.deepEqual(await rosters(client), before.map(team => ({ ...team, revision: 3 })));
    assert.equal((await client.query('SELECT * FROM match_events WHERE settled_at IS NULL')).rowCount, 0);
    assert.equal((await client.query('SELECT * FROM match_treasury_spends')).rowCount, 2);
    const history = (await client.query(`SELECT kind,delta::int,balance_after::int FROM team_ledger
      WHERE pairing_id=$1 AND saved_team_id=$2 ORDER BY created_at`, [G, teams.home])).rows;
    assert.deepEqual(history, [{ kind: 'match_spend', delta: -100, balance_after: 50 },
      { kind: 'admin', delta: 100, balance_after: 150 }]);
  }));

test('undoing a finished Finals match restores the fallen and dice, retaining independent edits and the audit trail', db, () =>
  withFinals(async (client, before) => {
    await loadTeamReference(fileURLToPath(new URL('..', import.meta.url)));
    await kickoff();
    await editOutside(client);
    let state = await toPlayersStep();
    await client.query("UPDATE match_post_games SET state=jsonb_set(state,'{home,gamesPlayed}','3')");
    state = await act('home', state, { type: 'statistics', statistics: homeScores('home', state.home),
      injuries: { 'home-2': { code: 'dead' } }, mvps: ['home-6'] });
    const roll = await rollInPostMatch(G, coaches.home, { purpose: 'random_skill', category: 'General' }, { playerId: 'home-1' });
    state = await act('home', state, { type: 'advance', playerId: 'home-1', advancementType: 'random',
      grant: { skill: roll.result.dice[0].skill }, roll: { id: roll.id, via: 'site' } });
    state = await act('away', state, { type: 'statistics', statistics: state.away.statistics, mvps: ['away-6'] });
    for (const type of ['lock-players', 'lock-roster', 'finance', 'next', 'confirm']) {
      for (const name of SIDES) state = await act(name, state, { type, deposit: 0, mistake: { roll: 6 }, captain: name + '-0' });
    }
    await act('home', state, null, true);
    const usedAt = async () => (await client.query('SELECT used_at FROM dice_rolls WHERE id=$1', [roll.id])).rows[0].used_at;
    assert.ok(await usedAt());
    assert.equal((await client.query('SELECT * FROM team_fallen_players WHERE pairing_id=$1', [G])).rowCount, 1);
    await restore();
    before[0].roster.players[2].spp = { completions: 1 };
    assert.deepEqual(await rosters(client), before.map(team => ({ ...team, revision: 4 })));
    assert.equal(await usedAt(), null);
    assert.equal((await client.query('SELECT * FROM team_fallen_players WHERE pairing_id=$1', [G])).rowCount, 0);
    assert.equal((await client.query('SELECT * FROM match_post_applications')).rowCount, 2);
    assert.deepEqual((await client.query('SELECT sum(delta)::int AS net FROM team_ledger GROUP BY saved_team_id')).rows,
      [{ net: 0 }, { net: 0 }]);
  }));

test('a later revision or an unversioned edit blocks the whole rollback', db, () =>
  withFinals(async client => {
    await kickoff();
    await act('home', await toReady(await toPlayersStep(), homeScores), null, true);
    await client.query('UPDATE saved_teams SET revision=revision+1 WHERE id=$1', [teams.away]);
    const after = await rosters(client);
    await assert.rejects(restore(), { code: 'FINALS_TEAM_CHANGED', status: 409 });
    assert.deepEqual(await rosters(client), after);
    await client.query("UPDATE saved_teams SET revision=revision-1,roster=roster || '{\"treasury\":999}' WHERE id=$1", [teams.away]);
    const repaired = await rosters(client);
    await assert.rejects(restore(), { code: 'FINALS_TEAM_CHANGED', status: 409 });
    assert.deepEqual(await rosters(client), repaired);
    assert.equal((await client.query("SELECT * FROM team_ledger WHERE kind='admin'")).rowCount, 0);
  }));

test('a pre-checkpoint Finals finish is reversible from its kickoff and post-match receipts', db, () =>
  withFinals(async (client, before) => {
    await kickoff();
    await act('home', await toReady(await toPlayersStep(), homeScores), null, true);
    await client.query('DELETE FROM finals_roster_checkpoints');
    await restore();
    assert.deepEqual(await rosters(client), before.map(team => ({ ...team, revision: 4 })));
  }));

test('missing evidence for a historical spend cannot silently leave a team charged', db, () =>
  withFinals(async client => {
    await kickoff();
    await client.query('DELETE FROM finals_roster_checkpoints');
    await client.query("DELETE FROM match_roster_snapshots WHERE side='away'");
    const after = await rosters(client);
    await assert.rejects(restore(), { code: 'FINALS_ROLLBACK_UNSAFE', status: 409 });
    assert.deepEqual(await rosters(client), after);
  }));

test('consecutive rollbacks cross a manual result and keep team revisions increasing', db, () =>
  withFinals(async (client, before) => {
    await kickoff();
    await act('home', await toReady(await toPlayersStep(), homeScores), null, true);
    const finished = await rosters(client);
    await addRound(client, 2, id(42));
    await client.query(`INSERT INTO finals_roster_checkpoints
      SELECT $1,id,roster,revision,roster,revision,'{"manual":true}' FROM saved_teams`, [id(42)]);
    await addRound(client, 3, id(43));
    await kickoff(id(43), false);
    await restore();
    await change('discard', 2);
    await restore(3);
    await change('discard', 4);
    assert.deepEqual(await rosters(client), finished.map(team => ({ ...team, revision: 5 })));
    await restore(5);
    assert.deepEqual(await rosters(client), before.map(team => ({ ...team, revision: 6 })));
  }));

test('forcing a live match keeps the spend until rollback and carries outside edits exactly once', db, () =>
  withFinals(async (client, before) => {
    await kickoff();
    await editOutside(client);
    await force();
    const [forced] = await rosters(client);
    assert.equal(forced.revision, 3, 'a stale roster save after adjudication must see a new revision');
    assert.equal(forced.roster.treasury, 50);
    assert.equal(forced.roster.players[2].spp.completions, 1);
    await restore(2);
    before[0].roster.players[2].spp = { completions: 1 };
    assert.deepEqual(await rosters(client), before.map(team => ({ ...team, revision: team.id === teams.home ? 4 : 3 })));
  }));

test('another live match of the same team protects both its revision and pending edits', db, () =>
  withFinals(async client => {
    await kickoff();
    await editOutside(client);
    const after = await rosters(client);
    const friendly = id(44);
    await client.query(`INSERT INTO season_pairings (id,match_kind,table_number,friendly_home_user_id,friendly_away_user_id,
      friendly_home_team_id,friendly_away_team_id,preparation_status)
      VALUES ($1,'friendly',1,$2,$3,$4,$5,'in_progress')`,
      [friendly, coaches.home.id, coaches.away.id, teams.home, teams.away]);
    await client.query(`INSERT INTO match_roster_snapshots(pairing_id,side,saved_team_id,snapshot)
      SELECT $1,side,saved_team_id,snapshot FROM match_roster_snapshots WHERE pairing_id=$2`, [friendly, G]);
    await assert.rejects(restore(), { code: 'TEAM_IN_MATCH', status: 409 });
    await assert.rejects(force(), { code: 'TEAM_IN_MATCH' });
    assert.deepEqual(await rosters(client), after);
    assert.equal((await client.query('SELECT * FROM match_events WHERE settled_at IS NULL')).rowCount, 1);
  }));

test('a repair between kickoff and match settlement survives a refused rollback', db, () =>
  withFinals(async client => {
    await kickoff();
    await client.query("UPDATE saved_teams SET roster=roster || '{\"treasury\":112}' WHERE id=$1", [teams.away]);
    await act('home', await toReady(await toPlayersStep(), homeScores), null, true);
    const after = await rosters(client);
    await assert.rejects(restore(), { code: 'FINALS_TEAM_CHANGED', status: 409 });
    assert.deepEqual(await rosters(client), after);
  }));
