import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadTeamReference, teamBySlug } from '../server/domain/roster.mjs';
import { matchReference } from '../server/domain/match-reference.mjs';
import { finalAdvance, finalAdvanceProgress } from '../server/season/final-advance.mjs';
import { playerAvailableSpp } from '../src/domain/roster/progression.mjs';
import { normalizeDraftPlayers } from '../src/domain/roster/players.mjs';
import { fireEvent } from './helpers/fake-dom.mjs';
import { api, coach, state, view, settle, renderTeamRoster, team, releaseCurrentScreen } from './helpers/roster-page.mjs';

await loadTeamReference(fileURLToPath(new URL('..', import.meta.url)));
const { skillGroups } = await matchReference();
const teamId = 'team1', actor = { id: 'coach' };
const take = (advancementType, grant, fields = {}) => ({ type: 'grad-take', playerId: 'a', advancementType, grant, ...fields });
const primary = take('primary', { skill: 'Block' });
const random = { type: 'grad-roll', playerId: 'a', purpose: 'random_skill', category: 'General' };
const tabletop = { via: 'table' };
const advance = (model, action) => finalAdvance({ ...model, action });
const left = ({ race, roster }) => playerAvailableSpp(race, roster.players[0]);

function initial(slug = 'teams/human', fields = {}) {
  const race = teamBySlug(slug);
  const players = normalizeDraftPlayers(race, { players: [
    { id: 'a', name: 'Player <A>', rowIndex: 0, spp: { touchdowns: 10 }, ...fields },
    { id: 'b', name: 'Player B', rowIndex: 0 },
  ] });
  const roster = { players, ...(slug === 'teams/khorne' ? { favouredChoice: 'Khorne' } : {}) };
  return { teamId, actor, race, skillGroups, roster, progress: {} };
}

/** One player's queue. Actual selection, validation and consumption run through server/api/dice-rolls. */
function dice(...faces) {
  const rows = [];
  return {
    rng: () => faces.shift(),
    db: { async query(sql, values) {
      if (sql.includes('INSERT INTO dice_rolls')) {
        const [, player_id, purpose, params, result] = values;
        const row = { id: 'ffec7918-8067-42b7-aa15-e2a11b124c8a', player_id, purpose,
          params: JSON.parse(params), result: JSON.parse(result), used_at: null };
        rows.push(row);
        return { rows: [row] };
      }
      if (sql.includes('UPDATE dice_rolls SET used_at = now()')) {
        assert.deepEqual(values, [[rows[0].id], teamId]);
        rows[0].used_at = 'used';
      }
      return { rows: rows.filter(row => !sql.includes('used_at IS NULL') || !row.used_at) };
    } },
  };
}

test('final advancements use the next rank, preserve unspent SPP and reject unavailable grants', async () => {
  const model = initial();
  const first = await advance(model, primary);
  assert.equal(left(model), 30);
  assert.equal(left({ ...model, ...first }), 24);
  assert.deepEqual(first.roster.players[1], model.roster.players[1]);
  await assert.rejects(advance({ ...model, ...first }, primary), { code: 'POST_ADVANCEMENT' });
  await assert.rejects(advance(model, { ...primary, playerId: 'b' }), { code: 'POST_ADVANCEMENT' });
  await assert.rejects(advance(model, { ...primary, playerId: 'missing' }), { code: 'PLAYER_NOT_FOUND' });
  const next = await advance({ ...model, ...first }, take('secondary', { skill: 'Dodge' }));
  assert.deepEqual(next.progress.taken.map(step => step.cost), [6, 12]);
  assert.equal(left({ ...model, ...next }), 12);
});

test('the tabletop pair and D8 limit the choice, including one eligible skill or a skill instead of a stat', async () => {
  const model = initial();
  const roll = { roll: tabletop, marks: [1, 2], category: 'General' };
  await assert.rejects(advance(model, take('random', { skill: 'Frenzy' }, roll)), { code: 'POST_ADVANCEMENT' });
  await assert.rejects(advance(model, take('random', { skill: 'Block' }, { ...roll, marks: [1, 1] })), { code: 'POST_ADVANCEMENT' });
  assert.equal((await advance(model, take('random', { skill: 'Block' }, roll))).progress.taken[0].cost, 3);
  const column = skillGroups.find(item => item.category === 'General');
  const one = initial('teams/human', { extraSkills: column.skills.slice(1).map(name => ({ name, access: 'primary' })) });
  const sole = await advance(one, take('random', { skill: 'Block' }, { ...roll, marks: [1] }));
  assert.equal(sole.roster.players[0].extraSkills.at(-1).name, 'Block');
  const stat = { roll: tabletop, face: 5 };
  await assert.rejects(advance(model, take('stat', { stat: 'st' }, stat)), { code: 'POST_ADVANCEMENT' });
  assert.equal((await advance(model, take('stat', { stat: 'ma' }, stat))).roster.players[0].statMods.ma, 1);
  const instead = await advance(model, take('stat', { skill: 'Dodge' }, stat));
  assert.equal(left({ ...model, ...instead }), 16);
});

test('Favoured of requires the D8 and ties a legal bonus to the advancement', async () => {
  const model = initial('teams/khorne');
  await assert.rejects(advance(model, primary), { code: 'POST_DICE' });
  const bonus = { ...primary, favouredRoll: 8, favouredSkill: 'Horns' };
  await assert.rejects(advance(model, { ...bonus, favouredRoll: 3 }), { code: 'POST_FAVOURED' });
  await assert.rejects(advance(model, { ...bonus, favouredSkill: 'Block' }), { code: 'POST_FAVOURED' });
  const answer = await advance(model, bonus);
  assert.equal(answer.roster.players[0].advancements[0].favoured, 'Horns');
  assert.equal(answer.roster.players[0].favouredSkills[0].name, 'Horns');
});

test('a waiting pair survives closure, repeated asks and mismatched grants, and is consumed once', async () => {
  const model = { ...initial(), ...dice(1, 1, 2) };
  const pair = await advance(model, random);
  model.progress = await finalAdvanceProgress(model.db, teamId);
  assert.deepEqual(model.progress.waiting, pair.progress.waiting);
  assert.deepEqual((await advance(model, random)).progress.waiting, pair.progress.waiting);
  await assert.rejects(advance(model, { ...random, purpose: 'stat' }), { code: 'DICE_ROLL_WAITING' });
  await assert.rejects(advance(model, take('stat', { stat: 'ma' }, { roll: tabletop, face: 5 })), { code: 'DICE_ROLL_WAITING' });
  const roll = { id: pair.progress.waiting[0].id, via: 'site' };
  await assert.rejects(advance(model, take('random', { skill: 'Frenzy' }, { roll })), { code: 'DICE_ROLL_MISMATCH' });
  const first = await advance(model, take('random', { skill: 'Block' }, { roll }));
  assert.deepEqual(first.progress.waiting, []);
  assert.deepEqual((await finalAdvanceProgress(model.db, teamId)).waiting, []);
  await assert.rejects(advance({ ...model, ...first }, take('random', { skill: 'Dauntless' }, { roll })), { code: 'DICE_ROLL_USED' });
});

test('the final sheet restores the D8 on a phone, saves the chosen stat and updates SPP', async () => {
  const model = { ...initial(), ...dice(5) };
  const held = team({ roster: model.roster, heldSeasonId: 's1', heldPhase: 'grading' });
  coach({ teamAnswer: held });
  globalThis.matchMedia = () => ({ matches: true });
  model.skillGroups = state.data.skillGroups;
  const reply = revision => api.reply('GET /api/seasons?id=s1&mode=club&team=t1', 200,
    { club: { status: 'grading', source: 's1', revision, roster: model.roster, progress: model.progress } });
  reply(1);
  api.reply('GET /api/teams/t1/players/a/history', 200, { history: { playerId: 'a', matches: [], outside: {} } });
  const calls = [];
  const press = async selector => {
    const button = view.querySelector(selector);
    assert.ok(button, selector);
    const gate = api.hold('POST /api/seasons');
    fireEvent(button, 'click');
    await settle();
    if (gate.count) {
      const action = api.calls.filter(c => c.key === 'POST /api/seasons').at(-1).body;
      assert.equal(action.seasonId, 's1');
      assert.equal(action.revision, calls.length + 1);
      calls.push(action.type);
      Object.assign(model, await advance(model, action));
      reply(calls.length + 1);
    }
    gate.release({status: 200, body: {id:'s1'}});
    await settle();
  };
  try {
    await renderTeamRoster('t1', {playerId: 'a'});
    assert.match(view.textContent, /Player <A>/);
    assert.equal(view.querySelectorAll('[data-player-advance]').length, 1);
    await press('[data-player-advance]');
    await press('[data-option-value="stat"]');
    await press('[data-advance-next]');
    await press('[data-advance-roll]');
    await press('[data-sheet-close]');
    await press('[data-player-advance]');
    await press('[data-option-value="stat"]');
    await press('[data-advance-stat="ma"]');
    await press('[data-advance-take]');
    await press('[data-advance-done]');
    assert.deepEqual(calls, ['grad-roll', 'grad-take']);
    assert.equal(view.querySelector('.g-profile__availn').textContent, '16');
    assert.ok(!api.calls.some(c => c.key.startsWith('PATCH')));
  } finally { releaseCurrentScreen(); }
});

test('season closing uses the regular roster, allows identity edits until ready and shows the working copy', async () => {
  const { roster } = initial();
  const held = team({ roster, heldSeasonId: 's1', heldPhase: 'grading' });
  coach({ teamAnswer: held, open: 'a#0' });
  globalThis.matchMedia = () => ({ matches: false });
  const working = structuredClone(roster);
  working.players[0].name = 'Working captain';
  const club = { status: 'grading', source: 's1', revision: 1, roster: working, progress: { waiting: [] }, prize: 30, deposit: 0 };
  const key = 'GET /api/seasons?id=s1&mode=club&team=t1';
  api.reply(key, 200, {club});
  api.reply('GET /api/teams/t1/players/a/history', 200, {history:{playerId:'a',matches:[],outside:{}}});
  try {
    await renderTeamRoster('t1');
    assert.ok(view.querySelector('.g-roster__notices [data-graduation="ready"]'));
    assert.match(view.textContent, /Working captain/);
    assert.ok(view.querySelector('[data-player-advance]'));
    assert.notEqual(view.querySelector('[data-player-advance]').getAttribute('aria-disabled'), 'true');
    assert.notEqual(view.querySelector('[data-player-edit]').getAttribute('aria-disabled'), 'true');
    assert.equal(view.querySelector('[data-prize="deposit"] input').getAttribute('max'), '30');
    api.reply(key, 200, {club:{...club,status:'ready'}});
    await renderTeamRoster('t1');
    assert.ok(view.querySelector('[data-graduation="unlock"]'));
    assert.equal(view.querySelector('[data-player-advance]').getAttribute('aria-disabled'), 'true');
    assert.equal(view.querySelector('[data-prize]'), null);
    assert.equal(view.querySelector('[data-player-edit]').getAttribute('aria-disabled'), 'true');
    assert.match(view.querySelector('[data-player-edit]').getAttribute('title'), /Reopen advancements/);
  } finally { releaseCurrentScreen(); }
});

for (const admin of [false, true]) {
  test("final edit writes only to the season copy as " + (admin ? "admin" : "coach"), async () => {
    const { roster } = initial();
    const held = team({ roster, heldSeasonId: "s1", heldPhase: "grading" });
    coach({ teamAnswer: held, open: "a#0" });
    globalThis.matchMedia = () => ({ matches: !admin });
    const club = { status: "grading", source: "s1", revision: 3, roster, progress: { waiting: [] }, prize: 0, deposit: 0 };
    const key = "GET /api/seasons?id=s1&mode=club&team=t1";
    api.reply(key, 200, { club, admin });
    api.reply("GET /api/teams/t1/players/a/history", 200, {history:{playerId:"a",matches:[],outside:{}}});
    const click = selector => fireEvent(view.querySelector(selector), "click");
    const type = (id, value) => {
      const field = view.querySelector(id);
      field.value = value;
      fireEvent(field, "input");
    };
    try {
      await renderTeamRoster("t1", {playerId:"a"});
      click("[data-player-edit]");
      assert.equal(!!view.querySelector("[data-player-fix]"), admin);
      assert.equal(!!view.querySelector('[data-toggle-key="player-captain"]'), admin);
      assert.equal(view.querySelector(".g-player-edit__spp"), null);
      const next = structuredClone(roster);
      if (admin) {
        click("[data-player-fix]");
        type("#admin-player-price", "125");
        next.players[0].adminEdit = { value: 125, add: [], remove: [] };
      } else {
        type("#player-edit-name", "Renamed");
        type("#player-edit-number", "42");
        Object.assign(next.players[0], {number:"42",name:"Renamed"});
      }
      const gate = api.hold("POST /api/seasons");
      const selector = admin ? "[data-fix-save]" : "[data-edit-save]";
      click(selector);
      click(selector);
      await settle();
      assert.equal(gate.count, 1);
      const action = api.calls.find(c => c.key === "POST /api/seasons").body;
      assert.equal(action.type, admin ? "grad-fix" : "grad-edit");
      assert.equal(action.playerId, "a");
      assert.equal(action.revision, 3);
      if (admin) assert.equal(action.form.admin.price, "125");
      else assert.deepEqual(action.form, {name:"Renamed",number:"42"});
      api.reply(key, 200, {club:{...club,roster:next,revision:4},admin});
      gate.release({status:200,body:{id:"s1"}});
      await settle();
      assert.equal(view.querySelector(selector), null);
      assert.match(view.textContent, admin ? /125k/ : /Renamed/);
      assert.ok(!api.calls.some(c => c.key.startsWith("PATCH")));
    } finally { releaseCurrentScreen(); }
  });
}

test('a held team links to its season from the ordinary roster and closes purchases, edits and treasury writes', async () => {
  const { manageModel, manageMarkup } = await import('../src/screens/team/manage/index.mjs');
  const { overviewModel, overviewMarkup } = await import('../src/screens/team/overview.mjs');
  const { race, roster } = initial();
  const held = team({ roster, heldSeasonId: 's1' });
  const link = '#/seasons/s1/club/t1';
  const ledger = { entries: [] };
  coach({ teamAnswer: held });
  globalThis.matchMedia = () => ({ matches: false });
  try {
    await renderTeamRoster(held.id);
    assert.ok(view.querySelector(`a[href="${link}"]`));
    assert.equal(view.querySelector('[data-player-advance]').getAttribute('aria-disabled'), 'true');
    assert.equal(view.querySelector('[data-player-edit]').getAttribute('aria-disabled'), 'true');
  } finally { releaseCurrentScreen(); }
  const overview = overviewModel({ team: held, raceTeam: race, seasonData: null, games: [] });
  assert.deepEqual(overview.ready, []);
  assert.ok(overviewMarkup(overview).includes(link));
  for (const phone of [false, true]) {
    const model = manageModel({ team: held, race, phone, ledger });
    const html = manageMarkup(model);
    assert.ok(html.includes(link));
    assert.doesNotMatch(html, /data-treasury-(fix|money)/);
    assert.ok(model.settings.held);
    assert.ok(model.rows.every(row => row.lock === 'season'));
  }
});
