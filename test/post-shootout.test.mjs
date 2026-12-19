import assert from 'node:assert/strict';
import test from 'node:test';
import { begin, data, scored, tap } from './helpers/post-cases.mjs';
import { postIncome } from '../src/domain/post-match/finance.mjs';
import { postOutcome, resultAgreed, teamTouchdowns } from '../src/domain/post-match/rules.mjs';
import { postPoints, scoreMismatches } from '../src/domain/post-match/score.mjs';
import { scoreShootout } from '../src/domain/post-match/shootout.mjs';
import { applyPostAction, upgradePostMatch, validatePostSide } from '../src/domain/post-match/state.mjs';
import { earnedSpp, validateStatistics } from '../src/domain/post-match/statistics.mjs';

const higher = { home: 6, away: 1 }, lower = { home: 2, away: 3 }, tied = { home: 5, away: 5 };
const series = [higher, lower, tied, higher, lower, higher, lower, lower];
const game = () => upgradePostMatch(begin({ events: {} }), 'finals');
const draw = { type: 'result', mode: 'played', home: { touchdowns: 0 }, away: { touchdowns: 0 } };
const send = (state, side, action, rng) => applyPostAction(state, side, action, data, rng);
const table = (attempt, roll) => ({ type: 'shootout', via: 'table', attempt, roll });
const play = (state, rolls) => rolls.reduce((post, pair, i) =>
  send(send(post, 'home', table(i + 1, pair.home)), 'away', table(i + 1, pair.away)), state);

test('BO7 counts only unequal pairs, stops immediately at four wins and accepts strict D6s', () => {
  assert.deepEqual(scoreShootout([]), { rolls: [], winner: null, homeWins: 0, awayWins: 0 });
  assert.equal(scoreShootout(series.slice(0, -1)).winner, null);
  assert.deepEqual(scoreShootout(series), { rolls: series, winner: 'away', homeWins: 3, awayWins: 4 });
  assert.equal(scoreShootout(Array(4).fill(higher)).winner, 'home');
  for (const rolls of [null, {}, [null], [{}], [higher, { home: 1 }], [...series, tied],
    ...[0, 7, -1, 1.5, '3', true, null].map(home => [{ home, away: 3 }])]) {
    assert.throws(() => scoreShootout(rolls), { code: 'POST_VALUE' });
  }
});

test('a Finals tie gates both checklists, including legacy drafts and old agree/reopen requests', () => {
  const post = send(game(), 'home', draw);
  assert.equal(resultAgreed(post), false);
  assert.equal(upgradePostMatch(post), post);
  assert.deepEqual([post.home.stage, post.away.stage], [0, 0]);
  for (const type of ['agree-result', 'fans', 'reopen', 'confirm']) {
    assert.throws(() => send(post, 'away', { type, roll: 5 }));
  }
  const old = send(begin({ events: {} }), 'home', draw);
  assert.equal(resultAgreed(old), true);
  assert.equal(old.home.stage, 1);
  assert.throws(() => send(old, 'home', table(1, 4)));
  old.home.stage = 6;
  old.home.confirmed = true;
  const upgraded = upgradePostMatch(old, 'finals');
  assert.equal(upgraded.home.confirmed, false);
  assert.equal(upgraded.home.stage, 0);
  assert.throws(() => validatePostSide(upgraded, 'home', data), { code: 'POST_INCOMPLETE' });
  for (const options of [{}, { mode: 'technical' }, { mode: 'conceded', away: [0, 0] }]) {
    const decided = scored(game(), options);
    assert.equal(decided.home.stage, 1);
    assert.equal(decided.shootout, undefined);
  }
});

test('one immutable throw per side and attempt, including site rolls, retries and a tied pair', () => {
  const post = send(game(), 'home', draw);
  let calls = 0;
  const rng = sides => { calls++; assert.equal(sides, 6); return 5; };
  const site = { type: 'shootout', attempt: 1, via: 'site' };
  for (const bad of [table(1, '2'), table(1, 0), table(1, 7), { ...site, roll: 3 }, { ...site, via: 'other' }]) {
    assert.throws(() => send(post, 'away', bad, rng));
  }
  const pending = send(post, 'away', site, rng);
  assert.deepEqual(pending.shootout.pending, { away: 5 });
  assert.equal(pending.revision, post.revision + 1);
  assert.throws(() => send(pending, 'away', site, rng));
  assert.throws(() => send(pending, 'home', draw), { code: 'POST_RESULT_LOCKED' });
  const again = send(JSON.parse(JSON.stringify(pending)), 'home', table(1, 5));
  assert.deepEqual(again.shootout, scoreShootout([tied]));
  assert.throws(() => send(again, 'home', site, rng));
  assert.equal(calls, 1);
  assert.equal(resultAgreed(again), false);
  assert.throws(() => send(again, 'away', { ...draw, mode: 'technical', winner: 'away' }));
});

test('a shootout TD goes to the team, affects points, fans and income, and earns no player SPP', () => {
  const events = { home: tap('h2', 'touchdowns'), away: tap('a1', 'touchdowns') };
  const post = scored(game(), { home: [1, 0], away: [1, 0], events });
  const won = play(post, series);
  assert.deepEqual(won.shootout, scoreShootout(series));
  assert.deepEqual([won.home.stage, won.away.stage], [1, 1]);
  assert.equal(resultAgreed(won), true);
  assert.equal(postOutcome(won, 'home'), 'loss');
  assert.equal(postOutcome(won, 'away'), 'win');
  assert.equal(won.result.away.touchdowns, 1);
  assert.equal(teamTouchdowns(won, 'away'), 2);
  assert.equal(postIncome(won, 'away').touchdownsIncome, 20);
  assert.equal(postPoints(won, 'away', 'finals').total, 3);
  assert.equal(postPoints(won, 'home', 'finals').total, 0);
  assert.deepEqual(scoreMismatches(won), []);
  assert.equal(earnedSpp(won, 'away', 'a1'), earnedSpp(post, 'away', 'a1'));
  assert.doesNotThrow(() => validateStatistics(won, 'away'));
  assert.throws(() => send(won, 'away', { type: 'fans', roll: '' }), { code: 'POST_DICE' });
  assert.throws(() => send(won, 'away', table(9, 6)));
  assert.throws(() => send(won, 'home', draw));
  const reopened = send(won, 'away', { type: 'reopen' });
  assert.deepEqual(reopened.shootout, won.shootout);
  reopened.away.statistics.a1.touchdowns++;
  assert.throws(() => validateStatistics(reopened, 'away'), { code: 'POST_STATISTICS' });
});
