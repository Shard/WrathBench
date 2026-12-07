import { describe, expect, test } from "bun:test";
import type { CampaignDefinition } from "../runner/src/campaign-def";
import { taskDefinition } from "../runner/src/task-episodes";
import { checkedIn } from "../runner/test/fixtures/campaigns";
import type { Loadout } from "./fixtures/loadouts";
import { ridingKit } from "./fixtures/riding";
import type { Scenario } from "./fixtures/scenarios";
import { stagedState } from "./fixtures/staged-state";
import { DEADMINES_STAGED_STATE, hashStagingInputs, inputsOf, stagingHash, stagingInputs, stateDigest, type StagingInputs } from "./task-launch";

/** The scored Deadmines groups' staging pin (infra/task-episodes-fleet.test.ts, "the scored Deadmines groups' pins"). */
const DEADMINES_STAGING = "sha256:cbaccd62b7f6e2b1";

const atLevel = (def: CampaignDefinition, level: number): CampaignDefinition => ({ ...def, start: { ...(def.start as { staged: string; level: number }), level } });

/** The inputs again, from the same scenario but with one member's loadout patched, through the real builders. */
function patched(inputs: StagingInputs, member: number, patch: Partial<Loadout>, over: { level?: number; scenario?: Partial<Scenario> } = {}): StagingInputs {
  const loadouts = inputs.loadouts.map((l, i) => (i === member ? ({ ...l, ...patch } as Loadout) : l));
  return inputsOf(inputs.scenario.name, over.level ?? inputs.scenario.level, { ...inputs.scenario.def, ...over.scenario }, loadouts);
}

describe("the staging hash", () => {
  test("leaves the scored Deadmines groups' hash where it was pinned: their state is the one it leaves out", () => {
    for (const id of ["deadmines", "deadmines-solo"] as const) {
      const inputs = stagingInputs(taskDefinition(id));
      expect(inputs.staged).toBeUndefined();
      expect(stateDigest(stagedState(inputs.scenario.name, inputs.scenario.def, inputs.scenario.level, inputs.loadouts))).toBe(DEADMINES_STAGED_STATE);
      expect(stagingHash(taskDefinition(id))).toBe(DEADMINES_STAGING);
    }
  });

  test("moves the Deadmines hash off its pin for any change to how the party is staged", () => {
    const inputs = stagingInputs(taskDefinition("deadmines"));
    // The level-20 money is the stager's default, outside every level-20 loadout object.
    const richer = patched(inputs, 0, { money: 30_001 });
    expect(richer.staged).toBeDefined();
    expect(hashStagingInputs(richer)).not.toBe(DEADMINES_STAGING);
    const rogue = inputs.loadouts.findIndex((l) => l.id === "rogue");
    expect(hashStagingInputs(patched(inputs, rogue, { practisedSkills: [{ spell: 1804, level: 16, skill: 633, name: "Lockpicking" }] }))).not.toBe(DEADMINES_STAGING);
  });

  describe("of a level-80 raid (naxxramas@2)", () => {
    const def = checkedIn("naxxramas@2");
    const inputs = stagingInputs(def);
    const base = hashStagingInputs(inputs);
    const rogue = inputs.loadouts.findIndex((l) => l.class === 4);
    const statementsOf = (i: number) => inputs.staged!.members[i]!.statements.join("\n");

    test("covers what the stager writes and does, not only the fixtures' data", () => {
      expect(inputs.staged).toBeDefined();
      expect(inputs.staged!.group).toBe("raid");
      expect(inputs.staged!.rested.join("\n")).toContain("power7 = 0");
      expect(inputs.staged!.members).toHaveLength(10);
      for (const [i] of inputs.loadouts.entries()) {
        const s = statementsOf(i);
        expect(s).toContain("level = 80");
        // Artisan Riding, Cold Weather Flying and the 280% gryphon, and riding 300.
        for (const spell of [34091, 54197, 32242]) expect(s).toContain(`VALUES (0, ${spell}, 255)`);
        expect(s).toContain("VALUES (0, 762, 300, 300)");
      }
      // Lockpicking at the level's cap, Pick Lock known.
      expect(statementsOf(rogue)).toContain("VALUES (0, 633, 400, 400)");
      expect(statementsOf(rogue)).toContain("VALUES (0, 1804, 255)");
      expect(inputs.staged!.members.some((m) => m.enchants.length > 0)).toBe(true);
    });

    const cases: [string, () => StagingInputs][] = [
      ["the flying kit (Expert Riding and a 150% gryphon)", () => patched(inputs, rogue, { riding: ridingKit(75, inputs.loadouts[rogue]!.race)! })],
      ["no Cold Weather Flying", () => patched(inputs, rogue, { riding: { ...inputs.loadouts[rogue]!.riding!, coldWeather: undefined } })],
      ["no riding at all", () => patched(inputs, rogue, { riding: undefined })],
      ["the level", () => patched(inputs, rogue, {}, { level: 79 })],
      ["a practised skill (no Lockpicking)", () => patched(inputs, rogue, { practisedSkills: undefined })],
      ["the gold", () => patched(inputs, rogue, { money: (inputs.loadouts[rogue]!.money ?? 0) + 1 })],
      ["a talent", () => patched(inputs, rogue, { talents: inputs.loadouts[rogue]!.talents.slice(0, -1) })],
      ["a glyph", () => patched(inputs, rogue, { glyphs: [...inputs.loadouts[rogue]!.glyphs!].reverse() })],
      ["a gem", () => patched(inputs, rogue, { gear: inputs.loadouts[rogue]!.gear.map((g) => (g.gems?.length ? { ...g, gems: [] } : g)) })],
      ["the hearth bind", () => patched(inputs, rogue, {}, { scenario: { homebind: { map: 571, zone: 4395, x: 5804, y: 624, z: 647 } } })],
      ["the spots", () => patched(inputs, rogue, {}, { scenario: { partySpots: [...inputs.scenario.def.partySpots!].reverse() } })],
      ["a key", () => patched(inputs, rogue, {}, { scenario: { keys: [12345] } })],
    ];
    for (const [what, change] of cases) {
      test(`moves for ${what}, in the staged state itself`, () => {
        const changed = change();
        expect(changed.staged).toBeDefined();
        expect(stateDigest(changed.staged!)).not.toBe(stateDigest(inputs.staged!));
        expect(hashStagingInputs(changed)).not.toBe(base);
      });
    }

    test("moves for the reagents and supplies, which the loadout carries and the stager adds as they are", () => {
      expect(hashStagingInputs(patched(inputs, rogue, { supplies: inputs.loadouts[rogue]!.supplies.slice(1) }))).not.toBe(base);
    });

    test("moves for the group kind and the rested login", () => {
      expect(hashStagingInputs({ ...inputs, staged: { ...inputs.staged!, group: "party" } })).not.toBe(base);
      expect(hashStagingInputs({ ...inputs, staged: { ...inputs.staged!, rested: [] } })).not.toBe(base);
    });
  });

  test("hashes a bracket party's own loadouts and kit, not the level-20 objects", () => {
    const def = checkedIn("mechanar@1");
    const inputs = stagingInputs(def);
    expect(inputs.scenario.level).toBe(70);
    for (const l of inputs.loadouts) expect(l.level).toBe(70);
    for (const m of inputs.staged!.members) expect(m.clearsStarterLeftovers).toBe(true);
    expect(inputs.staged!.members[0]!.statements.join("\n")).toContain("VALUES (0, 762, 225, 225)");
    const at = (level: number) => stagingInputs(atLevel(def, level));
    expect(hashStagingInputs(at(75))).not.toBe(stagingHash(def));
    expect(at(75).loadouts.map((l) => l.gear)).not.toEqual(inputs.loadouts.map((l) => l.gear));
    expect(hashStagingInputs(at(20))).not.toBe(stagingHash(def));
  });

  test("hashes a level-24 party's extension", () => {
    const inputs = stagingInputs(checkedIn("stockade@1"));
    const tank = inputs.loadouts.find((l) => l.id === "tank")!;
    expect(tank.talents.map((t) => t.name)).toContain("Toughness");
    expect(inputs.staged).toBeDefined();
  });
});
