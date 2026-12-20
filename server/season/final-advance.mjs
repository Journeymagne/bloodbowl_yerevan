import { DICE_PURPOSES, rollRefusal, statsForRoll } from '../../src/domain/roster/dice.mjs';
import { addAdvancementFavoured, favouredBonus, favouredRollAsked } from '../../src/domain/roster/edits.mjs';
import { advancementCategories, canTakeAdvancement, categorySkills, takeAdvancement } from '../../src/domain/roster/progression.mjs';
import { rowsForTeam } from '../../src/domain/roster/values.mjs';
import { checkPostRoll, publicRoll, rollForPlayer, settleRosterRolls, teamRolls } from '../api/dice-rolls.mjs';
import { refuseSharedPlayerId } from '../domain/roster.mjs';
import { httpError } from '../http/errors.mjs';

/** Keep the queue in order, including rolls returned by an earlier undo. */
export async function finalAdvanceProgress(db, teamId) {
  const rolls = await teamRolls(db, teamId);
  return { waiting: rolls.filter(row => row.used_at === null).map(publicRoll), taken: [] };
}

const unavailable = () => httpError(422, 'POST_ADVANCEMENT');

/** Validate the actual tabletop faces, including the last skill in a column. */
function tableRoll(row, player, { advancementType, grant, category, marks, face }, skillGroups) {
  if (advancementType === 'stat') {
    const stats = statsForRoll(face);
    if (!stats.length || (grant?.stat && !stats.includes(grant.stat))) throw unavailable();
    return { face };
  }
  if (!advancementCategories(row, 'random').some(item => item.category === category)) throw unavailable();
  const column = categorySkills(row, player, category, skillGroups);
  const count = Math.min(2, column.filter(skill => !skill.held).length);
  if (!Array.isArray(marks) || marks.length !== count || new Set(marks).size !== count
    || marks.some(n => !Number.isInteger(n) || column[n - 1]?.held !== false)
    || !marks.some(n => column[n - 1].name === grant?.skill)) throw unavailable();
  return { category, marks };
}

function favour(race, roster, row, player, { favouredRoll, favouredSkill = '' }) {
  const bonus = favouredBonus(race, roster, row, player);
  if (!favouredRollAsked(bonus)) {
    if (favouredSkill || favouredRoll != null) throw httpError(422, 'POST_FAVOURED');
    return {};
  }
  if (!Number.isInteger(favouredRoll) || favouredRoll < 1 || favouredRoll > 8) throw httpError(422, 'POST_DICE', { maximum: 8 });
  if (typeof favouredSkill !== 'string' || (favouredSkill && (favouredRoll !== bonus.trigger
    || !addAdvancementFavoured(race, roster, row, player, favouredSkill).applied))) throw httpError(422, 'POST_FAVOURED');
  return { favouredRoll, favouredSkill };
}

/** The caller holds the team and season rows. A take consumes its roll in the same transaction as the closing roster. */
export async function finalAdvance({ db, teamId, roster, race, skillGroups, action, actor, progress = {}, rng }) {
  const { playerId, advancementType: type, grant, roll, purpose, category } = action;
  refuseSharedPlayerId(roster, playerId);
  const after = structuredClone(roster);
  const player = after.players.find(item => item.id === playerId);
  const row = player && rowsForTeam(race)[player.rowIndex];
  if (!playerId || !row) throw httpError(404, 'PLAYER_NOT_FOUND');
  const { waiting = [], taken = [] } = progress;
  if (action.type === 'grad-roll') {
    if (!DICE_PURPOSES.includes(purpose) || !canTakeAdvancement(race, player, purpose === 'stat' ? 'stat' : 'random').allowed) {
      throw unavailable();
    }
    const teamRow = { id: teamId, base_team_slug: race.slug, roster };
    const result = publicRoll(await rollForPlayer(db, { teamRow, playerId, purpose, category, userId: actor.id, rng }));
    return { roster, progress: { ...progress, waiting: [result, ...waiting.filter(item => item.id !== result.id)] } };
  }
  if (action.type !== 'grad-take' || (grant?.stat && typeof grant.stat !== 'string')) throw unavailable();
  let table;
  if (type === 'random' || type === 'stat') {
    if (roll?.via === 'site') {
      await checkPostRoll(db, { teamId, race, roster, playerId, roll, advancement: { type, grants: grant } });
    } else if (roll?.via === 'table') {
      const pending = waiting.find(item => item.playerId === playerId);
      if (pending && !rollRefusal(pending, row, player)) throw httpError(409, 'DICE_ROLL_WAITING', { purpose: pending.purpose });
      table = tableRoll(row, player, action, skillGroups);
    } else throw unavailable();
  }
  const result = takeAdvancement(race, row, player, { type, grant, roll }, skillGroups);
  if (!result.applied) throw unavailable();
  const extra = favour(race, after, row, player, action);
  const last = player.advancements.at(-1);
  const entry = { playerId, level: player.advancements.length, type, cost: result.cost, value: result.value,
    grant: last.grants, ...(last.roll && { roll: last.roll }), ...(table && { table }), ...extra };
  const { used } = await settleRosterRolls(db, { teamId, race, before: roster, after });
  return { roster: after, progress: { ...progress, waiting: waiting.filter(item => !used.includes(item.id)), taken: [...taken, entry] } };
}
