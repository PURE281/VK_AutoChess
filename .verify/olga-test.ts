import { readFileSync, writeFileSync } from "node:fs";
import type { Champion, RosterDataset } from "../src/types";
import { simulateCombat } from "../src/game/combat";

const dataset = JSON.parse(readFileSync("public/data/roster.json", "utf8")) as RosterDataset;
const champions = new Map<number, Champion>();
for (const champion of dataset.characters) champions.set(champion.id, champion);

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

const olga = champions.get(309001);
const enemyChampion = champions.get(101001);
assert(Boolean(olga), "309001 missing");
assert(Boolean(enemyChampion), "enemy donor missing");
assert(olga!.cost === 5 && olga!.isCollabo, "collab/cost mismatch");
assert(Boolean(olga!.passive), "passive missing");
assert((olga!.skillVariants?.length ?? 0) === 5, "skill variants missing");

const emptyTraits = { races: {}, roles: {}, elements: {} };
const result = simulateCombat({
  entries: [{
    unit: { uid: "custom", championId: 309001, star: 1, items: [] },
    champion: olga!,
    x: 4,
    y: 6,
  }],
  traits: emptyTraits,
  augments: [],
}, {
  entries: [0, 1, 2].map((i) => ({
    unit: { uid: `enemy${i}`, championId: 101001, star: 1, items: ["giant_belt", "mithril_plate"] },
    champion: enemyChampion!,
    x: 3.4 + i * 0.6,
    y: 2,
  })),
  traits: emptyTraits,
  augments: [],
}, 918273);

const first = result.frames[0]?.units.find((unit) => unit.id === 1);
assert(Boolean(first), "custom runtime unit missing");
assert(first!.mana >= 30, `passive opening mana not applied: ${first!.mana}`);
const cast = result.events.some((event) => event.type === "skill" && event.source === 1 && event.text === olga!.skill.name);
const stun = result.events.some((event) => event.type === "status" && event.text === "stun");
const speedUp = result.events.some((event) => event.type === "status" && event.text === "speedUp" && event.target === 1);
const defenseUp = result.events.some((event) => event.type === "status" && event.text === "defenseUp" && event.target === 1);
assert(cast, "custom skill was not cast");
assert(stun, "dark-element stun ailment missing");
assert(speedUp, "team speed buff missing");
assert(!defenseUp, "star-1 variant should not use the stronger base/level-3 buff");
const damage = result.damageDealt[1] ?? 0;
assert(damage >= 500, `custom damage implausibly low: ${damage}`);

const report = {
  ok: true,
  winner: result.winner,
  duration: result.duration,
  openingMana: first!.mana,
  cast,
  stun,
  speedUp,
  defenseUp,
  damage,
  events: result.events.length,
};
writeFileSync(".verify/olga-test-result.json", `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
