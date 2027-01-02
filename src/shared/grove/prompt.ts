import type { ObservedEntity, PlayerObservation } from '../../protocol/types';
import { hasSeat, seatValue } from '../../sim/army-teams';
import { OPENING, type Strategy } from './plan';
import { isIncaCivilization, opposition } from './opposition';
import { military, idle, type Plan } from './base';

export function createPrompt(frozen: boolean) {
  let lastLead: number | undefined;
  let previous: Pick<PlayerObservation, 'time'|'player'|'food'|'wood'|'gold'|'population'> | undefined;
  return (o: PlayerObservation, last: Strategy | null) => {
    const six: Plan | null = last && {
      workerCap: last.workerCap, stance: last.stance, investSmith: last.investSmith,
      gatherStone: last.gatherStone, scout: last.scout, wave: last.wave,
    };
    const opponent = opposition(o);
    const mine = o.entities.filter(e => e.owner === o.player);
    const own = mine.filter(e => e.hp > 0);
    const count = (xs: { kind: string }[]) => xs.reduce<Record<string, number>>((r, e) => {
      r[e.kind] = (r[e.kind] ?? 0) + 1; return r;
    }, {});
    const contact = (xs: (PlayerObservation['memory'][number] | ObservedEntity)[]) =>
      xs.filter(opponent.enemy).map(e => ({ kind: e.kind, x: e.x, y: e.y,
        ...('lastSeenAt' in e ? { lastSeenAt: e.lastSeenAt } : {}) }));
    const home = own.find(e => e.kind === 'town-center');
    const header = `${opponent.brief(frozen)}; choose the eight controls, not code or individual commands.
Scheduled decisions every 120 game seconds plus threat reviews at least 30s after the last decision; execution every 3 seconds. Only your observation is available.
Context: ${JSON.stringify({ time: o.time, age: o.age, food: o.food, wood: o.wood, gold: o.gold,
    stone: o.stone, population: o.population, populationCap: o.populationCap, own: count(own),
    idleWorkers: own.filter(e => e.kind === 'villager' && idle(e)).length,
    idleArmy: own.filter(e => military(e) && idle(e)).length,
    home: home && { x: home.x, y: home.y }, researched: o.researched,
    production: own.filter(e => e.training || e.researching).map(e => ({
      kind: e.kind, training: e.training, researching: e.researching })),
    visibleEnemies: contact(o.entities), foggedLastSightings: contact(o.memory),
    knownResources: count([...o.entities, ...o.memory].filter(e => e.resource && (e.amount ?? 0) > 0)
      .map(e => ({ kind: e.resource! }))) })}
Previous order: ${JSON.stringify(six)}
Routine exampleAiCommands handles gathering, herding, legal placement, houses/camps/farms, training, age-up/research and ring exploration.
workerCap: integer 5..40, ceiling including in-training villagers (not a production target; production depends on food, age and investment priority).
investSmith: boolean, enable blacksmith construction AND upgrades.
gatherStone: boolean, enable routine siege investment: after Imperial, with 10 soldiers and known enemy buildings, mine stone/build castle; Imperial age trains up to 4 trebuchets.
stance: hold recalls available infantry and archers and defends home within 12 tiles. Attacking or pursuing troops can remain committed even on defense.
raid sends wave-sized groups after workers; push sends all available soldiers, preferring the enemy TC. Moving soldiers can join a wave.
wave: integer 1..12, minimum to launch a new group, not to continue a wave after losses. Home defense ignores it.
Military uses visible targets, remembered locations, then mirror-x base estimate (an inference, not hidden information).
A change of plan does not reset every unit. Home defense and wounded retreats can take priority over the current wave.
scout: ring explores; forward sends an idle scout toward the inferred enemy base until explored. Resource recovery may override either choice.
`;
    const job: Record<string, number> = {};
    for (const worker of mine.filter(e => e.kind === 'villager')) {
      const target = o.entities.find(e => e.id === worker.gatherTargetId) ?? o.memory.find(e => e.id === worker.gatherTargetId);
      const key = target?.resource ?? worker.order ?? 'unknown';
      job[key] = (job[key] ?? 0) + 1;
    }
    const { time, player, food, wood, gold, population } = o;
    const change = previous && { seconds: time - previous.time, food: food - previous.food,
      wood: wood - previous.wood, gold: gold - previous.gold, population: population - previous.population };
    previous = { time, player, food, wood, gold, population };
    const needs = [[500, 0], [800, 200], [1000, 800]][o.age];
    const saving = needs && { foodShortfall: Math.max(0, needs[0] - food), goldShortfall: Math.max(0, needs[1] - gold) };
    const incaNote = !frozen && isIncaCivilization(o.civilization)
      ? '\nInca civilization notes: Settlements (125 wood) replace Mills, Lumber Camps, and Mining Camps, accept all four resources, unlock Farms/Market, and research eco upgrades. Houses give +10 pop. Roster features Champi line, Kamayuk, and Slinger alongside infantry/archers (no Stables/cavalry).'
      : '';
    const allyNote = !frozen && opponent.hasTeams && opponent.allySeats.length > 0
      ? `\nTeam allies (never attack allies): ${JSON.stringify({
        allies: opponent.allySeats,
        visibleAlliedAssets: count(o.entities.filter(opponent.ally)),
      })}`
      : '';
    const details = header + incaNote + allyNote + `
Production review: ${JSON.stringify({villagerOrders:job,bankAndPopulationChange:change,nextAgeBudgetOnly:saving})}
Your previous development and formation: ${JSON.stringify(last&&[last.development,last.formation])}.
In earlier mirrored self-play the recommended starting policy was balanced / focus; adapt it to your own situation. This is advice only.
development: boom prioritizes saving after growth, balanced and pressure hold smaller age reserves while the army is small. This does not guarantee faster recruits. With gatherStone=true after completing Imperial, the original siege economy takes over instead.
formation: focus concentrates attacks, screen coordinates melee and archers, preserve prioritizes withdrawing wounded units.
If your population is falling or enemies are at home, decide whether economic investment can wait. A food-starved town cannot fund age advances by stockpiling wood.
Return ONLY one JSON object with all eight required fields, no extras:
${JSON.stringify(OPENING)}`;
    const next = ['Feudal', 'Castle', 'Imperial'][o.age], gate = ['automatic-659', 'automatic-660', 'automatic-661'][o.age];
    const buildings = mine.filter(e => e.buildProgress !== undefined).map(e => e.kind);
    const progress = next
      ? `${next} prerequisites ${o.researched.includes(gate) ? 'met' : 'not met'}. In construction: ${JSON.stringify(buildings)}.`
      : 'Imperial has finished. Protect the economy and use your army to seek conquest.';
    const instruction = `Goal: finish researching Imperial while defending your Town Center, then push for conquest. ${progress}
The executor builds prerequisites and saves the Imperial cost (1000 food, 800 gold). Stone gathering and siege plans wait until Imperial.
At 85% Town Center HP or below, the script can assign one nearby empty-handed villager to repair using wood and stone. It defers on spending batches and screens for visible danger. Repair is not guaranteed; defend the base.
If wood or gold is unknown within 40 tiles of home, the scout tries a bounded local search. From 30s onward forward scouting also requires both supplies known within 32 tiles.
If the scout is gone and local wood is unknown, one empty-handed villager may search for wood. A visible threat can interrupt the search.
With balanced development, the executor may train villagers 11–14 before the Feudal prerequisites finish if wood is known and there is no emergency. Known wood is not guaranteed income.
When only food is short for Imperial, balanced development may send one empty-handed gold miner to start a farm while another is being built. This needs at least three miners, surplus gold, spare wood, enough food workers and a screened site. Job counts do not prove food or wood reached the bank.
In fixed-plan script trials the tested starting order was balanced/focus, 26 worker cap, investSmith=true, scout=ring, wave=6, gatherStone=false, hold before Imperial then push. Adapt to visible danger. Hold allows training and local defense.`;
    let score = '';
    if (o.scores && hasSeat(o.scores, o.player) && opponent.score !== undefined) {
      const points = seatValue(o.scores, o.player), theirs = opponent.score, lead = points - theirs;
      const change = lastLead === undefined ? 'first reading' : `${lead - lastLead} since prior review`;
      lastLead = lead;
      score = `Lab public scoreboard: you ${points}, opponent ${theirs}, lead ${lead} (${change}). Improve the score lead, but protect your Town Center and seek conquest. A lead is not a victory.\n`;
    }
    return `${instruction}\n${score}${details}`;
  };
}
