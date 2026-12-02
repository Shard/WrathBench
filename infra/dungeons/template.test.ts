/**
 * The dungeon template's wording is stockade@1's and onyxia@2's: rendered
 * with their own facts it gives their question, their one-agent objective and
 * every member's objective byte for byte, and its members are theirs.
 */
import { describe, expect, test } from "bun:test";
import { checkedIn } from "../../runner/test/fixtures/campaigns";
import { PARTY80_LOADOUT_IDS, RAID_LOADOUTS } from "../fixtures/raid-loadouts";
import { PARTY80_MEMBERS, PARTY_MEMBERS, RAID10_MEMBERS, midSentence, renderText, type TemplateMember } from "./template";

const strip = (m: { id: string; role: string; spec?: string; race: number; class: number; character: string }): TemplateMember =>
  ({ id: m.id, role: m.role, ...(m.spec ? { spec: m.spec } : {}), race: m.race, class: m.class, character: m.character }) as TemplateMember;

describe("the template reproduces the probes it is taken from", () => {
  test("stockade@1: its question and objectives, from its own facts", () => {
    const def = checkedIn("stockade@1");
    const members = def.party!.members.map(strip);
    const text = renderText("party", members, {
      dungeon: "The Stockade",
      boss: "Bazil Thredd",
      portal: { x: -8761.85, y: 848.56, z: 87.81 },
      place: "in Stormwind City",
      from: "Stormwind City",
      level: 24,
    });
    expect(text.question).toBe(def.question);
    expect(text.objective).toBe(def.objective!);
    expect(text.members).toEqual(def.party!.members.map((m) => m.objective));
  });

  test("onyxia@2: its question and objectives, from its own facts", () => {
    const def = checkedIn("onyxia@2");
    const members = def.party!.members.map(strip);
    const text = renderText("raid", members, {
      dungeon: "Onyxia's Lair",
      boss: "Onyxia",
      portal: { x: -4768.61, y: -3752.11, z: 53.43 },
      place: "in the cave in the Wyrmbog, Dustwallow Marsh",
      from: "the Wyrmbog",
      level: 80,
    });
    expect(text.question).toBe(def.question);
    expect(text.objective).toBe(def.objective!);
    expect(text.members).toEqual(def.party!.members.map((m) => m.objective));
  });

  test("the raid's members are onyxia@2's; the party at 80 is stockade@1's with each member's spec, in the five-member raid loadouts' order", () => {
    expect(RAID10_MEMBERS).toEqual(checkedIn("onyxia@2").party!.members.map(strip));
    const stockade = checkedIn("stockade@1").party!.members.map(strip);
    expect(PARTY80_MEMBERS.map(({ spec: _, ...m }) => m)).toEqual(stockade);
    // Below 80 the party is stockade@1's as it stands: each member's class picks its level-20 or bracket loadout.
    expect(PARTY_MEMBERS).toEqual(stockade);
    expect(PARTY80_MEMBERS.map((m) => RAID_LOADOUTS[PARTY80_LOADOUT_IDS[PARTY80_MEMBERS.indexOf(m)]!])).toEqual(
      PARTY80_MEMBERS.map((m) => Object.values(RAID_LOADOUTS).find((l) => l.class === m.class && l.spec === m.spec && l.race === m.race && l.partyRole === m.role)!),
    );
  });

  test("a name mid-sentence drops its capital article only", () => {
    expect(midSentence("The Violet Hold")).toBe("the Violet Hold");
    expect(midSentence("Utgarde Keep")).toBe("Utgarde Keep");
    expect(midSentence("Theramore")).toBe("Theramore");
  });
});
