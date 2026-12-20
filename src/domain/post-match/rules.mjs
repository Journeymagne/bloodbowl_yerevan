import { matchError } from '../match/rules.mjs';

export const POST_STEPS = ['result', 'fans', 'players', 'roster', 'finance', 'next', 'review'];
/** The Players step's place in `POST_STEPS`: a side's `stage` while it writes its statistics and takes its advancements. */
export const PLAYERS_STAGE = POST_STEPS.indexOf('players');
export const POST_STATS = ['touchdowns', 'casualties', 'knockouts', 'completions', 'catches', 'interceptions', 'throws', 'landings', 'bonus', 'crowdCasualties', 'foulCasualties'];
export const INJURIES = ['none', 'badly-hurt', 'miss', 'niggling', 'lasting', 'dead'];

// BB2025 Casualty Table and Characteristic Reduction Table, indexed by the die minus one.
export const CASUALTY_D16 = Object.freeze([
  ...Array(8).fill('badly-hurt'), 'miss', 'miss', 'niggling', 'niggling', 'lasting', 'lasting', 'dead', 'dead',
]);
export const LASTING_D6 = Object.freeze(['ar', 'ar', 'ma', 'pa', 'ag', 'st']);
export const RESULT_MODES = ['played', 'technical', 'conceded', 'conceded-safe'];
export const FAVOURED_ROLLS = { Undivided: 1, Hashut: 4, Slaanesh: 6, Nurgle: 7, Khorne: 8, Tzeentch: 6 };
export const postError = (code, params = {}) => matchError(code, params);

export function postCount(value, maximum = 99) {
  const number = Number(value ?? 0);
  if (!Number.isSafeInteger(number) || number < 0 || number > maximum) throw postError('POST_VALUE');
  return number;
}

export function postDie(value, maximum) {
  const number = postCount(value, maximum);
  if (!number) throw postError('POST_DICE', { maximum });
  return number;
}

export function needsShootout(state) {
  const score = state.result;
  return state.kind === 'finals' && score?.mode === 'played' && score.home.touchdowns === score.away.touchdowns;
}

/** Player records always match the field score in result. Only team totals include the shootout TD. */
export function teamTouchdowns(state, name) {
  return state.result[name].touchdowns + (state.shootout?.winner === name ? 1 : 0);
}

export function resultAgreed(state) {
  if (needsShootout(state) && !state.shootout?.winner) return false;
  // The score is shared; saving it once opens each coach's own checklist.
  // Keep accepted as authorship metadata for drafts created by earlier versions.
  return Boolean(state.result && (state.result.official || state.result.accepted?.home || state.result.accepted?.away));
}

export function postOutcome(state, name) {
  if (!state.result) return 'draw';
  if (state.result.winner) return state.result.winner === name ? 'win' : 'loss';
  const ours = teamTouchdowns(state, name), theirs = teamTouchdowns(state, name === 'home' ? 'away' : 'home');
  return ours === theirs ? 'draw' : ours > theirs ? 'win' : 'loss';
}

export function mvpCount(state, name) {
  if (!state.result) return 1;
  const winner = state.result.winner;
  return ['technical', 'conceded'].includes(state.result.mode) ? winner === name ? 2 : 0 : 1;
}

export function effectiveInjury(side, id) {
  const injury = side.injuries[id] || { code: 'none' };
  return side.gamesPlayed < 3 && injury.code !== 'none' ? { code: 'badly-hurt' } : injury;
}

/** Captaincy survives injuries and temporary retirement; a recorded death respects rookie protection. */
export function survivingCaptain(side, roster) {
  const captain = side.baseRoster.players.find(player => Boolean(player.isCaptain ?? player.captain)
    && effectiveInjury(side, player.id).code !== 'dead');
  return captain && roster.players.find(player => String(player.id) === String(captain.id));
}
