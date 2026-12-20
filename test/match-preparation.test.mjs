import test from "node:test";
import assert from "node:assert/strict";
import { createPreparation, applyPreparationAction, resetChangedRosters, preparationStep, upgradePreparation } from "../src/domain/match/preparation.mjs";
import { calculateMatchCtv, journeymanPositions, isLineman } from "../src/domain/match/roster.mjs";
import { readFileSync } from "node:fs";
import { expandCollections } from "../src/data/reference.mjs";
import { matchBudget, validateBasket } from "../src/domain/match/budget.mjs";
import { matchCatalog, starAvailable, catalogAccess } from "../src/domain/match/catalog.mjs";
import { createMatchSnapshots, matchPlayers, starProfiles } from "../src/domain/match/snapshot.mjs";
import { weatherResult } from "../src/domain/match/weather.mjs";

function fixtures(specialRules = "Old World Classic") {
  const row = { qty: "0-16", position: "Human Lineman", tags: ["Lineman"], price: "50K", skills: [], primary: ["G"], ma: "6", st: "3", ag: "3+", pa: "4+", ar: "9+" };
  const reference = { slug: "teams/human", title: "Human", team: { roster: [row], meta: { rerolls: "60K", league: "Tier 1", specialRules, apothecaryAccess: ["apothecary"] } } };
  const data = { teams: [reference], starPlayers: [], inducements: [], pages: [], skillGroups: [{ category: "General", skills: ["Block"] }] };
  const team = (name, price) => ({ user: { id: name, login: name }, team: { id: name, name, revision: 1, baseTeamSlug: reference.slug,
    roster: { players: Array.from({ length: 7 }, (_, i) => ({ id: `${name}-${i}`, rowIndex: 0, number: String(i + 1), name: `Player ${i + 1}` })),
      treasury: 120, dedicatedFans: 2, startingRerolls: price ? 2 : 1, selectedLeague: "Old World Classic" } } });
  const sources = { home: team("home", false), away: team("away", true) };
  return { data, sources, preparation: createPreparation(sources, data) };
}

function readyRosters(preparation) {
  preparation.home.fansRoll = 2; preparation.away.fansRoll = 1;
  preparation.weather = { season: "Autumn", home: 3, away: 4 };
  preparation.home.rosterLocked = true; preparation.away.rosterLocked = true;
  return preparation;
}

test("CTV excludes unavailable players, assistants and money; seasonal rerolls retain ordinary value", () => {
  const { preparation } = fixtures();
  const side = preparation.home;
  side.players[0].skipNextGame = true;
  Object.assign(side.roster, { assistantCoaches: 5, cheerleaders: 5, treasury: 999, coachesSafe: 400, teamRerolls: 1 });
  assert.equal(calculateMatchCtv(side).total, 300 + 120);
});

test("Low Cost Linemen excludes hiring fees but retains advancement value", () => {
  const { preparation } = fixtures("Low Cost Linemen");
  preparation.home.players[0].extraSkills = [{ name: "Block", access: "primary" }];
  assert.equal(calculateMatchCtv(preparation.home).total, 20 + 60);
});

test("lower CTV can choose independently; compensation includes current treasury spend", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  assert.equal(matchBudget(preparation, "home", data).canChoose, true);
  preparation.away.basket = { "bloodweiser-keg": 1 }; preparation.away.basketLocked = true;
  const budget = matchBudget(preparation, "home", data);
  assert.equal(budget.canChoose, true); assert.equal(budget.pettyCash, 100); assert.equal(budget.treasuryLimit, 50);
  preparation.home.basket = { "additional-training": 1 };
  assert.equal(matchBudget(preparation, "home", data).treasuryUsed, 0);
});

test("each coach completes their own preparation before the other begins", () => {
  const { preparation, data } = fixtures();
  let next = preparation;
  for (const name of ['home', 'away']) {
    for (const action of [{ type: 'fans', value: 2 }, { type: 'weather', season: 'Autumn', home: 3, away: 4 },
      { type: 'lock-roster' }, { type: 'lock-basket' }, { type: 'confirm' }]) {
      next = applyPreparationAction(next, name, action, data, name);
    }
    assert.equal(preparationStep(next, name), 4);
    assert.equal(next[name].confirmed, true);
    if (name === 'home') {
      assert.equal(next.away.fansRoll, null);
      assert.equal(preparationStep(next), 0);
      assert.equal(next.status, 'preparing');
      assert.throws(() => createMatchSnapshots(next, data), { code: 'MATCH_WAIT' });
    }
  }
  assert.equal(next.status, 'ready');
  assert.equal(createMatchSnapshots(next, data).home.fanFactor, 4);
});

test("later opponent purchases reopen only an affected budget and keep the chosen basket", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  let next = applyPreparationAction(preparation, 'home', { type: 'basket', id: 'additional-training', quantity: 1 }, data);
  next = applyPreparationAction(next, 'home', { type: 'lock-basket' }, data);
  next = applyPreparationAction(next, 'home', { type: 'confirm' }, data);
  assert.equal(next.home.confirmed, true);
  next = applyPreparationAction(next, 'away', { type: 'basket', id: 'bloodweiser-keg', quantity: 1 }, data);
  assert.equal(next.home.confirmed, false);
  assert.equal(preparationStep(next, 'home'), 3);
  assert.deepEqual(next.home.basket, { 'additional-training': 1 });
  assert.equal(matchBudget(next, 'home', data).treasuryUsed, 0);
});

test("equal CTV prohibits treasury and zero-purchase progression remains possible", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  preparation.away.roster.startingRerolls = 1;
  assert.equal(matchBudget(preparation, "home", data).treasuryLimit, 0);
  preparation.home.basket = { "team-mascot": 1 };
  assert.throws(() => validateBasket(preparation, "home", data), { code: "MATCH_BUDGET" });
});

test("lower contribution is only the shortfall and may not exceed 50k", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation); preparation.away.basketLocked = true;
  preparation.home.basket = { "additional-training": 1 };
  assert.equal(validateBasket(preparation, "home", data).treasuryUsed, 25);
  preparation.home.basket["team-mascot"] = 1;
  assert.equal(validateBasket(preparation, "home", data).treasuryUsed, 50);
  preparation.home.basket["weather-mage"] = 1;
  assert.throws(() => validateBasket(preparation, "home", data), { code: "MATCH_BUDGET" });
});

test("journeymen fill availability with Loner without changing permanent roster or treasury", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  preparation.home.rosterLocked = false; preparation.home.players[0].skipNextGame = true;
  const next = applyPreparationAction(preparation, "home", { type: "add-journeyman", rowIndex: 0 }, data);
  assert.equal(next.home.journeymen.length, 1); assert.equal(next.home.journeymen[0].number, "8");
  assert.ok(next.home.journeymen[0].skills.includes("Loner (4+)")); assert.equal(next.home.roster.treasury, 120);
  assert.equal(next.home.roster.players.length, 7); assert.equal(preparation.home.journeymen.length, 0);
  assert.throws(() => applyPreparationAction(next, "home", { type: "add-journeyman", rowIndex: 0 }, data), { code: "MATCH_JOURNEYMEN" });
});

test("wrong dice, fractional quantities and purchases before roster locks are rejected", () => {
  const { preparation, data } = fixtures();
  assert.throws(() => applyPreparationAction(preparation, "home", { type: "fans", value: 4 }, data), { code: "MATCH_DICE" });
  assert.throws(() => applyPreparationAction(preparation, "home", { type: "basket", id: "bribe", quantity: 1 }, data), { code: "MATCH_WAIT" });
  readyRosters(preparation);
  assert.throws(() => applyPreparationAction(preparation, "away", { type: "basket", id: "bribe", quantity: 0.5 }, data), { code: "MATCH_PURCHASE" });
});

test("purchases enforce team access; a Bribery team's bribes cost 50k", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  preparation.away.basket = { "rowdy-rookies": 1 };
  assert.throws(() => validateBasket(preparation, "away", data), { code: "MATCH_PURCHASE" });
  preparation.away.reference.team.meta.specialRules = "Bribery and Corruption";
  preparation.away.roster.bribes = 2;
  const item = matchCatalog(preparation.away, data).find(item => item.id === "bribe");
  assert.equal(item.cost, 50); assert.equal(item.limit, 3);
});

test("bribes (the owner, 2026-10-29): three a match whatever the roster holds, all at 50k with Bribery and Corruption, else 100k", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  const held = (count) => { preparation.away.roster.bribes = count;
    return matchCatalog(preparation.away, data).filter(item => item.title === "Bribe").map(({ id, cost, limit }) => [id, cost, limit]); };
  assert.deepEqual([held(0), held(3)], [[["bribe", 100, 3]], [["bribe", 100, 3]]]);
  preparation.away.reference.team.meta.specialRules = "Bribery and Corruption";
  assert.deepEqual([held(0), held(3)], [[["bribe", 50, 3]], [["bribe", 50, 3]]], "the roster's three take none of the match's");
  preparation.away.roster.treasury = 1000;
  preparation.away.basket = { bribe: 3 };
  assert.doesNotThrow(() => validateBasket(preparation, "away", data));
  preparation.away.basket = { bribe: 4 };
  assert.throws(() => validateBasket(preparation, "away", data), { code: "MATCH_PURCHASE" }, "three a match, no more");
});

test("the roster's bribes count in the CTV at their price: 50k with Bribery and Corruption, 100k without", () => {
  const { preparation } = fixtures();
  const bribesOf = () => calculateMatchCtv(preparation.away).bribes;
  preparation.away.roster.bribes = 2;
  assert.equal(bribesOf(), 200);
  preparation.away.reference.team.meta.specialRules = "Bribery and Corruption";
  assert.equal(bribesOf(), 100);
});

test("paired stars use a single purchase with two profiles; child is not purchasable", () => {
  const { preparation, data } = fixtures();
  data.starPlayers = ["grak", "crumbleberry"].map((slug, index) => ({ slug, title: slug, tags: [], body: "| 5 | 3 | 3+ | 4+ | 9+ | 205k | [[Block]] | |", starPlayer: { cost: index ? "" : "205K", availability: "Any Team" } }));
  data.pages = [{ ...data.starPlayers.pop(), kind: "starPlayer" }];
  const stars = matchCatalog(preparation.home, data).filter(item => item.category === "stars");
  assert.equal(stars.length, 1); assert.equal(stars[0].cost, 205); assert.equal(stars[0].spaces, 2); assert.equal(stars[0].slots, 1);
});

for (const locale of ["en", "ru"]) {
  test(`Hall of Fame hires use the league or team rule and the season two profiles (${locale})`, () => {
    const data = expandCollections(JSON.parse(readFileSync(new URL(`../public/data.${locale}.json`, import.meta.url), "utf8")));
    const side = { roster: {}, reference: data.teams.find(team => team.slug === "teams/wood-elves") };
    const stars = matchCatalog(side, data).filter(item => item.star?.tags.includes("Hall of Fame"));
    assert.deepEqual(Object.fromEntries(stars.map(item => [item.slug, item.cost])), {
      "baron-andrei-von-arshaval": 205, "chug-punch-for-lunch": 215,
      "finubar-the-ballfarer": 290, "goblin-sanya": 125, "hateful-duo": 345, krane: 260,
      "morsh-hooktail": 295, "uncle-levon-the-unbroken": 270, "valkyrie-8": 250,
    });
    const profiles = stars.flatMap(starProfiles);
    assert.equal(profiles.length, 10);
    assert.ok(profiles.every(player => player.skills.includes("Loner (4+)")));
    assert.equal(profiles.find(player => player.name === "Krane").stats.st, "5");
    const stats = slug => profiles.find(player => player.slug === slug).stats;
    assert.deepEqual(stats("uncle-levon-the-unbroken"), { ma: "6", st: "5", ag: "3+", pa: "5+", ar: "9+" });
    assert.deepEqual(stats("morsh-hooktail"), { ma: "8", st: "3", ag: "3+", pa: "4+", ar: "9+" });
    assert.deepEqual(stats("chug-punch-for-lunch"), { ma: "4", st: "5", ag: "5+", pa: "5+", ar: "10+" });
    assert.deepEqual(stats("baron-andrei-von-arshaval"), { ma: "6", st: "3", ag: "3+", pa: "2+", ar: "9+" });
    assert.ok(profiles.find(player => player.name === "Valkyrie 8").skills.includes("Dodge"));
    const available = (team, selectedLeague) => {
      const reference = data.teams.find(page => page.slug === `teams/${team}`);
      return stars.filter(item => catalogAccess(item, { reference, roster: { selectedLeague } })).map(item => item.slug);
    };
    const baron = "baron-andrei-von-arshaval";
    assert.deepEqual(available("wood-elves", "Elven Kingdoms League"), [baron, "finubar-the-ballfarer", "hateful-duo"]);
    assert.deepEqual(available("wood-elves", "Woodland League"), [baron, "hateful-duo"]);
    assert.deepEqual(available("dark-elf"), ["finubar-the-ballfarer", "hateful-duo"]);
    assert.deepEqual(available("orc"), ["chug-punch-for-lunch", "krane"]);
    assert.deepEqual(available("skaven"), ["chug-punch-for-lunch", "morsh-hooktail"]);
    assert.deepEqual(available("human"), [baron, "uncle-levon-the-unbroken", "valkyrie-8"]);
    assert.deepEqual(available("khorne"), ["uncle-levon-the-unbroken", "valkyrie-8"]);
    const sanya = stars.find(item => item.slug === "goblin-sanya");
    assert.deepEqual(data.teams.filter(reference => catalogAccess(sanya, { reference, roster: {} })).map(team => team.title),
      ["Black Orc", "Dwarf", "Goblin", "Necromantic Horror", "Shambling Undead", "Snotling", "Tomb Kings", "Underworld Denizens", "Vampire"]);
  });
}

test("Hateful Duo costs 345k once, takes both star slots and puts both Wardancers into the match", () => {
  const data = expandCollections(JSON.parse(readFileSync(new URL("../public/data.en.json", import.meta.url), "utf8")));
  const { sources } = fixtures();
  sources.home.team.baseTeamSlug = "teams/wood-elves";
  Object.assign(sources.home.team.roster, { selectedLeague: "Woodland League", treasury: 400 });
  let prep = readyRosters(createPreparation(sources, data));
  const act = (side, action) => applyPreparationAction(prep, side, action, data);
  prep = act("home", { type: "basket", id: "star:hateful-duo", quantity: 1 });
  assert.throws(() => act("home", { type: "basket", id: "star:akhorne-the-squirrel", quantity: 1 }), { code: "MATCH_STAR_LIMIT" });
  for (const type of ["lock-basket", "confirm"]) {
    for (const side of ["home", "away"]) prep = act(side, { type });
  }
  const { home } = createMatchSnapshots(prep, data);
  assert.equal(home.budget.chosen, 345);
  assert.equal(home.purchases.length, 1);
  assert.equal(home.purchases[0].spaces, 2);
  const stars = home.players.filter(player => player.kind === "star");
  assert.deepEqual(stars.map(player => [player.name, player.stats.ar]), [["Marivanna", "7+"], ["Divinor Verdant", "8+"]]);
  assert.equal(new Set(stars.map(player => player.id)).size, 2);
  assert.ok(stars.every(player => player.skills.includes("Evasive") && !player.skills.includes("Dodge")));
  assert.equal(stars[0].value + stars[1].value, 345);
});

test("availability normalizes league aliases and respects Any Team exclusions", () => {
  const { preparation } = fixtures();
  preparation.home.roster.selectedLeague = "Elven Kingdoms League";
  assert.equal(starAvailable({ starPlayer: { availability: "Elven Kingdom League" } }, preparation.home), true);
  preparation.home.roster.selectedLeague = "Sylvanian Spotlight";
  assert.equal(starAvailable({ starPlayer: { availability: "Any Team except Sylvanian Spotlight" } }, preparation.home), false);
});

test("bought prayer needs its targets and cannot target a star", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  preparation.away.basket = { "nuffles-prayers": 1 };
  assert.throws(() => applyPreparationAction(preparation, "away", { type: "lock-basket" }, data), { code: "MATCH_EFFECTS" });
  preparation.away.effects = { prayers: [{ roll: 4, targets: ["star-foo"] }] };
  assert.throws(() => applyPreparationAction(preparation, "away", { type: "lock-basket" }, data), { code: "MATCH_EFFECTS" });
  preparation.away.effects.prayers[0].targets = ["away-0"];
  assert.equal(applyPreparationAction(preparation, "away", { type: "lock-basket" }, data).away.basketLocked, true);
});

test("snapshot needs both confirmations; reopening clears dependent purchases and readiness", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  preparation.home.basketLocked = true; preparation.away.basketLocked = true;
  let next = applyPreparationAction(preparation, "home", { type: "confirm" }, data);
  assert.throws(() => createMatchSnapshots(next, data), { code: "MATCH_WAIT" });
  next = applyPreparationAction(next, "away", { type: "confirm" }, data);
  const snapshots = createMatchSnapshots(next, data);
  assert.equal(snapshots.home.players.length, 7); assert.equal(snapshots.home.fanFactor, 4);
  next = applyPreparationAction(next, "home", { type: "reopen" }, data);
  assert.equal(next.home.confirmed, false); assert.equal(next.away.basketLocked, false);
});

test("changed roster preserves recorded fans/weather but resets dependency chain", () => {
  const { preparation, data, sources } = fixtures(); readyRosters(preparation);
  sources.home.team.revision = 2;
  const next = resetChangedRosters(preparation, sources, data);
  assert.equal(next.home.team.revision, 2); assert.equal(next.home.rosterLocked, false);
  assert.equal(next.home.fansRoll, 2); assert.equal(next.weather.home, 3);
});

test("seasonal weather uses league table instead of standard core table", () => {
  const data = { pages: [{ title: "Weather", body: "## Spring\n| 4-10 | 3-4 | Normal | Calm |\n## Autumn\n| 11 | 5 | Pouring Rain | Slippery |" }] };
  assert.equal(weatherResult(data, { season: "Autumn", home: 6, away: 5 }).name, "Pouring Rain");
});

test("both coaches can approve directly after inducements without selecting kick or receive", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  preparation.home.basketLocked = true; preparation.away.basketLocked = true;
  assert.equal(preparationStep(preparation), 4);
  let next = applyPreparationAction(preparation, "home", { type: "confirm" }, data);
  next = applyPreparationAction(next, "away", { type: "confirm" }, data);
  assert.equal(next.status, "ready");
  assert.equal(Object.hasOwn(createMatchSnapshots(next, data).home, "receiving"), false);
  for (const type of ["rolloff", "receiving"]) assert.throws(() => applyPreparationAction(preparation, "home", { type }, data), { code: "MATCH_ACTION" });
});

test("six available players can finish the checklist and start without mandatory journeymen", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  preparation.home.rosterLocked = false; preparation.home.players[0].skipNextGame = true;
  let next = applyPreparationAction(preparation, "home", { type: "lock-roster" }, data);
  next.away.basketLocked = true;
  next = applyPreparationAction(next, "home", { type: "lock-basket" }, data);
  next = applyPreparationAction(next, "home", { type: "confirm" }, data);
  next = applyPreparationAction(next, "away", { type: "confirm" }, data);
  assert.equal(createMatchSnapshots(next, data).home.players.length, 6);
  assert.equal(next.home.journeymen.length, 0);
});

test("all league Lineman positions are available for journeymen, independent of quantity", () => {
  const data = expandCollections(JSON.parse(readFileSync(new URL("../public/data.en.json", import.meta.url), "utf8")));
  for (const reference of data.teams) {
    const eligible = journeymanPositions(reference);
    reference.team.roster.forEach((row, index) => {
      assert.equal(eligible.some(item => item.rowIndex === index), isLineman(row), `${reference.slug}: ${row.position}`);
    });
  }
  assert.ok(journeymanPositions(data.teams.find(team => team.slug === "teams/dwarf")).some(row => row.position === "Dwarf Blocker Lineman"));
});

test("journeymen respect a limited Lineman position and exclude MNG from its count", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  preparation.home.rosterLocked = false; preparation.home.reference.team.roster[0].qty = "0-6";
  preparation.home.players[0].skipNextGame = true; preparation.home.players[1].skipNextGame = true;
  const next = applyPreparationAction(preparation, "home", { type: "add-journeyman", rowIndex: 0 }, data);
  assert.equal(calculateMatchCtv(next.home).players, 6);
  assert.throws(() => applyPreparationAction(next, "home", { type: "add-journeyman", rowIndex: 0 }, data), { code: "MATCH_POSITION_LIMIT" });
});

test("upgrading an existing preparation preserves choices and sealed started match state", () => {
  const { preparation } = fixtures(); readyRosters(preparation);
  preparation.rules = { ...preparation.rules, version: 1 }; preparation.home.basket = { "bloodweiser-keg": 1 };
  preparation.home.confirmed = true; preparation.kickoff = { home: 6, away: 1, receiving: "home" };
  const next = upgradePreparation(preparation);
  assert.equal(next.rules.version, 2); assert.equal(next.revision, preparation.revision + 1);
  assert.equal(next.home.fansRoll, 2); assert.deepEqual(next.home.basket, preparation.home.basket);
  assert.equal(next.home.confirmed, false); assert.equal(Object.hasOwn(next, "kickoff"), false);
  assert.equal(upgradePreparation(next), next);
  preparation.status = "in_progress";
  assert.equal(upgradePreparation(preparation), preparation);
});

test("malformed effects cannot replace the form state", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  assert.throws(() => applyPreparationAction(preparation, "away", { type: "effects", effects: null }, data), { code: "MATCH_EFFECTS" });
});

test("match profiles show temporary own and opposing effects without changing CTV or stored players", () => {
  const { preparation, data } = fixtures();
  preparation.home.basket = { "nuffles-prayers": 1 };
  preparation.home.effects = { prayers: [{ roll: 4, targets: ["home-0"] }] };
  preparation.away.basket = { "nuffles-prayers": 1 };
  preparation.away.effects = { prayers: [{ roll: 7, targets: ["home-0"] }] };
  const ctv = calculateMatchCtv(preparation.home).total;
  const player = matchPlayers(preparation, "home", data)[0];
  assert.equal(player.stats.ar, "10+"); assert.equal(player.stats.ma, "5");
  assert.equal(preparation.home.players[0].stats.ar, "9+");
  assert.equal(calculateMatchCtv(preparation.home).total, ctv);
});

test("available position limits exclude MNG before locking the match roster", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  preparation.home.rosterLocked = false; preparation.home.reference.team.roster[0].qty = "0-6";
  assert.throws(() => applyPreparationAction(preparation, "home", { type: "lock-roster" }, data), { code: "MATCH_POSITION_LIMIT" });
});

test("tier allowance never compensates the opponent, while actual extra spending does", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  preparation.away.reference = structuredClone(preparation.away.reference);
  preparation.away.reference.team.meta.league = "Tier 2";
  preparation.away.basket = { "hired-wizard": 1, "additional-training": 1 }; preparation.away.basketLocked = true;
  assert.equal(matchBudget(preparation, "away", data).bonus, 200);
  assert.equal(matchBudget(preparation, "away", data).treasuryUsed, 35);
  assert.equal(matchBudget(preparation, "home", data).pettyCash, 95);
  preparation.away.roster.startingRerolls = 1;
  assert.equal(matchBudget(preparation, "away", data).treasuryLimit, 0);
  assert.throws(() => validateBasket(preparation, "away", data), { code: "MATCH_BUDGET" });
  preparation.away.basket = { "additional-training": 2 };
  assert.equal(validateBasket(preparation, "away", data).unspent, 30);
});

test("a Mega-Star consumes two choices, with four choices only in the Stunty profile", () => {
  const { preparation, data } = fixtures(); readyRosters(preparation);
  data.starPlayers = ["mega", "ordinary"].map((slug, index) => ({ slug, title: slug, body: "", tags: index ? [] : ["Mega-Star"], starPlayer: { cost: "10K", availability: "Any Team" } }));
  preparation.away.basket = { "star:mega": 1, "star:ordinary": 1 };
  assert.throws(() => validateBasket(preparation, "away", data), { code: "MATCH_STAR_LIMIT" });
  preparation.away.reference = { ...preparation.away.reference, slug: "teams/halfling" };
  assert.equal(validateBasket(preparation, "away", data).chosen, 20);
});

test("Rowdy Rookies ignore the team size limit while keeping unique temporary numbers", () => {
  const { preparation, data } = fixtures("Low Cost Linemen"); readyRosters(preparation);
  preparation.home.players.push(...preparation.home.players.map((player, index) => ({ ...player, id: `extra-${index}`, number: String(index + 8) })));
  preparation.away.basketLocked = true;
  preparation.home.basket = { "rowdy-rookies": 1 };
  preparation.home.effects = { rookies: { first: 3, second: 3, rowIndex: 0 } };
  assert.equal(validateBasket(preparation, "home", data).chosen, 100);
  const players = matchPlayers(preparation, "home", data);
  assert.equal(players.length, 21); assert.equal(new Set(players.map(player => player.number)).size, 21);
  assert.equal(players.filter(player => player.kind === "rookie").length, 7);
  assert.equal(calculateMatchCtv(preparation.home).players, 14);
});

test("missing league metadata cannot grant medical or Favoured-only access", () => {
  const { preparation, data } = fixtures("");
  preparation.home.roster.selectedLeague = "";
  const mortuary = matchCatalog(preparation.home, data).find(item => item.id === "mortuary-assistant");
  assert.equal(catalogAccess(mortuary, preparation.home), false);
  assert.equal(starAvailable({ starPlayer: { availability: "Favoured of Nurgle" } }, preparation.home), false);
  preparation.home.roster.favouredChoice = "Nurgle";
  assert.equal(starAvailable({ starPlayer: { availability: "Favoured of Nurgle" } }, preparation.home), true);
});
