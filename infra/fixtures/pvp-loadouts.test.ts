import { describe, expect, test } from "bun:test";
import { loadoutFor, stagedLoadout, validateLoadout, type Loadout } from "./loadouts";
import { PVP_LOADOUTS, PVP_LOADOUT_IDS, gearResilience } from "./pvp-loadouts";
import { EQUIP, RAID_LEVEL, RAID_LOADOUTS, isRaidLoadout, raidGearProblems, raidSlots } from "./raid-loadouts";

const ALL = PVP_LOADOUT_IDS.map((id) => PVP_LOADOUTS[id]);

describe("the arena loadouts", () => {
  test("a side is a mage, a priest who heals and a rogue, each asked for by its own spec word", () => {
    expect(ALL.map((l) => [l.class, l.partyRole, l.spec])).toEqual([[8, "damage", "frost-pvp"], [5, "healer", "discipline-pvp"], [4, "damage", "combat-pvp"]]);
    for (const l of ALL) {
      const member = { race: l.race, class: l.class, role: l.partyRole, spec: l.spec };
      expect(loadoutFor(member, RAID_LEVEL)).toBe(l as Loadout);
      expect(stagedLoadout(member, RAID_LEVEL)).toBe(l as Loadout);
      expect(isRaidLoadout(l as Loadout)).toBe(true);
    }
  });

  test("the raid spec words still give the raid loadouts", () => {
    for (const l of [RAID_LOADOUTS.frostmage, RAID_LOADOUTS.discpriest, RAID_LOADOUTS.combatrogue]) {
      expect(loadoutFor({ race: l.race, class: l.class, role: l.partyRole, spec: l.spec }, RAID_LEVEL)).toBe(l as Loadout);
    }
  });

  test("every piece is wearable, enchanted and gemmed as a client could, every slot filled, and the build legal at 80", () => {
    for (const l of ALL) {
      expect([l.id, raidGearProblems(l)]).toEqual([l.id, []]);
      expect([l.id, validateLoadout(l as Loadout, RAID_LEVEL)]).toEqual([l.id, []]);
      expect([l.id, l.gear.map((g) => g.slot).sort((a, b) => a - b)]).toEqual([l.id, raidSlots(l).sort((a, b) => a - b)]);
    }
  });

  test("the raid sets' tier, with resilience on every piece but the second trinket", () => {
    for (const l of ALL) {
      expect(l.gear.every((g) => g.ilvl >= 226 && g.ilvl <= 232)).toBe(true);
      expect([l.id, l.gear.filter((g) => !g.resilience).map((g) => g.slot)]).toEqual([l.id, [EQUIP.trinket2]]);
    }
    expect(ALL.map(gearResilience)).toEqual([871, 871, 853]);
  });
});
