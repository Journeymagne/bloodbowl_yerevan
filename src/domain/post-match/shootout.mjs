import { otherSide } from '../match/rules.mjs';
import { postError } from './rules.mjs';

const isDie = face => Number.isInteger(face) && face >= 1 && face <= 6;

/** Recompute from the dice. A tied attempt stays on the record and awards neither side a win. */
export function scoreShootout(rolls) {
  if (!Array.isArray(rolls)) throw postError('POST_VALUE');
  const result = { rolls: [], winner: null, homeWins: 0, awayWins: 0 };
  for (const pair of rolls) {
    if (result.winner || !isDie(pair?.home) || !isDie(pair?.away)) throw postError('POST_VALUE');
    const { home, away } = pair;
    result.rolls.push({ home, away });
    if (home === away) continue;
    const won = home > away ? 'home' : 'away';
    if (++result[won + 'Wins'] === 4) result.winner = won;
  }
  return result;
}

/** One attempt is one pair, even if tied. An old request can never become a throw in the next pair. */
export function throwShootout(state, name, action, rng) {
  const series = state.shootout;
  if (!series || series.winner || series.pending?.[name] || action.attempt !== series.rolls.length + 1) {
    throw postError('POST_ACTION');
  }
  let face;
  if (action.via === 'site' && action.roll === undefined && rng) face = rng(6);
  else if (action.via === 'table') face = action.roll;
  if (!isDie(face)) throw postError('POST_DICE', { maximum: 6 });
  if (state.away.proxy) {
    // A coach enters both tabletop dice, or the server rolls the pair together.
    const away = action.via === 'site' ? rng(6) : action.proxyRoll;
    if (!isDie(away)) throw postError('POST_DICE', { maximum: 6 });
    series.pending = { away };
  }
  if (!series.pending?.[otherSide(name)]) {
    series.pending = { [name]: face };
    return;
  }
  state.shootout = scoreShootout([...series.rolls, { ...series.pending, [name]: face }]);
  if (state.shootout.winner) state.home.stage = state.away.stage = 1;
}
