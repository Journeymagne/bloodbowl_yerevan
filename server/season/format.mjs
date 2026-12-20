import { minFinalsRounds, playoffSizes } from "../../src/domain/finals-format.mjs";
import { httpError } from "../http/errors.mjs";
import { withTransaction } from "../db/transaction.mjs";

const invalid = field => { throw httpError(400, "FIELD_INVALID", {field}); };
const count = (n, min) => Number.isInteger(n) && n >= min && n <= 99;

export function seasonFormat(body, current = {}) {
  const {
    name = current.name, regularRounds = current.regular_rounds,
    playoffPlaces = current.playoff_places, finalsRounds = current.finals_rounds,
    lateRegistration = current.late_registration,
  } = body;
  if (typeof name !== "string" || !name.trim() || name.trim().length > 120) invalid("name");
  if (regularRounds !== null && !count(regularRounds, 1)) invalid("regularRounds");
  if (playoffPlaces !== null && !playoffSizes.includes(playoffPlaces)) invalid("playoffPlaces");
  const min = Math.max(2, minFinalsRounds(playoffPlaces));
  const rounds = body.finalsRounds === undefined ? Math.max(min, finalsRounds) : finalsRounds;
  if (!count(rounds, min)) invalid("finalsRounds");
  if (typeof lateRegistration !== "boolean") invalid("lateRegistration");
  return { name: name.trim(), regularRounds, playoffPlaces, finalsRounds: rounds, lateRegistration };
}

export function updateFormat(id, body) {
  if (!body || !["name","regularRounds","playoffPlaces","finalsRounds","lateRegistration"].some(k => Object.hasOwn(body,k)))
    invalid("playoffPlaces");
  return withTransaction(async db => {
    const [s] = (await db.query("SELECT * FROM seasons WHERE id=$1 AND status='active' FOR UPDATE",[id])).rows;
    if (!s || (await db.query("SELECT FROM season_books WHERE season_id=$1",[id])).rowCount)
      throw httpError(409,"SEASON_LOCKED");
    const next = seasonFormat(body,s);
    const [f] = (await db.query("SELECT * FROM finals WHERE season_id=$1 FOR UPDATE",[id])).rows;
    if (f && (next.playoffPlaces !== f.playoff_size || next.regularRounds !== s.regular_rounds ||
      next.lateRegistration !== s.late_registration)) throw httpError(409,"FINALS_SEASON_LOCKED");
    if (next.regularRounds == null && s.regular_rounds != null) invalid("regularRounds");
    if ((await db.query("SELECT FROM season_rounds WHERE season_id=$1 AND round_number>$2",[id,next.regularRounds])).rowCount)
      throw httpError(409,"SEASON_ROUND_LIMIT");
    if (f && (next.name !== s.name || next.finalsRounds !== f.swiss_rounds)) {
      if (f.status === "completed" || (await db.query("SELECT FROM finals_rounds WHERE finals_id=$1 AND round_number>$2",
        [f.id,next.finalsRounds])).rowCount) throw httpError(409,"FINALS_LOCKED");
      await db.query("UPDATE finals SET name=$2,swiss_rounds=$3,revision=revision+1 WHERE id=$1",
        [f.id,next.name+" · Finals",next.finalsRounds]);
    }
    await db.query(`UPDATE seasons SET name=$2,regular_rounds=$3,playoff_places=$4,finals_rounds=$5,
      late_registration=$6,updated_at=now() WHERE id=$1`,
      [id,next.name,next.regularRounds,next.playoffPlaces,next.finalsRounds,next.lateRegistration]);
  });
}
