import test from 'node:test';
import assert from 'node:assert/strict';
import { accessPostMatch } from '../server/season/post-match.mjs';
import { savePostMatch } from '../src/data/post-match-client.mjs';
import { scoreShootout } from '../src/domain/post-match/shootout.mjs';
import { G, SIDES, act, coaches, id, startedFriendly, teams, toReady, totals } from './helpers/match-db.mjs';
import { scratchSkip, withScratchDatabase, withServerPool } from './helpers/scratch-db.mjs';

async function finalsMatch(client) {
  await startedFriendly(client);
  await client.query('INSERT INTO seasons(id) VALUES ($1)', [id(50)]);
  for (const [i, name] of SIDES.entries()) {
    await client.query('INSERT INTO season_entries(id,season_id,user_id,saved_team_id) VALUES ($1,$2,$3,$4)',
      [id(51 + i), id(50), coaches[name].id, teams[name]]);
  }
  await client.query("INSERT INTO finals(id,season_id,name,status,swiss_rounds,current_round) VALUES ($1,$2,'Finals','running',3,1)", [id(53), id(50)]);
  await client.query("INSERT INTO finals_rounds(id,finals_id,round_number,status) VALUES ($1,$2,1,'started')", [id(54), id(53)]);
  await client.query(`UPDATE season_pairings SET match_kind='finals', finals_round_id=$2,home_entry_id=$3,away_entry_id=$4,
    friendly_home_user_id=NULL,friendly_away_user_id=NULL,friendly_home_team_id=NULL,friendly_away_team_id=NULL WHERE id=$1`,
  [G, id(54), id(51), id(52)]);
}

const table = (attempt, roll) => ({ type: 'shootout', via: 'table', attempt, roll });
const read = async name => (await accessPostMatch(G, coaches[name])).postMatch;

test('Finals rolls survive retries and simultaneous submissions, then settle once without player TD', { skip: scratchSkip }, async () => {
  await withScratchDatabase(async ({ client, url }) => {
    await finalsMatch(client);
    await withServerPool(url, async () => {
      const state = await act('away', await read('away'), { type: 'result', home: { touchdowns: 0 }, away: { touchdowns: 0 } });
      assert.equal(state.kind, 'finals');
      await assert.rejects(accessPostMatch(G, coaches.away, { side: 'home', revision: state.revision, action: table(1, 5) }), { code: 'FIXTURE_NOT_YOURS' });
      const site = { type: 'shootout', via: 'site', attempt: 1 };
      const pending = await act('home', state, site);
      const face = pending.shootout.pending.home;
      assert.ok(Number.isInteger(face) && face > 0 && face <= 6);
      assert.equal((await read('away')).shootout.pending.home, true);
      await assert.rejects(act('home', state, site), { code: 'POST_REVISION' });
      await assert.rejects(act('home', pending, site), { code: 'POST_ACTION' });
      await assert.rejects(act('away', pending, { type: 'agree-result' }), { code: 'POST_ACTION' });
      assert.equal((await read('home')).shootout.pending.home, face);
      let current = await act('away', pending, table(1, face));
      const rolls = [{ home: face, away: face }];
      for (let i = 2; i <= 5; i++) {
        const pair = { home: i, away: 1 };
        rolls.push(pair);
        await Promise.all(SIDES.map(name => savePostMatch((_path, options) =>
          accessPostMatch(G, coaches[name], options ? JSON.parse(options.body) : null),
        { postMatch: current }, name, table(i, pair[name]))));
        current = await read('home');
        assert.deepEqual(current.shootout, scoreShootout(rolls));
      }
      for (const name of SIDES) current = await act(name, current, { type: 'fans', roll: 4 });
      const ready = await toReady(current, (_name, side) => side.statistics);
      const done = await act('home', ready, null, true);
      assert.equal(done.status, 'completed');
      assert.equal(done.home.settlement.income.touchdownsIncome, 10);
      const pair = (await client.query('SELECT * FROM season_pairings WHERE id=$1', [G])).rows[0];
      assert.deepEqual(pair.shootout, scoreShootout(rolls));
      assert.deepEqual([pair.result_status, pair.home_touchdowns, pair.away_touchdowns, pair.home_points, pair.away_points], ['confirmed', 1, 0, 4, 0]);
      assert.ok((await totals(client, teams.home)).every(row => row.counter !== 'touchdowns'));
      await client.query("UPDATE finals_rounds SET status='completed'");
      assert.deepEqual((await read('away')).shootout, pair.shootout);
      assert.equal((await act('away', ready, null, true)).revision, done.revision);
    });
  });
});

test('An official league result cannot reopen as a live post-match once Finals have locked its season', { skip: scratchSkip }, async () => {
  await withScratchDatabase(async ({ client, url }) => {
    await startedFriendly(client);
    await client.query('INSERT INTO seasons(id) VALUES ($1)', [id(50)]);
    for (const [i, name] of SIDES.entries()) {
      await client.query('INSERT INTO season_entries(id,season_id,user_id,saved_team_id) VALUES ($1,$2,$3,$4)',
        [id(51 + i), id(50), coaches[name].id, teams[name]]);
    }
    await client.query("INSERT INTO season_rounds(id,season_id,round_number,status) VALUES ($1,$2,1,'started')", [id(54), id(50)]);
    await client.query(`UPDATE season_pairings SET match_kind='league',round_id=$2,home_entry_id=$3,away_entry_id=$4,
      friendly_home_user_id=NULL,friendly_away_user_id=NULL,friendly_home_team_id=NULL,friendly_away_team_id=NULL,
      result_status='confirmed',home_touchdowns=2,away_touchdowns=0,home_casualties=0,away_casualties=0,
      home_points=4,away_points=0 WHERE id=$1`, [G,id(54),id(51),id(52)]);
    await client.query("INSERT INTO finals(id,season_id,name,swiss_rounds) VALUES ($1,$2,'Finals',3)", [id(53), id(50)]);
    await withServerPool(url, async () => {
      await assert.rejects(read('home'), { code: 'FINALS_SEASON_LOCKED' });
      assert.equal((await client.query("SELECT 1 FROM match_post_games WHERE pairing_id=$1", [G])).rowCount, 0);
      await client.query("DELETE FROM finals WHERE id=$1", [id(53)]);
      assert.equal((await read('home')).result.official, true);
    });
  });
});

test('a draft, closed or externally settled Finals pairing cannot open a new post-match', { skip: scratchSkip }, async () => {
  await withScratchDatabase(async ({ client, url }) => {
    await finalsMatch(client);
    await withServerPool(url, async () => {
      for (const status of ['draft', 'completed']) {
        await client.query('UPDATE finals_rounds SET status=$1', [status]);
        await assert.rejects(read('home'), { code: 'ROUND_CLOSED_FOR_PLAYERS' });
      }
      await client.query("UPDATE finals_rounds SET status='started'");
      await client.query("UPDATE season_pairings SET result_status='confirmed',home_touchdowns=1,away_touchdowns=0 WHERE id=$1", [G]);
      await assert.rejects(read('home'), { code: 'RESULT_ALREADY_CONFIRMED' });
      assert.equal((await client.query('SELECT * FROM match_post_games')).rowCount, 0);
    });
  });
});
